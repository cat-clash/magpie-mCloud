import assert from "node:assert/strict"
import path from "node:path"
import test from "node:test"

import {
  credentialCandidatesFromPageProbe,
  environmentRecordFromBlock,
  findBrowser,
  hostOfUrl,
  isUsableBrowserPath,
  launchArgs,
  launchEnvironment,
  loginProxyServer,
  parseDevToolsActivePort,
  pickDesktopSession,
  pickLoginPageTarget,
  shouldReplacePageTarget,
  startLoginWindow,
} from "../src/cdp-login.mjs"

test("启动参数：独立 profile + 调试端口 + 登录页，且不影响用户日常浏览器", () => {
  const args = launchArgs({ port: 9222, profile: "C:\\tmp\\p", url: "https://yun.139.com/w/#/" })
  assert.ok(args.includes("--remote-debugging-port=9222"))
  assert.ok(args.includes("--remote-allow-origins=*"))
  assert.ok(args.some((launchArgument) => launchArgument.startsWith("--user-data-dir=C:\\tmp\\p")), "必须用独立 profile")
  assert.ok(args.includes("--no-first-run"))
  assert.equal(args.at(-1), "https://yun.139.com/w/#/", "URL 放最后，Chrome 才当页面打开")
})

test("页面探测：JSON 字符串里的 auth 出候选，手机号带分隔符也认", () => {
  const state = JSON.stringify({ auth: { token: "t".repeat(40), accountPhone: "178 1234 4697" } })
  const candidateList = credentialCandidatesFromPageProbe(state)
  assert.equal(candidateList.length, 1)
  assert.equal(candidateList[0].phone, "17812344697")
  const decodedAuthorization = Buffer.from(candidateList[0].authorization.slice(6), "base64").toString("utf8")
  assert.equal(decodedAuthorization, `mobile:17812344697:${"t".repeat(40)}`)
})

test("页面探测：没登录（空 token / 手机号不合法）→ 无候选", () => {
  assert.deepEqual(credentialCandidatesFromPageProbe({ auth: { token: "", accountPhone: "17812344697" } }), [])
  assert.deepEqual(credentialCandidatesFromPageProbe({ auth: { token: "y".repeat(40), accountPhone: "12345" } }), [])
})

test("找浏览器：目录不算浏览器，可执行文件才算", async () => {
  const fsModule = await import("node:fs")
  const osModule = await import("node:os")
  const pathModule = await import("node:path")
  const temporaryDirectory = fsModule.mkdtempSync(pathModule.join(osModule.tmpdir(), "browser-path-"))
  const fakeBrowserFile = pathModule.join(temporaryDirectory, "google-chrome")
  fsModule.writeFileSync(fakeBrowserFile, "#!/bin/sh\n", { mode: 0o755 })
  assert.equal(isUsableBrowserPath(temporaryDirectory), false, "目录不能当浏览器")
  assert.equal(isUsableBrowserPath(fakeBrowserFile), true, "文件本身可以用")
  fsModule.rmSync(temporaryDirectory, { recursive: true, force: true })
})

test("找浏览器：macOS 从 PATH 找 chromium", () => {
  const foundBrowser = findBrowser(
    { PATH: "/opt/homebrew/bin:/usr/local/bin" },
    {
      platform: "darwin",
      homeDirectory: "/Users/user",
      fileExists: (candidatePath) => candidatePath === path.join("/opt/homebrew/bin", "chromium"),
    },
  )
  assert.equal(foundBrowser, path.join("/opt/homebrew/bin", "chromium"))
})

test("找浏览器：MCLOUD_BROWSER_EXE 指向不存在的路径就当没有", () => {
  assert.equal(findBrowser({ MCLOUD_BROWSER_EXE: "C:\\没有\\这个.exe" }), "")
})

test("找浏览器：Linux 认已安装的 google-chrome，不看 Windows 路径", () => {
  const foundBrowser = findBrowser(
    {},
    {
      platform: "linux",
      homeDirectory: "/home/user",
      fileExists: (candidatePath) => candidatePath === "/usr/bin/google-chrome",
    },
  )
  assert.equal(foundBrowser, "/usr/bin/google-chrome")
})

