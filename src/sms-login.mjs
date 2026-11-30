import { fetchUserId } from "./api.mjs"
import { findBrowser, startLoginWindow } from "./cdp-login.mjs"
import { maskPhone } from "./credential.mjs"
import { loginPanelFromPageProbe } from "./page-probe.mjs"

const AUTHORIZATION_KEY = "authorization"
const FLOW_LIFETIME_MS = 10 * 60_000
const SEND_CONFIRM_WINDOW_MS = 20_000
const LOGIN_WAIT_MS = 120_000
const POLL_INTERVAL_MS = 1200
const HANDS_OFF_MS = 6000
const CAPTCHA_POLL_INTERVAL_MS = 3000

export function normalizeMobile(rawMobile) {
  const digitsOnly = String(rawMobile || "").replace(/[\s-]/g, "").replace(/^\+?86/, "")
  return /^1[3-9]\d{9}$/.test(digitsOnly) ? digitsOnly : ""
}

export function validSmsCode(rawCode) {
  return /^\d{6}$/.test(String(rawCode || "").trim())
}

export function mobilePrompt(message = "移动云盘手机号（11 位）") {
  return {
    type: "text",
    key: "mobile",
    message,
    placeholder: "输入登录云盘的手机号，插件会替你填进登录窗口",
    validate: (value) => (normalizeMobile(value) ? undefined : "手机号格式不正确"),
  }
}

export function smsCodePrompt(message = "短信验证码（6 位）；输入 0 重发") {
  return {
    type: "password",
    key: "sms_code",
    message,
    placeholder: "输入手机收到的 6 位验证码；输入 0 重发短信",
    validate: (value) =>
      String(value).trim() === "0" || validSmsCode(value) ? undefined : "请输入 6 位数字验证码；输入 0 可重发",
  }
}

export function captchaHostHint(failedHosts) {
  const captchaHosts = (failedHosts || []).filter((failedHost) => /aliyuncs|alicdn|captcha|cmicapm/i.test(failedHost))
  if (!captchaHosts.length) return ""
  return `；验证码域名没加载成功：${captchaHosts.slice(0, 3).join(", ")}。把登录窗口换成直连或可用代理再试（MCLOUD_LOGIN_PROXY）`
}

export function describePanel(panel) {
  if (!panel) return "登录页还没出来"
  if (panel.codeInputs > 0 && panel.loginButton > 0) return "验证码输入框已就绪"
  if (panel.phoneInputs > 0) return "手机号输入框已就绪"
  return "登录面板还没渲染"
}

export function panelSummaryFromProbe(rawProbe) {
  return describePanel(loginPanelFromPageProbe(rawProbe))
}

