"""微信开发者工具的本机 GATT 桥。仅转发 LumenFolio 的读写特征。"""
import asyncio
import json
import secrets
import socket
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from bleak import BleakClient, BleakScanner
from bleak.backends.device import BLEDevice

try:
    from winrt.windows.devices.bluetooth import (
        BluetoothCacheMode,
        BluetoothConnectionStatus,
        BluetoothLEDevice,
    )
    from winrt.windows.devices.bluetooth.genericattributeprofile import (
        GattClientCharacteristicConfigurationDescriptorValue,
        GattCommunicationStatus,
        GattSession,
        GattSessionStatus,
        GattWriteOption,
    )
    from winrt.windows.devices.enumeration import DeviceInformation
    from winrt.windows.storage.streams import DataReader, DataWriter
except ImportError:
    BluetoothCacheMode = None
    BluetoothConnectionStatus = None
    BluetoothLEDevice = None
    GattClientCharacteristicConfigurationDescriptorValue = None
    GattCommunicationStatus = None
    GattSession = None
    GattSessionStatus = None
    GattWriteOption = None
    DeviceInformation = None
    DataReader = None
    DataWriter = None

SERVICE = '9fa16700-7e6b-4d75-89c4-5c79b25eac01'
WRITE = '9fa16701-7e6b-4d75-89c4-5c79b25eac01'
READ = '9fa16702-7e6b-4d75-89c4-5c79b25eac01'
STATUS = '9fa16703-7e6b-4d75-89c4-5c79b25eac01'
HOST = '127.0.0.1'
PORT = 17863


def _winrt_direct_available():
    return all((
        BluetoothLEDevice, BluetoothCacheMode, BluetoothConnectionStatus,
        GattSession, GattSessionStatus, GattWriteOption,
        GattCommunicationStatus, GattClientCharacteristicConfigurationDescriptorValue,
        DataReader, DataWriter,
    ))


class _WinRtService:
    def __init__(self, chars):
        self._chars = chars

    def get_characteristic(self, uuid):
        return uuid.lower() if uuid.lower() in self._chars else None


class _WinRtServices:
    def __init__(self, services):
        self._services = services

    def get_service(self, uuid):
        return self._services.get(uuid.lower())