test("找浏览器：PATH 里的 google-chrome 也能用", () => {
  const foundBrowser = findBrowser(
    { PATH: "/opt/custom/bin" },
    {
      platform: "linux",
      homeDirectory: "/home/user",
      fileExists: (candidatePath) => candidatePath === path.join("/opt/custom/bin", "google-chrome"),
    },
  )
  assert.equal(foundBrowser, path.join("/opt/custom/bin", "google-chrome"))
})

test("桌面环境：服务没有 DISPLAY 时借用桌面会话", () => {
  const sessionRecord = environmentRecordFromBlock("PATH=/usr/bin\0DISPLAY=:1\0XAUTHORITY=/home/user/.Xauthority\0HOME=/home/user")
  assert.equal(sessionRecord.DISPLAY, ":1")
  assert.equal(sessionRecord.HOME, undefined, "只留下开窗口要用的变量")
  const pickedSession = pickDesktopSession([
    { DISPLAY: ":99" },
    { DISPLAY: ":1", XAUTHORITY: "/home/user/.Xauthority", isDesktopSession: true },
  ])
  assert.equal(pickedSession.DISPLAY, ":1")
  const launchRecord = launchEnvironment({ PATH: "/usr/bin" }, pickedSession)
  assert.equal(launchRecord.DISPLAY, ":1")
  assert.equal(launchRecord.XAUTHORITY, "/home/user/.Xauthority")
  assert.equal(launchEnvironment({ DISPLAY: ":0", PATH: "/usr/bin" }, pickedSession).DISPLAY, ":0", "进程自己有显示器时不改")
})

test("页面探测：三路（Vuex / localStorage / cookie）都能出候选", () => {
  const probeToken = "A".repeat(48)

  const vuexCandidates = credentialCandidatesFromPageProbe({ auth: { token: probeToken, accountPhone: "17812344697" } })
  assert.equal(vuexCandidates.length, 1)
  assert.equal(vuexCandidates[0].phone, "17812344697")

  const localStorageCandidates = credentialCandidatesFromPageProbe({
    ls: [["login_tokenInfo", JSON.stringify({ token: probeToken, account: "17812344697" })]],
  })
  assert.ok(
    localStorageCandidates.some((candidateEntry) => candidateEntry.phone === "17812344697"),
    "localStorage 里的 JSON 也要能配出来",
  )

  const cookieCandidates = credentialCandidatesFromPageProbe({ cookie: `token=${probeToken}; accountPhone=17812344697; other=1` })
  assert.ok(
    cookieCandidates.some((candidateEntry) => candidateEntry.token === probeToken && candidateEntry.phone === "17812344697"),
    "cookie 里要能交叉组合",
  )
})

test("页面探测：垃圾输入不产生候选", () => {
  assert.deepEqual(credentialCandidatesFromPageProbe(""), [])
  assert.deepEqual(credentialCandidatesFromPageProbe("不是 JSON"), [])
  assert.deepEqual(credentialCandidatesFromPageProbe({}), [])
  assert.deepEqual(credentialCandidatesFromPageProbe({ auth: { token: "short", accountPhone: "17812344697" } }), [], "token 太短不算")
  assert.deepEqual(credentialCandidatesFromPageProbe({ cookie: "token=abc" }), [], "没有手机号配不出来")
})

test("页面探测：同一组不重复", () => {
  const probeToken = "B".repeat(40)
  const candidateList = credentialCandidatesFromPageProbe({
    auth: { token: probeToken, accountPhone: "17812344697" },
    cookie: `token=${probeToken}; accountPhone=17812344697`,
  })
  assert.equal(candidateList.length, 1)
})

test("没有浏览器可开 → 明确报错，不静默", async () => {
  const savedBrowserExe = process.env.MCLOUD_BROWSER_EXE
  process.env.MCLOUD_BROWSER_EXE = "C:\\没有\\这个.exe"
  try {
    const browserExe = findBrowser(process.env)
    if (!browserExe) {
      await assert.rejects(() => startLoginWindow(), /没找到 Chrome\/Edge/)
    } else {
      assert.ok(launchArgs({ port: 1, profile: "x" }).length > 3)
    }
  } finally {
    if (savedBrowserExe === undefined) delete process.env.MCLOUD_BROWSER_EXE
    else process.env.MCLOUD_BROWSER_EXE = savedBrowserExe
  }
})

