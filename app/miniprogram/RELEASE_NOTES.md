# 0.6.7 更新报告

本次发布修复切换菜单时顶部状态框闪烁、图库在线预览大图返回后自动收起，并按存储代次跳过图库/组件/设置/首页的无变更重复刷新与进度条。

## 主要更新

- **顶部状态栏防闪烁**：`<status-info />` 在 `attached` 阶段即同步当前会话状态（消除新页面首帧「未连接」），`syncFromSession()` 仅下发变化字段，并预留 `.status-copy` 两行最小高度避免温湿度行有无引起上下抖动。
- **图库大图预览返回保展开**：`enlarge()` 与 `onHide()` / `onShow()` 协作保留同一会话的展开态与预览文件引用，退出 `wx.previewImage` 不再自动缩回；普通切页或切换会话仍正常释放与重置。
- **跳过无变更重复刷新**：`widget-target.js` 新增 `isFreshStorage()`（要求设备、卡号、USB 写入版本、挂载代次、图库版本五项齐全且一致），图库、组件（含天气设置/预览及「全部组件」返回）、设置页轮播/Wi-Fi 与首页 Wi-Fi 在数据未变时不再重复请求和闪进度条。手动刷新、展开设置项或任一代次变化仍正常重读。
- **下位机通知补齐**：`main/playlist.cpp` 的 `playlist_register_widget()` 补上 `app_gallery_changed()`，重试登记小组件也会推进 `gallery_version` 并推送 BLE 通知（内置 OTA 包仍沿用已签名的 `0.5.4`，待下次固件签发同步）。

## 验证

- 小程序全量单元测试：`node --test Project/app/miniprogram/test/*.test.js`（`144/144` 通过，含新增 `test/ui-polish.test.js`）。
- 下位机存储宿主测试：`tools/run_storage_host_tests.ps1`（`-Wall -Wextra -Werror` 编译通过，`1741` 项故障注入检查通过）。
