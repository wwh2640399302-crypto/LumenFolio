const test = require("node:test")
const assert = require("node:assert/strict")
const { createHash, randomBytes } = require("node:crypto")
const { FrameSession } = require("../miniprogram/frame/session")
const { sha256 } = require("../miniprogram/frame/sha256")
const { release, shortReleaseName, currentVersionLabel, updateInfo, unpack } = require("../miniprogram/frame/firmware")
const { inspectFirmware } = require("../miniprogram/frame/protocol")
const source = require("../../../main/release.json")

const target = { version: "0.3.10", build: 3010, hardware: "Board1", project: "LumenFolio", size: 2000000, imageId: "new" }
const older = { project: "LumenFolio", version: "0.3.9", hardware: "Board1", build: 3009, image_id: "old" }

test("升级提示按硬件型号和 build 号比较；同构建、新构建和缺少 build 不推送", () => {
  const available = patch => !!updateInfo({ ...older, ...patch }, target).available
  assert.ok(available({}))
  assert.ok(available({ version: "0.3.10" }))
  assert.ok(available({ version: "0.4.0" }))
  for (const patch of [
    { project: "Other" }, { hardware: undefined }, { hardware: "Board2" },
    { build: undefined }, { build: 3010 }, { build: 3011 }, { build: "invalid" },
    { pending_verify: true }, { capacity: 0 }, { capacity: 1000 }, { image_id: "new" },
    { phase: "rollback_failed" },
  ]) assert.equal(available(patch), false)
  assert.equal(updateInfo({ ...older, build: 3010 }, target).label, "已是最新版本")
  assert.equal(updateInfo({ ...older, build: 3011 }, target).label, "相框版本高于内置版本")
  assert.equal(shortReleaseName("0.6.1-release"), "0.6.1-Rel")
  assert.equal(shortReleaseName("0.6.2-dev"), "0.6.2-Dev")
  assert.equal(currentVersionLabel({ version: "0.6.1", image_id: "new" }, { name: "0.6.1-release", imageId: "new" }), "0.6.1-Rel")
  assert.equal(currentVersionLabel({ version: "0.6.8", image_id: "old" }, { name: "0.6.1-release", imageId: "new" }), "0.6.8-Dev")
  assert.equal(currentVersionLabel({ version: "0.6.2", channel: "release", image_id: "x" }, target), "0.6.2-Rel")
  assert.equal(updateInfo(older, { ...target, name: "0.3.10-release" }).label, "发现新版本 0.3.10-Rel")
})

test("完整镜像 SHA-256 覆盖尾块边界", () => {
  for (const length of [0, 1, 55, 56, 63, 64, 65, 120, 128]) {
    const input = Uint8Array.from(randomBytes(length))
    assert.equal(sha256(input.buffer), createHash("sha256").update(input).digest("hex"))
  }
})

function bundledImage() {
  global.wx = { base64ToArrayBuffer: text => Uint8Array.from(Buffer.from(text, "base64")).buffer }
  return unpack(require("../miniprogram/ota-a/image"), require("../miniprogram/ota-b/image"))
}

test("内置分包解压结果匹配完整摘要、发布清单和项目镜像头", () => {
  const image = bundledImage()
  for (const key of Object.keys(source)) assert.deepEqual(release[key], source[key])
  assert.equal(image.byteLength, release.size)
  const marker = `"hardware":"${source.hardware}","build":${source.build}`
  assert.ok(Buffer.from(image).includes(marker), "内置镜像中的硬件和构建号必须与发布清单一致")
  assert.equal(inspectFirmware(image, { requireChecksum: true }).imageId, release.imageId)
  assert.deepEqual([...new Uint8Array(image, image.byteLength - 4096, 2)], [0xe7, 2])
  assert.equal(inspectFirmware(image).version, release.version)
  assert.equal(createHash("sha256").update(new Uint8Array(image)).digest("hex"), release.sha256)
  assert.throws(() => unpack(require("../miniprogram/ota-b/image"), require("../miniprogram/ota-a/image")))
})

const beforeUpload = {
  project: release.project, hardware: release.hardware, version: "0.0.1", build: 1, identity: "A",
  phase: "idle", pending_verify: false, running_partition: "factory", boot_partition: "factory",
  update_partition: "ota_0", capacity: 4194304,
}

test("升级前重新读取状态，电量保护、刷屏、换板和已升级都阻止上传", async () => {
  const image = bundledImage()
  let uploads = 0
  const session = new FrameSession({ kind: "wifi", request: async () => { uploads++ } })
  for (const patch of [{ power_mode: "protect", charge: "idle" }, { display_state: "busy" },
    { hardware: "other" }, { build: release.build }, { usb_state: "connected" },
    { update_partition: undefined }, { update_partition: "factory" }, { capacity: 0 },
    { phase: "pending_verify" }, { pending_verify: true }, { phase: "rollback_failed" },
    { running_partition: "ota_0", boot_partition: "ota_0" }, { identity: "" }, { boot_partition: "ota_1" }]) {
    session.status = async () => ({ ...beforeUpload, ...patch })
    await assert.rejects(session.sendFirmware(image, () => {}, release))
  }
  assert.equal(uploads, 0)
})

test("上传回执丢失后只核对目标分区，不重发镜像", async () => {
  let uploads = 0
  const session = new FrameSession({ kind: "wifi", request: async () => {
    uploads++
    throw new Error("response lost")
  } })
  session.status = async () => uploads ? {
    ...release, identity: "A", image_id: release.imageId, running_partition: "ota_0", boot_partition: "ota_0",
    pending_verify: false, ready: true, phase: "idle", display_state: "idle",
  } : beforeUpload
  assert.equal(await session.sendFirmware(bundledImage(), () => {}, release), release.version)
  assert.equal(uploads, 1)
})
