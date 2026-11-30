import { fetchUserId } from "./api.mjs"
import { findBrowser, startLoginWindow } from "./cdp-login.mjs"
import { maskPhone } from "./credential.mjs"

const QR_SELECTOR = ".qr-show"
const QR_POLL_TIMEOUT_MS = 240_000
const PANEL_READY_TIMEOUT_MS = 25_000
const AUTHORIZATION_KEY = "authorization"

export function qrNoticeText() {
  return "插件已切到扫码登录。\n用「中国移动云盘」App 扫这个二维码，并在手机上点确认。\n这条登录路不需要滑块，也不需要短信验证码。"
}

export function qrInstructionsText() {
  return (
    "已经打开登录窗口并切到扫码：用「中国移动云盘」App 扫窗口里的二维码，手机上点确认，" +
    "然后回到这里点「继续」。扫码登录没有滑块和短信验证码。"
  )
}

export function createQrLoginMethod({
  openWindow = startLoginWindow,
  verifyCredential = async (authorizationText) => ({ ok: true, userId: await fetchUserId({ authorization: authorizationText }) }),
  findBrowserExecutable = findBrowser,
  wait = (milliseconds) => new Promise((resolveWait) => setTimeout(resolveWait, milliseconds)),
} = {}) {
  return {
    type: "oauth",
    label: "App 扫码登录（免验证码）",
    placeholder: "用中国移动云盘 App 扫码确认，不弹滑块、不发短信",

    async authorize() {
      if (!findBrowserExecutable(process.env)) {
        const missingText = "没找到 Chrome/Edge：装一个，或用 MCLOUD_BROWSER_EXE 指定路径"
        return {
          url: "",
          opened: true,
          method: "auto",
          instructions: missingText,
          async callback() {
            return { type: "failed", error: missingText }
          },
        }
      }

      let loginWindow
      try {
        loginWindow = await openWindow()
      } catch (launchError) {
        const launchMessage = String(launchError?.message || launchError)
        return {
          url: "",
          opened: true,
          method: "auto",
          instructions: `登录窗口没打开。${launchMessage}`,
          async callback() {
            return { type: "failed", error: `登录窗口没打开。${launchMessage}` }
          },
        }
      }

      return {
        url: "",
        opened: true,
        method: "auto",
        instructions: qrInstructionsText(),
        async callback() {
          try {
            const panelDeadline = Date.now() + PANEL_READY_TIMEOUT_MS
            for (;;) {
              const panel = await loginWindow.readPanel().catch(() => null)
              if (panel && (panel.phoneInputs > 0 || panel.loginButton > 0)) break
              if (Date.now() > panelDeadline) {
                return { type: "failed", error: "登录页没加载出登录面板：登录窗口里检查网络后重试" }
              }
              await wait(1200)
            }
            await loginWindow.clickSelector(QR_SELECTOR).catch(() => 0)
            await loginWindow.showNotice(qrNoticeText()).catch(() => null)
            const captured = await loginWindow.waitForCredential({ timeoutMs: QR_POLL_TIMEOUT_MS, verify: verifyCredential })
            if (!captured.ok) return { type: "failed", error: `${captured.reason}。请重新点登录再扫一次。` }
            const maskedAccount = maskPhone(captured.account) || "移动云盘"
            const successRecord = {
              type: "success",
              key: captured[AUTHORIZATION_KEY],
              accountId: maskedAccount,
              metadata: { kind: "mcloud-qr", phone: maskedAccount, ...(captured.unverified ? { unverified: true } : {}) },
            }
            if (captured.userId) successRecord.uid = captured.userId
            return successRecord
          } finally {
            loginWindow.stop()
          }
        },
      }
    },
  }
}
