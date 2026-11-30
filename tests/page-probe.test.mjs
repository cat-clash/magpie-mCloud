import assert from "node:assert/strict"
import test from "node:test"

import {
  allCredentialCandidates,
  credentialCandidatesFromPageProbe,
  credentialFromRequestHeaders,
  directCredentialsFromPageProbe,
  loginPanelFromPageProbe,
  maskedPhoneInPageProbe,
  pageProbeSummary,
} from "../src/page-probe.mjs"

const PHONE = "13800138000"
const OTHER_PHONE = "17812344697"
const TOKEN = "Z".repeat(48)

test("页面探测：加密账号字段（base64）也能还原出手机号", () => {
  const encryptedAccount = Buffer.from(PHONE, "utf8").toString("base64")
  const candidateList = credentialCandidatesFromPageProbe({
    auth: { token: TOKEN, accountPhone: "", account: "" },
    ls: [["ACCOUNT_ENCRYPT", encryptedAccount]],
  })
  assert.equal(candidateList.length, 1)
  assert.equal(candidateList[0].phone, PHONE)
  assert.equal(candidateList[0].token, TOKEN)
})

test("页面探测：sessionStorage 与 localStorage 一样参与匹配", () => {
  const candidateList = credentialCandidatesFromPageProbe({
    ss: [
      ["TOKEN", TOKEN],
      ["accountPhone", OTHER_PHONE],
    ],
  })
  assert.equal(candidateList.length, 1)
  assert.equal(candidateList[0].phone, OTHER_PHONE)
})

test("页面探测：打码手机号不编造候选，只作为诊断信息", () => {
  const probeState = JSON.stringify({ auth: { token: TOKEN, accountPhone: "138****8000" } })
  assert.deepEqual(credentialCandidatesFromPageProbe(probeState), [])
  assert.equal(maskedPhoneInPageProbe(probeState), "138****8000")
})

test("页面探测：JWT 形状的令牌不看键名也认", () => {
  const jwtToken = `eyJhbGciOiJIUzI1NiJ9.${"a".repeat(32)}.${"b".repeat(16)}`
  const candidateList = credentialCandidatesFromPageProbe({ ls: [["anything", jwtToken]], cookie: `accountPhone=${PHONE}` })
  assert.ok(candidateList.some((candidateEntry) => candidateEntry.token === jwtToken))
})

test("页面探测：超长存储值不被丢弃（旧实现有 8000 字上限）", () => {
  const longValue = JSON.stringify({ token: TOKEN, accountPhone: PHONE, padding: "x".repeat(12000) })
  const candidateList = credentialCandidatesFromPageProbe({ ls: [["login_tokenInfo", longValue]] })
  assert.equal(candidateList.length, 1)
  assert.equal(candidateList[0].phone, PHONE)
})

test("页面探测：候选数量有上限，不会因为交叉组合爆掉", () => {
  const storageEntries = []
  for (let tokenIndex = 0; tokenIndex < 6; tokenIndex++) {
    storageEntries.push([`token_${tokenIndex}`, `${tokenIndex}`.repeat(20) + "T".repeat(20)])
  }
  const candidateList = credentialCandidatesFromPageProbe({ auth: { accountPhone: PHONE }, ls: storageEntries })
  assert.ok(candidateList.length <= 12)
})

test("登录面板：读到输入框与验证码按钮状态", () => {
  const panel = loginPanelFromPageProbe({
    panel: { phoneInputs: 1, codeInputs: 1, sendButton: 1, resendButton: 0, loginButton: 1, captchaNodes: 0, passwordInputs: 0 },
  })
  assert.equal(panel.phoneInputs, 1)
  assert.equal(panel.loginButton, 1)
  assert.equal(loginPanelFromPageProbe("不是 JSON"), null)
  assert.equal(loginPanelFromPageProbe({}), null)
})

test("直读凭据：页面里现成的 Basic 字符串不用手机号也能用", () => {
  const basicValue = `Basic ${Buffer.from(`mobile:${PHONE}:${"s".repeat(32)}`, "utf8").toString("base64")}`
  const directCredentials = directCredentialsFromPageProbe({ ls: [["AUTHORIZATION", basicValue]] })
  assert.equal(directCredentials.length, 1)
  assert.equal(directCredentials[0].phone, PHONE)
  assert.equal(directCredentials[0].token, "s".repeat(32))
  assert.equal(directCredentials[0].kind, "basic")
  assert.match(directCredentials[0].authorization, /^Basic /)
})