class _WinRtClient:
    """直接用 WinRT GATT 会话连接已配对相框，绕开易丢慢广播包的扫描器。"""

    def __init__(self, address, disconnected_callback=None):
        self.address = address.lower()
        self._addr_int = int(self.address.replace(':', ''), 16)
        self._disconnected_callback = disconnected_callback
        self._loop = asyncio.get_running_loop()
        self._dev = None
        self._session = None
        self._service_objs = []
        self._chars = {}
        self._session_token = None
        self._notify_tokens = []
        self._connected = False
        self._connect_complete = False
        self._disconnect_notified = False
        self.services = _WinRtServices({})

    @property
    def is_connected(self):
        if not self._connected or not self._dev:
            return False
        try:
            return self._dev.connection_status == BluetoothConnectionStatus.CONNECTED
        except OSError:
            return False

    @property
    def mtu_size(self):
        if not self._session:
            return 23
        try:
            return int(self._session.max_pdu_size or 23)
        except OSError:
            return 23

    def _emit_disconnect(self):
        self._connected = False
        if self._disconnect_notified or not self._connect_complete:
            return
        self._disconnect_notified = True
        if self._disconnected_callback:
            self._disconnected_callback(self)

    async def connect(self, timeout=10.0):
        dev = await BluetoothLEDevice.from_bluetooth_address_async(self._addr_int)
        if not dev:
            raise OSError('paired device handle unavailable')
        if not dev.device_information.pairing.is_paired:
            dev.close()
            return False
        self._dev = dev
        self._session = await GattSession.from_device_id_async(dev.bluetooth_device_id)
        if not self._session.can_maintain_connection:
            await self.disconnect()
            raise OSError('device does not support GATT sessions')

        def on_status(sender, args):
            if args.status == GattSessionStatus.CLOSED and self._connect_complete:
                self._loop.call_soon_threadsafe(self._emit_disconnect)

        self._session_token = self._session.add_session_status_changed(on_status)
        self._session.maintain_connection = True
        try:
            result = await asyncio.wait_for(
                dev.get_gatt_services_async(BluetoothCacheMode.UNCACHED), timeout=timeout
            )
            if result.status != GattCommunicationStatus.SUCCESS:
                raise OSError(f'GATT services failed: {result.status}')
            self._service_objs = list(result.services)
            service_map = {}
            for svc in self._service_objs:
                svc_uuid = str(svc.uuid).lower()
                if svc_uuid != SERVICE:
                    continue
                chars_res = await asyncio.wait_for(
                    svc.get_characteristics_async(BluetoothCacheMode.UNCACHED), timeout=timeout
                )
                if chars_res.status != GattCommunicationStatus.SUCCESS:
                    raise OSError(f'GATT characteristics failed: {chars_res.status}')
                svc_chars = {}
                for ch in chars_res.characteristics:
                    ch_uuid = str(ch.uuid).lower()
                    svc_chars[ch_uuid] = ch
                    self._chars[ch_uuid] = ch
                service_map[svc_uuid] = _WinRtService(svc_chars)
            self.services = _WinRtServices(service_map)
            self._connected = True
            self._connect_complete = True
            return True
        except BaseException:
            await self.disconnect()
            raise

    async def read_gatt_char(self, char_uuid):
        ch = self._chars.get(char_uuid.lower())
        if not ch:
            raise OSError('characteristic missing')
        result = await ch.read_value_async(BluetoothCacheMode.UNCACHED)
        if result.status != GattCommunicationStatus.SUCCESS:
            raise OSError(f'GATT read failed: {result.status}')
        buf = result.value
        if not buf or buf.length == 0:
            return b''
        reader = DataReader.from_buffer(buf)
        data = bytearray(buf.length)
        reader.read_bytes(data)
        return bytes(data)

    async def write_gatt_char(self, char_uuid, data, response=True):
        ch = self._chars.get(char_uuid.lower())
        if not ch:
            raise OSError('characteristic missing')
        writer = DataWriter()
        writer.write_bytes(bytes(data))
        option = GattWriteOption.WRITE_WITH_RESPONSE if response else GattWriteOption.WRITE_WITHOUT_RESPONSE
        status = await ch.write_value_async(writer.detach_buffer(), option)
        if status != GattCommunicationStatus.SUCCESS:
            raise OSError(f'GATT write failed: {status}')

    async def start_notify(self, char_uuid, callback):
        ch = self._chars.get(char_uuid.lower())
        if not ch:
            raise OSError('characteristic missing')

        def on_value(sender, args):
            buf = args.characteristic_value
            if not buf or buf.length == 0:
                payload = b''
            else:
                reader = DataReader.from_buffer(buf)
                raw = bytearray(buf.length)
                reader.read_bytes(raw)
                payload = bytes(raw)
            self._loop.call_soon_threadsafe(callback, char_uuid, payload)

        token = ch.add_value_changed(on_value)
        try:
            status = await ch.write_client_characteristic_configuration_descriptor_async(
                GattClientCharacteristicConfigurationDescriptorValue.NOTIFY
            )
            if status != GattCommunicationStatus.SUCCESS:
                raise OSError(f'CCCD notify failed: {status}')
        except BaseException:
            try:
                ch.remove_value_changed(token)
            except OSError:
                pass
            raise
        self._notify_tokens.append((ch, token))

    async def unpair(self):
        dev = self._dev
        owned = False
        if not dev:
            dev = await BluetoothLEDevice.from_bluetooth_address_async(self._addr_int)
            owned = True
        if not dev:
            raise OSError('device handle unavailable for unpair')
        try:
            result = await dev.device_information.pairing.unpair_async()
            if result.status.name not in ('UNPAIRED', 'ALREADY_UNPAIRED'):
                raise OSError(f'Could not unpair: {result.status.name}')
        finally:
            if owned:
                dev.close()

    async def disconnect(self):
        was_connected = self._connected
        self._connected = False
        self._connect_complete = False
        for ch, token in self._notify_tokens:
            try:
                ch.remove_value_changed(token)
            except OSError:
                pass
        self._notify_tokens.clear()
        if self._session and self._session_token is not None:
            try:
                self._session.remove_session_status_changed(self._session_token)
            except OSError:
                pass
            self._session_token = None
        for svc in self._service_objs:
            try:
                svc.close()
            except OSError:
                pass
        self._service_objs.clear()
        self._chars.clear()
        self.services = _WinRtServices({})
        if self._session:
            try:
                self._session.close()
            except OSError:
                pass
            self._session = None
        if self._dev:
            try:
                self._dev.close()
            except OSError:
                pass
            self._dev = None
        if was_connected and not self._disconnect_notified:
            self._disconnect_notified = True
            if self._disconnected_callback:
                self._disconnected_callback(self)


