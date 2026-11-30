import assert from "node:assert/strict"
import test from "node:test"

import {
  captchaHostHint,
  createSmsLoginMethod,
  describePanel,
  normalizeMobile,
  smsCodePrompt,
  validSmsCode,
} from "../src/sms-login.mjs"

const PHONE = "13800138000"
const BASIC_TOKEN = `Basic ${Buffer.from(`mobile:${PHONE}:${"k".repeat(32)}`, "utf8").toString("base64")}`

function createFakeWindow({ fillResults = ["filled", "filled"], panels = [], captured = null, failedHosts = [] } = {}) {
  const calls = { fills: [], clicks: [], starts: 0, stops: 0, waits: 0 }
  const panelQueue = [...panels]
  const fakeWindow = {
    async fillVisibleInput(request) {
      calls.fills.push(request)
      return fillResults.shift() || "filled"
    },
    async clickText(labelText) {
      calls.clicks.push(labelText)
      return 1
    },
    async readPanel() {
      return panelQueue.length ? panelQueue.shift() : { phoneInputs: 1, codeInputs: 1, sendButton: 0, resendButton: 1, loginButton: 1, captchaNodes: 0 }
    },
    async failedHosts() {
      return failedHosts
    },
    async waitForCredential({ timeoutMs, verify }) {
      calls.waits += 1
      calls.lastTimeoutMs = timeoutMs
      calls.lastVerify = verify
      return captured || { ok: false, reason: "还没拿到令牌" }
    },
    stop() {
      calls.stops += 1
    },
  }
  return { fakeWindow, calls }
}

test("手机号规范化：去掉空格与 +86，非法值返回空", () => {
  assert.equal(normalizeMobile(PHONE), PHONE)
  assert.equal(normalizeMobile(`+86 ${PHONE.slice(0, 3)} ${PHONE.slice(3)}`), PHONE)
  assert.equal(normalizeMobile("12345"), "")
  assert.equal(normalizeMobile(""), "")
})

test("验证码校验：只要 6 位数字，0 代表重发", () => {
  assert.equal(validSmsCode("123456"), true)
  assert.equal(validSmsCode("12345"), false)
  assert.equal(validSmsCode("abcdef"), false)
  assert.ok(smsCodePrompt().validate("0") === undefined, "0 是重发指令")
  assert.ok(smsCodePrompt().validate("123456") === undefined)
  assert.match(smsCodePrompt().validate("12"), /6 位/)
})

test("短信登录：填手机号 → 自动点获取验证码 → 要验证码", async () => {
  const { fakeWindow, calls } = createFakeWindow()
  const method = createSmsLoginMethod({
    openWindow: async () => fakeWindow,
    findBrowserExecutable: () => "/usr/bin/google-chrome",
    verifyCredential: async () => ({ ok: true, userId: "user-1" }),
  })

  const phonePrompt = await method.ask({})
  assert.equal(phonePrompt.key, "mobile")
  assert.equal(calls.fills.length, 0)

  const codePrompt = await method.ask({ mobile: PHONE })
  assert.equal(codePrompt.key, "sms_code")
  assert.deepEqual(calls.fills[0], { maxLength: 11, text: PHONE }, "手机号必须真填进登录窗口")
  assert.ok(calls.clicks.includes("获取验证码"))
  assert.match(codePrompt.message, /验证码已发出/)
})

test("短信登录：验证码按钮消失（开始倒计时）→ 明确说已发出", async () => {
  const { fakeWindow } = createFakeWindow({
    panels: [{ phoneInputs: 1, codeInputs: 1, sendButton: 0, resendButton: 1, loginButton: 1, captchaNodes: 0 }],
  })
  const method = createSmsLoginMethod({ openWindow: async () => fakeWindow, findBrowserExecutable: () => "chrome" })
  await method.ask({})
  const codePrompt = await method.ask({ mobile: PHONE })
  assert.match(codePrompt.message, /验证码已发出/)
})

test("短信登录：弹出滑块验证码 → 提示去窗口里拖一下", async () => {
  const { fakeWindow } = createFakeWindow({
    panels: [{ phoneInputs: 1, codeInputs: 1, sendButton: 1, resendButton: 0, loginButton: 1, captchaNodes: 3 }],
  })
  const method = createSmsLoginMethod({ openWindow: async () => fakeWindow, findBrowserExecutable: () => "chrome" })
  await method.ask({})
  const codePrompt = await method.ask({ mobile: PHONE })
  assert.match(codePrompt.message, /滑块/)
})