test("直读凭据：裸 base64 的 mobile:手机号:令牌 也还原", () => {
  const bareValue = Buffer.from(`mobile:${PHONE}:${"b".repeat(32)}`, "utf8").toString("base64")
  const directCredentials = directCredentialsFromPageProbe({ ls: [["logininfo", bareValue]] })
  assert.equal(directCredentials.length, 1)
  assert.equal(directCredentials[0].phone, PHONE)
  assert.equal(directCredentials[0].kind, "bare-base64")
  assert.equal(directCredentials[0].authorization, `Basic ${bareValue}`)
})

test("直读凭据：手机号打码也没有 Basic 时就什么也不给", () => {
  assert.deepEqual(directCredentialsFromPageProbe({ auth: { accountPhone: "138****8000", token: "x".repeat(40) } }), [])
})

test("候选合并：直读凭据排在配对候选前面，且同一个 Basic 不重复", () => {
  const basicValue = `Basic ${Buffer.from(`mobile:${PHONE}:${"m".repeat(32)}`, "utf8").toString("base64")}`
  const mergedCandidates = allCredentialCandidates({
    auth: { token: "m".repeat(32), accountPhone: PHONE },
    ls: [["AUTHORIZATION", basicValue]],
  })
  assert.equal(mergedCandidates.length, 1, "同一个令牌只留一条")
  assert.equal(mergedCandidates[0].kind, "basic", "直读的优先")
})

test("从请求头直取凭据：站点自己的 Authorization 就是最权威的那条", () => {
  const basicValue = `Basic ${Buffer.from(`mobile:${PHONE}:${"h".repeat(32)}`, "utf8").toString("base64")}`
  const observed = credentialFromRequestHeaders({
    "Content-Type": "application/json",
    Authorization: basicValue,
    "x-yun-api-version": "v1",
  })
  assert.ok(observed, "带 Authorization 的请求必须能取到相位")
  assert.equal(observed.phone, PHONE)
  assert.equal(observed.token, "h".repeat(32))
  assert.equal(observed.authorization, basicValue)
  assert.equal(credentialFromRequestHeaders({ "Content-Type": "application/json" }), null)
  assert.equal(credentialFromRequestHeaders(null), null)
})

test("从请求头直取凭据：大小写不同的头名也认", () => {
  const basicValue = `Basic ${Buffer.from(`pc:${PHONE}:${"i".repeat(32)}`, "utf8").toString("base64")}`
  const observed = credentialFromRequestHeaders({ authorization: basicValue })
  assert.equal(observed.phone, PHONE)
})

test("诊断摘要：能说清页面里到底存了什么", () => {
  const basicValue = `Basic ${Buffer.from(`mobile:${PHONE}:${"t".repeat(32)}`, "utf8").toString("base64")}`
  const summary = pageProbeSummary({
    location: "https://yun.139.com/w/#/",
    auth: { token: "t".repeat(32), accountPhone: PHONE, userDomainId: "" },
    ls: [
      ["AUTHORIZATION", basicValue],
      ["randomID", "x"],
    ],
    cookie: "token=abc",
    panel: { phoneInputs: 0, codeInputs: 0, loginButton: 0, sendButton: 0, resendButton: 0, captchaNodes: 0 },
  })
  assert.equal(summary.readable, true)
  assert.deepEqual(summary.filledAuthFields, ["token", "accountPhone"], "空值字段不列出")
  assert.deepEqual(summary.storageKeys, ["AUTHORIZATION", "randomID"])
  assert.equal(summary.hasBasicCredential, true)
  assert.deepEqual(summary.directCredentialKinds, ["basic"])
  assert.equal(summary.candidateCount, 1, "直读与配对拼出同一条 Basic，去重后只剩一条")
  assert.equal(summary.cookieLength, 9)
  assert.equal(pageProbeSummary("不是 JSON").readable, false)
  assert.equal(pageProbeSummary(null).readable, false)
})
