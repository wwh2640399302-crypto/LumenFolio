# 0.6.8 更新报告

本次发布同步 **`0.5.5`（`build 5005`）签名固件 OTA 包**（合入 `playlist_register_widget()` 补发 `app_gallery_changed()` 通知），并补齐主包 `LFTitle` 新增字形 `延`；实机已完成 `0.5.4 → 0.5.5` **Wi-Fi OTA** 升级确认。

## 主要更新

- **内置固件 `0.5.5` 同步**：`ota-a` / `ota-b` 与 `firmware-manifest.js` 更新至 `0.5.5-Release`（`build 5005`，`imageId: f1b9d8e5...04d`，RSA 验签通过）。
- **字库补齐**：主包 `LFTitle` 补齐 `延`（共 `830` 字形，`460.0 KiB`）。

## 包体与验证

- 包体分布：主包 `1691.2 KiB`、`memo-font-a` `962.6 KiB`、`memo-font-b` `962.6 KiB`、`ota-a` `1082.2 KiB`、`ota-b` `1082.2 KiB`，总计 `5.65 MiB`。
- 实机 Wi-Fi OTA（Board1）：`0.5.4 → 0.5.5` 自动选择 `wifi`（`192.168.1.105`），上传 20 秒、重启自检并确认总计约 44 秒；回读 `ota_1` / `build 5005` / `pending_verify: false` / `last_error: 0` / `image_id` 精确匹配（确认后电池浅睡导致恢复蓝牙时短暂超时）。
- `bundled-firmware.test.js`（`5/5`）与 `package-firmware.py --check`（RSA 验签）均通过。