test("启动参数：给了代理就带上 --proxy-server，并让本机调试端口直连", () => {
  const args = launchArgs({ port: 0, profile: "C:\\tmp\\p", url: "https://yun.139.com/w/#/", proxyServer: "http://127.0.0.1:7897" })
  assert.ok(args.includes("--proxy-server=http://127.0.0.1:7897"))
  assert.ok(args.includes("--proxy-bypass-list=127.0.0.1;localhost"))
  assert.equal(args.at(-1), "https://yun.139.com/w/#/", "URL 仍然放最后")
})

test("启动参数：不给代理就强制直连，绕开系统代理（系统代理会把 139/阿里验证码走坏）", () => {
  const args = launchArgs({ port: 0, profile: "p", url: "https://yun.139.com/w/#/" })
  assert.ok(args.includes("--proxy-server=direct://"), "必须显式直连，不能让 Chrome 吃系统代理")
  assert.ok(args.includes("--proxy-bypass-list=*"))
  assert.equal(args.at(-1), "https://yun.139.com/w/#/")
})

test("登录代理：默认直连（139 与阿里验证码都是国内域名），要代理得显式给", () => {
  assert.equal(loginProxyServer({ MCLOUD_LOGIN_PROXY: "http://127.0.0.1:10090" }), "http://127.0.0.1:10090")
  assert.equal(loginProxyServer({ MCLOUD_LOGIN_PROXY: "none", HTTPS_PROXY: "http://127.0.0.1:7897" }), "")
  assert.equal(
    loginProxyServer({ HTTPS_PROXY: "http://127.0.0.1:7897" }),
    "",
    "上游代理常把 139/aliyuncs 走坏，登录窗口默认不吃环境代理",
  )
  assert.equal(loginProxyServer({}), "")
})

test("资源失败诊断：能从 URL 取出主机名", () => {
  assert.equal(hostOfUrl("https://static-captcha.aliyuncs.com/qst/PUZZLE/back.png"), "static-captcha.aliyuncs.com")
  assert.equal(hostOfUrl("不是 URL"), "")
  assert.equal(hostOfUrl(""), "")
})

test("页面探测：真实站点的空登录态不出候选", () => {
  const emptyLoginProbe = JSON.stringify({ auth: { token: "", authToken: "", accountPhone: "", account: "" }, ls: [["randomID", "x"]], ss: [] })
  assert.deepEqual(credentialCandidatesFromPageProbe(emptyLoginProbe), [])
})

test("调试端口文件：端口行加 ws 路径才认，残缺就当没有", () => {
  assert.deepEqual(parseDevToolsActivePort("51234\n/devtools/browser/abc-def\n"), { debugPort: 51234, websocketPath: "/devtools/browser/abc-def" })
  assert.equal(parseDevToolsActivePort(""), null)
  assert.equal(parseDevToolsActivePort("51234\n"), null)
  assert.equal(parseDevToolsActivePort("abc\n/devtools/browser/x\n"), null)
})

test("标签页选择：优先 139 页面，别把 about:blank 当登录页", () => {
  const targetList = [
    { id: "1", type: "page", url: "about:blank" },
    { id: "2", type: "page", url: "https://yun.139.com/w/#/" },
    { id: "3", type: "service_worker", url: "https://yun.139.com/sw.js" },
  ]
  assert.equal(pickLoginPageTarget(targetList)?.id, "2")
  assert.equal(pickLoginPageTarget([{ id: "1", type: "page", url: "about:blank" }]), null)
})

test("标签页选择：挂在 about:blank 上，等登录页出现就要重挂", () => {
  const targetList = [{ id: "2", type: "page", url: "https://yun.139.com/w/#/" }]
  assert.equal(shouldReplacePageTarget("about:blank", targetList), true)
  assert.equal(shouldReplacePageTarget("", targetList), true)
  assert.equal(shouldReplacePageTarget("https://yun.139.com/w/#/", targetList), false)
  assert.equal(shouldReplacePageTarget("about:blank", []), false, "页面还没起来时先别重挂")
})
