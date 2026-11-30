import assert from "node:assert/strict"
import test from "node:test"

import { createQrLoginMethod, qrInstructionsText, qrNoticeText } from "../src/qr-login.mjs"

const PHONE = "13800138000"
const BASIC_TOKEN = `Basic ${Buffer.from(`mobile:${PHONE}:${"q".repeat(32)}`, "utf8").toString("base64")}`

function createFakeWindow({ panels = [], captured = null } = {}) {
  const calls = { clicks: [], notices: [], stops: 0, waits: 0 }
  const panelQueue = [...panels]
  return {
    calls,
    fakeWindow: {
      async readPanel() {
        return panelQueue.length ? panelQueue.shift() : { phoneInputs: 1, codeInputs: 1, loginButton: 1 }
      },
      async clickSelector(selectorText) {
        calls.clicks.push(selectorText)
        return 1
      },
      async showNotice(noticeText) {
        calls.notices.push(noticeText)
        return "notice-shown"
      },
      async waitForCredential({ timeoutMs, verify }) {
        calls.waits += 1
        calls.timeoutMs = timeoutMs
        calls.verify = verify
        return captured || { ok: false, reason: "还没拿到令牌" }
      },
      stop() {
        calls.stops += 1
      },
    },
  }
}

test("扫码文案：说明这条登录路不需要滑块与短信", () => {
  assert.match(qrInstructionsText(), /扫码/)
  assert.match(qrInstructionsText(), /没有滑块/)
  assert.match(qrNoticeText(), /不需要滑块/)
})

test("扫码登录：开窗口 → 切到二维码 → 等扫码 → 成功记录用 key", async () => {
  const { fakeWindow, calls } = createFakeWindow({
    captured: { ok: true, account: PHONE, authorization: BASIC_TOKEN, userId: "user-7" },
  })
  const method = createQrLoginMethod({
    openWindow: async () => fakeWindow,
    findBrowserExecutable: () => "chrome",
    verifyCredential: async () => ({ ok: true, userId: "user-7" }),
  })

  const started = await method.authorize()
  assert.equal(started.opened, true)
  assert.match(started.instructions, /扫码/)
  const successRecord = await started.callback()
  assert.deepEqual(calls.clicks, [".qr-show"], "必须点二维码入口")
  assert.equal(calls.notices.length, 1, "窗口里要贴提示")
  assert.equal(calls.waits, 1)
  assert.equal(successRecord.type, "success")
  assert.equal(successRecord.key, BASIC_TOKEN)
  assert.equal(successRecord.accountId, "138****8000")
  assert.equal(successRecord.uid, "user-7")
  assert.equal(successRecord.access, undefined)
  assert.equal(calls.stops, 1, "取完令牌要关窗口")
})

test("扫码登录：登录页没出面板 → 明确报错并关窗口", async () => {
  const { fakeWindow, calls } = createFakeWindow({ captured: { ok: false } })
  fakeWindow.readPanel = async () => null
  const method = createQrLoginMethod({
    openWindow: async () => fakeWindow,
    findBrowserExecutable: () => "chrome",
    wait: async () => {},
  })
  const started = await method.authorize()
  const failureRecord = await started.callback()
  assert.equal(failureRecord.type, "failed")
  assert.match(failureRecord.error, /登录面板/)
  assert.equal(calls.stops, 1)
})

test("扫码登录：没浏览器 → 直接说明，不开窗口", async () => {
  let opened = 0
  const method = createQrLoginMethod({
    openWindow: async () => {
      opened += 1
      return createFakeWindow().fakeWindow
    },
    findBrowserExecutable: () => "",
  })
  const started = await method.authorize()
  assert.match(started.instructions, /Chrome\/Edge/)
  const failureRecord = await started.callback()
  assert.equal(failureRecord.type, "failed")
  assert.equal(opened, 0, "没浏览器就别开窗口")
})

test("扫码登录：令牌没通过校验 → 报错里带上原因", async () => {
  const { fakeWindow } = createFakeWindow({ captured: { ok: false, reason: "令牌没通过校验：05050006 暂无权限" } })
  const method = createQrLoginMethod({ openWindow: async () => fakeWindow, findBrowserExecutable: () => "chrome" })
  const started = await method.authorize()
  const failureRecord = await started.callback()
  assert.equal(failureRecord.type, "failed")
  assert.match(failureRecord.error, /暂无权限/)
})
