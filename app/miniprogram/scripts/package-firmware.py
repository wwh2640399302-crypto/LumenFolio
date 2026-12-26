"""校验 Release 应用镜像，生成随小程序发布的清单及按需加载的两个数据分包。"""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import zlib

ROOT = Path(__file__).resolve().parents[3]
APP = ROOT / "app/miniprogram/miniprogram"
RELEASE = ROOT / "build/release"
MANIFEST = APP / "frame/firmware-manifest.js"


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def unpack_release(tag):
    """发布已在本机签名并随小程序入库的同一份镜像，CI 只持有公钥。"""
    version = json.loads((ROOT / "main/release.json").read_text("utf-8"))["version"]
    require(tag == "firmware-v" + version, "发布标签与固件版本不匹配")
    parts = []
    for name in ("ota-a", "ota-b"):
        module = (APP / name / "image.js").read_text("utf-8")
        parts.append(json.loads(module.removeprefix("module.exports = ")))
    image = zlib.decompress(base64.b64decode("".join(parts), validate=True))
    return image


def generate(image):
    info = json.loads((ROOT / "main/release.json").read_text("utf-8"))
    config = (RELEASE / "sdkconfig").read_text("utf-8")
    require("CONFIG_COMPILER_OPTIMIZATION_SIZE=y" in config, "请选择 release 构建")
    require(len(image) >= 288, "固件文件不完整")
    require("CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE=y" in config, "缺少 OTA 回滚保护")
    require(image[0] == 0xE9 and image[12:14] == b"\x09\x00" and
            image[32:36] == b"\x32\x54\xcd\xab", "需要 ESP32-S3 应用镜像")
    require("CONFIG_SECURE_SIGNED_ON_UPDATE_NO_SECURE_BOOT=y" in config,
            "Release 需要开启 OTA 签名校验，请更新已有 release 配置")
    require(len(image) % 4096 == 0 and image[-4096:-4094] == bytes([0xE7, 2]),
            "缺少 ESP32-S3 RSA 签名扇区")
    public_key = Path(__file__).with_name("ota-public.pem")
    with tempfile.TemporaryDirectory() as folder:
        candidate = Path(folder) / "LumenFolio.bin"
        candidate.write_bytes(image)
        subprocess.run([sys.executable, "-m", "espsecure", "verify-signature", "--version", "2",
                        "--keyfile", str(public_key), str(candidate)], check=True)
    payload = image[:-4096]
    require(image[23] == 1 and hashlib.sha256(payload[:-32]).digest() == payload[-32:],
            "ESP-IDF 镜像摘要无效")
    version = image[48:80].split(b"\0")[0].decode()
    require(image[80:112].split(b"\0")[0] == b"LumenFolio", "项目名称不匹配")
    require(re.fullmatch(r"\d+\.\d+\.\d+", version) and version == info["version"],
            "请先更新发布版本并重新构建 release")
    require(type(info["build"]) is int and info["build"] > 0, "构建号必须为正整数")
    marker = '"hardware":"%s","build":%d' % (info["hardware"], info["build"])
    require(marker.encode() in image, "硬件型号或构建号与固件不一致")
    info.update(project="LumenFolio", imageId=image[176:208].hex(), size=len(image),
                sha256=hashlib.sha256(image).hexdigest())
    encoded = base64.b64encode(zlib.compress(image, 9)).decode("ascii")
    require(zlib.decompress(base64.b64decode(encoded)) == image, "固件压缩校验失败")
    split = len(encoded) // 2
    outputs = {}
    for name, part in zip(("ota-a", "ota-b"), (encoded[:split], encoded[split:])):
        body = 'module.exports = "' + part + '"\n'
        require(len(body) < 1900000, "固件数据分包超过发布预算，请增加分片")
        outputs[APP / name / "image.js"] = body
    outputs[MANIFEST] = "module.exports = " + json.dumps(info, ensure_ascii=False, indent=2) + "\n"
    return outputs


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="只检查已生成的发布文件")
    parser.add_argument("--build", action="store_true", help="先在 ESP-IDF 环境中构建 release")
    parser.add_argument("--export-tag", help="校验并还原标签对应的已签名发布镜像")
    args = parser.parse_args()
    if args.export_tag:
        args.check = True
    if args.build:
        require("IDF_PATH" in os.environ, "请先加载 ESP-IDF 开发环境")
        idf = Path(os.environ["IDF_PATH"]) / "tools/idf.py"
        subprocess.run([sys.executable, str(idf), "--preset", "release", "build"], cwd=ROOT, check=True)
    binary = RELEASE / "LumenFolio.bin"
    image = unpack_release(args.export_tag) if args.export_tag else binary.read_bytes()
    for path, body in generate(image).items():
        if args.check:
            if not args.export_tag or path == MANIFEST:
                require(path.exists() and path.read_text("utf-8") == body, f"需要重新生成 {path.name}")
        else:
            path.parent.mkdir(exist_ok=True)
            temp = path.with_suffix(".tmp")
            temp.write_bytes(body.encode())
            temp.replace(path)
        print(path.relative_to(ROOT), len(body.encode()))
    if args.export_tag:
        (RELEASE / "published.bin").write_bytes(image)


if __name__ == "__main__":
    main()