async def _is_os_paired(address):
    if not _winrt_direct_available():
        return False
    try:
        dev = await BluetoothLEDevice.from_bluetooth_address_async(int(address.replace(':', ''), 16))
        if not dev:
            return False
        try:
            return bool(dev.device_information.pairing.is_paired)
        finally:
            dev.close()
    except Exception:
        return False


async def _has_frame_service(address):
    """确认系统已连接设备确实暴露相框服务，不依赖广播名称。"""
    if not BluetoothLEDevice:
        return False
    try:
        addr_int = int(address.replace(':', ''), 16)
        dev = await BluetoothLEDevice.from_bluetooth_address_async(addr_int)
        if not dev:
            return False
        try:
            result = await asyncio.wait_for(dev.get_gatt_services_async(), timeout=2.0)
            services = getattr(result, 'services', result)
            return any(str(service.uuid).lower() == SERVICE for service in services)
        finally:
            dev.close()
    except Exception:
        return False


async def _find_os_connected(target_address=None, known_addresses=None):
    """查询 Windows 系统已维持连接的相框句柄，避免已连接停止广播后扫不到设备。"""
    if not BluetoothLEDevice or not BluetoothConnectionStatus:
        return {}
    found = {}
    if target_address:
        try:
            addr_int = int(target_address.replace(':', ''), 16)
            dev = await BluetoothLEDevice.from_bluetooth_address_async(addr_int)
            try:
                if dev and dev.connection_status == BluetoothConnectionStatus.CONNECTED:
                    found[target_address] = BLEDevice(target_address, dev.name or '', None)
            finally:
                if dev:
                    dev.close()
        except Exception:
            pass
        return found
    if not DeviceInformation:
        return found
    try:
        selector = BluetoothLEDevice.get_device_selector_from_connection_status(BluetoothConnectionStatus.CONNECTED)
        infos = await DeviceInformation.find_all_async_aqs_filter(selector)
        known = {address.lower() for address in (known_addresses or ())}
        candidates = []
        for info in infos:
            addr = info.id.rsplit('-', 1)[-1].lower()
            if len(addr) != 17 or ':' not in addr:
                continue
            candidates.append((addr, info.name or ''))
        unknown = [addr for addr, _ in candidates if addr not in known]
        results = await asyncio.gather(*(_has_frame_service(addr) for addr in unknown))
        matched = set(known) | {addr for addr, ok in zip(unknown, results) if ok}
        for addr, name in candidates:
            if addr in matched:
                found[addr] = BLEDevice(addr, name, None)
    except Exception:
        pass
    return found