test("短信登录：验证码域名加载失败 → 消息里点名是哪些域名", () => {
  const hint = captchaHostHint(["static-captcha.aliyuncs.com", "user-njs.yun.139.com"])
  assert.match(hint, /static-captcha\.aliyuncs\.com/)
  assert.doesNotMatch(hint, /user-njs/)
  assert.equal(captchaHostHint([]), "")
})

test("短信登录：填验证码 → 点登录 → 捕获令牌 → 成功记录用 key", async () => {
  const captured = { ok: true, account: PHONE, token: "k".repeat(32), authorization: BASIC_TOKEN, userId: "user-9" }
  const { fakeWindow, calls } = createFakeWindow({ captured })
  const method = createSmsLoginMethod({
    openWindow: async () => fakeWindow,
    findBrowserExecutable: () => "chrome",
    verifyCredential: async () => ({ ok: true, userId: "user-9" }),
  })

  await method.ask({})
  await method.ask({ mobile: PHONE })
  const finishedPrompt = await method.ask({ sms_code: "123456" })
  assert.equal(finishedPrompt, null, "验证成功后不再追问")
  assert.deepEqual(calls.fills[1], { maxLength: 6, text: "123456" })
  assert.ok(calls.clicks.includes("登录/注册"))
  assert.equal(calls.waits, 1)
  assert.equal(typeof calls.lastVerify, "function")

  const successRecord = await method.authorize({})
  assert.equal(successRecord.type, "success")
  assert.equal(successRecord.key, BASIC_TOKEN, "宿主只认顶层 key")
  assert.equal(successRecord.accountId, "138****8000")
  assert.equal(successRecord.uid, "user-9")
  assert.equal(successRecord.access, undefined, "不要再写 access，否则会被当成 oauth 记录")
})

test("短信登录：粘贴令牌前的空 authorize 报失败而不是抛异常", async () => {
  const method = createSmsLoginMethod({ openWindow: async () => createFakeWindow().fakeWindow, findBrowserExecutable: () => "chrome" })
  const failureRecord = await method.authorize({})
  assert.equal(failureRecord.type, "failed")
  assert.match(failureRecord.error, /没完成|重新登录/)
})

test("短信登录：上游校验不过 → 留在验证码这一步并带上原因", async () => {
  const { fakeWindow } = createFakeWindow({ captured: { ok: false, reason: "令牌没通过校验：05050006 暂无权限" } })
  const method = createSmsLoginMethod({ openWindow: async () => fakeWindow, findBrowserExecutable: () => "chrome" })
  await method.ask({})
  await method.ask({ mobile: PHONE })
  const retryPrompt = await method.ask({ sms_code: "654321" })
  assert.equal(retryPrompt.key, "sms_code")
  assert.match(retryPrompt.message, /暂无权限/)
})

test("短信登录：输入 0 重发，再次点获取验证码", async () => {
  const { fakeWindow, calls } = createFakeWindow()
  const method = createSmsLoginMethod({ openWindow: async () => fakeWindow, findBrowserExecutable: () => "chrome" })
  await method.ask({})
  await method.ask({ mobile: PHONE })
  const resendPrompt = await method.ask({ sms_code: "0" })
  assert.equal(resendPrompt.key, "sms_code")
  const sendClicks = calls.clicks.filter((labelText) => labelText === "获取验证码")
  assert.equal(sendClicks.length, 2, "重发必须再点一次获取验证码")
})

test("短信登录：找不到手机号输入框 → 关窗口并说明", async () => {
  const { fakeWindow, calls } = createFakeWindow({ fillResults: ["no-visible-input"] })
  const method = createSmsLoginMethod({ openWindow: async () => fakeWindow, findBrowserExecutable: () => "chrome" })
  await method.ask({})
  const result = await method.ask({ mobile: PHONE })
  assert.equal(result, null)
  assert.equal(calls.stops, 1, "失败要把临时窗口关掉")
  const failureRecord = await method.authorize({})
  assert.equal(failureRecord.type, "failed")
  assert.match(failureRecord.error, /手机号输入框/)
})

test("面板描述：三种状态各自说得清", () => {
  assert.equal(describePanel(null), "登录页还没出来")
  assert.match(describePanel({ phoneInputs: 1, codeInputs: 0, loginButton: 0, resendButton: 0, captchaNodes: 0 }), /手机号/)
  assert.match(describePanel({ phoneInputs: 1, codeInputs: 1, loginButton: 1, resendButton: 0, captchaNodes: 0 }), /验证码/)
})