export function createSmsLoginMethod({
  openWindow = startLoginWindow,
  verifyCredential = async (authorizationText) => ({ ok: true, userId: await fetchUserId({ authorization: authorizationText }) }),
  findBrowserExecutable = findBrowser,
  now = () => Date.now(),
  wait = (milliseconds) => new Promise((resolveWait) => setTimeout(resolveWait, milliseconds)),
} = {}) {
  let pendingFlow = null
  let lastFailureMessage = ""

  const stopFlow = (flow) => {
    try {
      flow?.loginWindow?.stop()
    } catch {}
    if (flow) flow.loginWindow = null
  }

  const closeFlow = (flow, failureMessage = "") => {
    if (!flow) return
    flow.failure = failureMessage || flow.failure || ""
    if (failureMessage) {
      flow.stage = "closed"
      flow.credential = null
      lastFailureMessage = failureMessage
    }
    stopFlow(flow)
  }

  const activeFlow = () => {
    if (!pendingFlow) return null
    if (pendingFlow.stage === "closed") {
      pendingFlow = null
      return null
    }
    if (now() > pendingFlow.expiresAt) {
      closeFlow(pendingFlow, "短信登录超时（10 分钟），请重新登录")
      pendingFlow = null
      return null
    }
    return pendingFlow
  }

  const waitForSendConfirmation = async (flow) => {
    const deadline = now() + SEND_CONFIRM_WINDOW_MS
    let panel = null
    await wait(HANDS_OFF_MS)
    for (;;) {
      if (flow.loginWindow.smsSendRequested?.() === true) return flow.loginWindow.readPanel().catch(() => null)
      panel = await flow.loginWindow.readPanel().catch(() => null)
      const captchaShown = panel && panel.captchaNodes > 0
      if (captchaShown || now() > deadline) return panel
      await wait(CAPTCHA_POLL_INTERVAL_MS)
    }
  }

  const sendCode = async (flow) => {
    const fillResult = await flow.loginWindow.fillVisibleInput({ maxLength: 11, text: flow.phone }).catch(() => "error")
    if (fillResult !== "filled") {
      closeFlow(flow, `登录窗口里没找到手机号输入框（${fillResult || "页面没就绪"}）。请重新登录，等登录页出来再试`)
      pendingFlow = null
      return null
    }
    const clickedCount = await flow.loginWindow.clickText("获取验证码").catch(() => 0)
    const panel = await waitForSendConfirmation(flow)
    const sendRequested = flow.loginWindow.smsSendRequested?.() === true
    const failedHosts = await flow.loginWindow.failedHosts().catch(() => [])
    const captchaReport = captchaHostHint(failedHosts)
    flow.stage = "code"
    if (panel && (panel.captchaNodes > 0 || (!sendRequested && panel.pictureCodeInputs === 0))) {
      await flow.loginWindow
        .showNotice?.("插件已填好手机号。请拖动滑块完成验证——拖完不用切回这里，短信会自己发。")
        .catch(() => null)
    }
    if (panel && panel.captchaNodes > 0) {
      return smsCodePrompt(`已替你填好手机号，登录窗口里弹出了滑块验证码：拖一下滑块，再回到这里输入短信验证码（输入 0 重发）${captchaReport}`)
    }
    if (sendRequested || (panel && (panel.countdown > 0 || panel.resendButton > 0))) {
      return smsCodePrompt(`验证码已发出（${maskPhone(flow.phone)}）。收到后把 6 位数字填在这里；输入 0 重发${captchaReport}`)
    }
    const clickHint = clickedCount > 0 ? "已经点过「获取验证码」但没看到发送请求" : "页面上没找到「获取验证码」按钮"
    await flow.loginWindow
      .showNotice?.(`插件点过「获取验证码」，但没看到请求发出。\n请在这个窗口里手动点一次（有滑块就拖一下）。`)
      .catch(() => null)
    return smsCodePrompt(`${clickHint}：手机收到短信就直接填；没收到请在登录窗口里手动操作（滑块要拖）${captchaReport}`)
  }

  const submitCode = async (flow, smsCode) => {
    const fillResult = await flow.loginWindow.fillVisibleInput({ maxLength: 6, text: smsCode }).catch(() => "error")
    if (fillResult !== "filled") {
      flow.stage = "code"
      return smsCodePrompt(`登录窗口里没找到验证码输入框（${fillResult || "页面没就绪"}）：在窗口里手动输入验证码也能继续`)
    }
    await flow.loginWindow.clickText("登录/注册").catch(() => 0)
    await flow.loginWindow.clickText("登录").catch(() => 0)
    flow.stage = "verifying"
    const captured = await flow.loginWindow.waitForCredential({ timeoutMs: LOGIN_WAIT_MS, verify: verifyCredential })
    if (!captured.ok) {
      flow.stage = "code"
      return smsCodePrompt(`${captured.reason}。可以再输一次验证码，或输入 0 重发`)
    }
    flow.credential = {
      authorizationText: captured[AUTHORIZATION_KEY] || "",
      phone: captured.account,
      userId: captured.userId || "",
      unverified: captured.unverified === true,
    }
    flow.stage = "verified"
    closeFlow(flow)
    return null
  }

  async function ask(inputs = {}) {
    const flow = activeFlow()
    const hasInputs = Object.keys(inputs || {}).length > 0

    if (!flow) {
      if (hasInputs) return null
      closeFlow(pendingFlow)
      if (!findBrowserExecutable(process.env)) throw new Error("没找到 Chrome/Edge：装一个，或用 MCLOUD_BROWSER_EXE 指定路径")
      const loginWindow = await openWindow()
      lastFailureMessage = ""
      pendingFlow = {
        stage: "phone",
        phone: "",
        loginWindow,
        createdAt: now(),
        expiresAt: now() + FLOW_LIFETIME_MS,
        credential: null,
        failure: "",
      }
      return mobilePrompt()
    }

    if (flow.stage === "verified") return null
    if (flow.stage === "code") {
      const rawCode = String(inputs.sms_code ?? "").trim()
      if (rawCode === "0") return sendCode(flow)
      if (!validSmsCode(rawCode)) return smsCodePrompt("请输入 6 位数字验证码；输入 0 可重发")
      return submitCode(flow, rawCode)
    }
    if (!Object.hasOwn(inputs, "mobile")) return mobilePrompt()
    const phone = normalizeMobile(inputs.mobile)
    if (!phone) return mobilePrompt("手机号格式不正确")
    flow.phone = phone
    return sendCode(flow)
  }

  async function authorize(_inputs = {}) {
    const flow = pendingFlow
    const completedCredential = flow?.stage === "verified" ? flow.credential : null
    const failureMessage = flow?.failure || lastFailureMessage || "短信登录未完成，请重新登录"
    pendingFlow = null
    closeFlow(flow, completedCredential ? "" : failureMessage)
    if (!completedCredential?.authorizationText) return { type: "failed", error: failureMessage }
    lastFailureMessage = ""
    const maskedPhone = maskPhone(completedCredential.phone) || "移动云盘"
    return {
      type: "success",
      key: completedCredential.authorizationText,
      accountId: maskedPhone,
      ...(completedCredential.userId ? { uid: completedCredential.userId } : {}),
      metadata: { kind: "mcloud-sms", phone: maskedPhone, ...(completedCredential.unverified ? { unverified: true } : {}) },
    }
  }

  return {
    type: "api",
    label: "手机号 + 短信验证码（自动填表）",
    placeholder: "插件替你点「获取验证码」，你只需把收到的 6 位数字填进来",
    prompts: [mobilePrompt(), smsCodePrompt()],
    ask,
    authorize,
  }
}