class FrameBridge:
    def __init__(self):
        self.lock = asyncio.Lock()
        self.client = None
        self.session = ''
        self.changed = asyncio.Event()
        self.subscribed = False
        self.last_use = 0
        self.devices = {}
        self.names = {}
        self.reset_response = None
        self.unpair_task = None

    async def scan(self, target_address=None, timeout=10.0, force=False):
        found = dict(self.devices)
        if not force and target_address and target_address in found:
            return [{'deviceId': target_address,
                     'name': self.names.get(target_address) or found[target_address].name or ''}]

        discovered = {}
        first_seen = asyncio.Event()
        target_seen = asyncio.Event()

        def on_detect(device, adv):
            addr = device.address.lower()
            uuids = [u.lower() for u in (adv.service_uuids or [])]
            if SERVICE not in uuids and addr != target_address:
                return
            discovered[addr] = device
            name = device.name or getattr(adv, 'local_name', None)
            if name:
                self.names[addr] = name
            if not first_seen.is_set():
                first_seen.set()
            if target_address and addr == target_address and not target_seen.is_set():
                target_seen.set()

        # Windows WinRT 下在回调内按 SERVICE 过滤，避免构造函数 UUID 过滤漏掉广播包；发现后立即停止扫描。
        # 电池 1 秒广播下 Windows 偶现 7–8 秒空窗，给 10 秒上限兜底。
        async with BleakScanner(detection_callback=on_detect):
            if target_address:
                try:
                    await asyncio.wait_for(target_seen.wait(), timeout=timeout)
                except asyncio.TimeoutError:
                    pass
            else:
                try:
                    await asyncio.wait_for(first_seen.wait(), timeout=timeout)
                    await asyncio.sleep(0.45)
                except asyncio.TimeoutError:
                    pass

        if not discovered or (target_address and target_address not in discovered):
            discovered.update(await _find_os_connected(target_address, self.devices.keys()))
        if target_address:
            self.devices.update(discovered)
        else:
            self.devices = discovered
        addresses = set(self.devices)
        if self.client and self.client.is_connected:
            addresses.add(self.client.address.lower())
        return [{'deviceId': address,
                 'name': self.names.get(address) or
                         ((self.devices.get(address).name if self.devices.get(address) else None) or '')}
                for address in sorted(addresses)]

    async def close(self):
        self.reset_response = None
        self.session = ''
        self.changed.set()
        self.subscribed = False
        client, self.client = self.client, None
        if client:
            try:
                await asyncio.wait_for(client.disconnect(), timeout=3)
            except Exception as exc:
                # Windows 在 USB 复位或失联后可能无法再释放旧句柄，仍须继续提供扫描服务。
                self.devices.pop(client.address.lower(), None)
                print(time.strftime('%H:%M:%S'), 'disconnect', type(exc).__name__, flush=True)

    def on_disconnect(self, client):
        if self.client is client:
            self.session = ''
            self.subscribed = False
            self.reset_response = None
            self.tx_prefix = bytearray()
            self.devices.pop(client.address.lower(), None)
            self.changed.set()

    async def _attach_client_ready(self, client, read_timeout=2.0):
        service = client.services.get_service(SERVICE)
        if not service:
            raise ValueError('相框蓝牙当前被系统占线或加密通道异常，请在系统蓝牙中断开或移除旧相框设备后重试')
        if not service.get_characteristic(WRITE) or not service.get_characteristic(READ):
            raise ValueError('相框 GATT 服务不完整')
        # Windows 可在加密完成前报告连接成功。新连接尚未 OPEN，此时读状态不消费业务报文。
        await asyncio.wait_for(client.read_gatt_char(READ), timeout=read_timeout)
        status = service.get_characteristic(STATUS)
        if status:
            try:
                await asyncio.wait_for(client.start_notify(status, self.status_changed), timeout=2)
                self.subscribed = True
            except Exception as exc:
                print("Status notification unavailable", type(exc).__name__, flush=True)

    async def connect(self, address):
        if not self.client or not self.client.is_connected or self.client.address.lower() != address:
            await self.close()
            connected = False
            # 已配对设备优先直连 WinRT GATT 会话，避免慢广播在密集 2.4 GHz 环境下被扫描器长期漏掉。
            paired = await _is_os_paired(address)
            if paired:
                direct = _WinRtClient(address, disconnected_callback=self.on_disconnect)
                self.client = direct
                try:
                    if await direct.connect(timeout=10.0):
                        await self._attach_client_ready(direct, read_timeout=4.0)
                        connected = True
                        print(time.strftime('%H:%M:%S'), 'direct WinRT connect ok mtu', direct.mtu_size, flush=True)
                    else:
                        await self.close()
                except ValueError:
                    await self.close()
                    self.devices.clear()
                    raise
                except BaseException as exc:
                    await self.close()
                    if isinstance(exc, asyncio.CancelledError):
                        self.devices.clear()
                        raise
                    print(time.strftime('%H:%M:%S'), 'direct WinRT connect failed, fallback scan:',
                          type(exc).__name__, exc, flush=True)
            if not connected:
                if address not in self.devices:
                    await self.scan(target_address=address, timeout=8.0 if paired else 10.0, force=True)
                # 未配对或直连失败时回退扫描 + BleakClient；总时长控制在桥端 28 秒上限内。
                attempts = (7,) if paired else (6, 7)
                for attempt, timeout_s in enumerate(attempts):
                    device = self.devices.get(address)
                    if not device:
                        raise ValueError('未发现相框，请长按重刷键两秒再连接')
                    self.client = BleakClient(device, pair=True, timeout=timeout_s,
                                              disconnected_callback=self.on_disconnect)
                    try:
                        await self.client.connect()
                        await self._attach_client_ready(self.client, read_timeout=2.0)
                        break
                    except BaseException as exc:
                        await self.close()
                        if isinstance(exc, (asyncio.CancelledError, ValueError)) or attempt == len(attempts) - 1:
                            self.devices.clear()
                            raise
                        print(time.strftime('%H:%M:%S'), 'GATT not ready, retry', type(exc).__name__, flush=True)
                        self.devices.pop(address, None)
                        await self.scan(target_address=address, timeout=4.0, force=True)
        if not self.client.is_connected:
            raise ValueError('蓝牙已断开。恢复出厂后请在系统蓝牙中忽略旧设备，再长按重刷键 2 秒重新配对')
        self.reset_response = None
        self.tx_prefix = bytearray()
        print('BLE status notifications:', self.subscribed, flush=True)
        self.session = secrets.token_hex(16)
        self.changed.set()
        self.changed = asyncio.Event()
        return {'session': self.session, 'mtu': self.client.mtu_size, 'canCheckConnection': True,
                'statusNotify': self.subscribed}

    def status_changed(self, sender, data):
        if data == b'\x01':
            self.changed.set()

    async def forget_reset_device(self, client):
        # 先让客户端取回成功回执并发出 CLOSE，再释放本机配对。
        await asyncio.sleep(0.5)
        async with self.lock:
            if self.client and self.client is not client and self.client.address == client.address:
                return
            try:
                await asyncio.wait_for(client.unpair(), timeout=5)
                print('factory reset: removed Windows pairing', flush=True)
            except Exception as exc:
                print('factory reset: remove pairing manually', type(exc).__name__, flush=True)
            finally:
                self.devices.pop(client.address.lower(), None)
                if self.client is client:
                    await self.close()

    def reset_confirmed(self, packet):
        # 只识别当前加密连接上恢复出厂请求的完整 HTTP 成功回执。
        if self.reset_response is None or not packet or packet[0] != 1:
            return False
        self.reset_response.extend(packet[1:])
        if len(self.reset_response) > 2048:
            self.reset_response = None
            return False
        headers, separator, body = self.reset_response.partition(b'\r\n\r\n')
        if not separator or not headers.startswith(b'HTTP/1.1 200 '):
            return False
        try:
            result = json.loads(body)
        except (ValueError, UnicodeError):
            return False
        return (isinstance(result, dict) and result.get('ok') is True and
                result.get('state') == 'rebooting' and 'components_preserved' in result)

    async def request(self, action, session, data):
        # 只读取当前桥会话，不排队等待 GATT；活跃会话的保活查询会刷新空闲期限。
        if action == '/events':
            if not self.session or session != self.session or not self.subscribed:
                raise ValueError('状态订阅已结束')
            self.last_use = time.monotonic()
            event = self.changed
            try:
                await asyncio.wait_for(event.wait(), timeout=20)
            except asyncio.TimeoutError:
                return {'changed': False}
            event.clear()
            return {'changed': session == self.session}
        if action == '/connected':
            connected = bool(self.client and self.session and session == self.session and self.client.is_connected)
            return {'connected': connected}
        async with self.lock:
            self.last_use = time.monotonic()
            if action == '/scan':
                return await self.scan()
            if action == '/connect':
                return await asyncio.wait_for(self.connect(data.decode('ascii').lower()), timeout=28)
            if not self.session or session != self.session or not self.client.is_connected:
                raise ValueError('蓝牙连接已断开，请重新连接')
            if action == '/close':
                await self.close()
            elif action == '/read':
                try:
                    packet = bytes(await self.client.read_gatt_char(READ))
                except Exception:
                    await self.close()
                    raise
                if self.reset_confirmed(packet):
                    self.reset_response = None
                    self.unpair_task = asyncio.create_task(self.forget_reset_device(self.client))
                return packet
            elif action == '/write' and data == b'\x06':
                # 单字节保活独立于 HTTP 请求，保留正在跟踪的请求前缀。
                await self.client.write_gatt_char(WRITE, data, response=True)
            elif action == '/write' and data and data[0] in (1, 2, 3, 4, 5):
                await self.client.write_gatt_char(WRITE, data, response=data[0] != 4)
                if data[0] in (1, 3):
                    self.reset_response = None
                    self.tx_prefix = bytearray()
                else:
                    if not hasattr(self, 'tx_prefix'):
                        self.tx_prefix = bytearray()
                    chunk = data[1:] if data[0] == 2 else (data[2:] if data[0] == 4 else b'')
                    if chunk and len(self.tx_prefix) < 40:
                        self.tx_prefix.extend(chunk[:40 - len(self.tx_prefix)])
                    if self.tx_prefix.startswith(b'POST /factory-reset HTTP/1.1\r\n'):
                        self.reset_response = bytearray()
                # Windows 首次连接可能先返回默认 MTU，收到 OPEN 确认后再取一次。
                if data[0] == 1:
                    return {'mtu': self.client.mtu_size}
            else:
                raise ValueError('无效的 GATT 操作')
            return {}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        # 只接受本机开发工具的自定义头，拒绝网页跨域和 DNS 重绑定。
        if self.headers.get('Host') != f'{HOST}:{PORT}' or self.headers.get('X-Lumen-Gatt') != '1':
            self.send_error(403)
            return
        try:
            size = int(self.headers.get('Content-Length', '0'))
        except ValueError:
            self.send_error(400)
            return
        if not 0 <= size <= 512:
            self.send_error(413)
            return
        data = self.rfile.read(size)
        start = time.monotonic()
        future = asyncio.run_coroutine_threadsafe(
            bridge.request(self.path, self.headers.get('X-Lumen-Session'), data), loop)
        try:
            result = future.result(timeout=35)
            status = 200
        except Exception as exc:
            future.cancel()
            status = 502
            message = '蓝牙操作超时，请检查配对窗口' if isinstance(exc, TimeoutError) else str(exc)
            result = {'error': message}
            print(type(exc).__name__, result['error'], flush=True)
        binary = isinstance(result, bytes)
        body = result if binary else json.dumps(result).encode()
        packet = data if self.path == '/write' else body if binary else b''
        print(time.strftime('%H:%M:%S'), self.path, status, 'op', packet[0] if packet else '-',
              'bytes', len(packet), 'ms', round((time.monotonic() - start) * 1000), flush=True)
        self.send_response(status)
        self.send_header('Content-Type', 'application/octet-stream' if binary else 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except ConnectionError:
            # 开发工具重编译时旧请求可能已关闭。
            self.close_connection = True


class BridgeServer(ThreadingHTTPServer):
    """Windows 禁止两个桥复用同一端口，避免连接与读写落到不同 GATT 会话。"""
    allow_reuse_address = False

    def server_bind(self):
        if hasattr(socket, 'SO_EXCLUSIVEADDRUSE'):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


async def main():
    global loop, bridge
    loop = asyncio.get_running_loop()
    bridge = FrameBridge()
    with BridgeServer((HOST, PORT), Handler) as server:
        print(f'Windows BLE bridge on {HOST}:{PORT}', flush=True)
        worker = loop.run_in_executor(None, server.serve_forever)
        try:
            while not worker.done():
                await asyncio.sleep(5)
                async with bridge.lock:
                    if bridge.client and time.monotonic() - bridge.last_use > 60:
                        await bridge.close()
        finally:
            server.shutdown()
            await bridge.close()


if __name__ == '__main__':
    asyncio.run(main())
