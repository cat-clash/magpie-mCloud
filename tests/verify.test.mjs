import assert from "node:assert/strict"
import test from "node:test"

import { verifyAuthorization } from "../src/api.mjs"

const AUTHORIZATION_HEADER = `Basic ${Buffer.from("mobile:13800138000:" + "v".repeat(32), "utf8").toString("base64")}`

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

test("校验：v1 直接成功就不再问 v2", async () => {
  const requestedVersions = []
  const verification = await verifyAuthorization({
    authorization: AUTHORIZATION_HEADER,
    fetchImpl: async (url, init) => {
      requestedVersions.push(init.headers["x-yun-api-version"])
      return jsonResponse({ success: true, data: { userDomainId: "domain-1" } })
    },
  })
  assert.equal(verification.ok, true)
  assert.equal(verification.userId, "domain-1")
  assert.deepEqual(requestedVersions, ["v1"])
})

test("校验：v1 报鉴权失败就再试 v2，任一条过就算过", async () => {
  const requestedVersions = []
  const verification = await verifyAuthorization({
    authorization: AUTHORIZATION_HEADER,
    fetchImpl: async (url, init) => {
      const version = init.headers["x-yun-api-version"]
      requestedVersions.push(version)
      if (version === "v1") return jsonResponse({ success: false, code: "01000002", message: "鉴权失败" })
      return jsonResponse({ success: true, data: { userId: "user-9" } })
    },
  })
  assert.equal(verification.ok, true)
  assert.equal(verification.userId, "user-9")
  assert.deepEqual(requestedVersions, ["v1", "v2"])
})

test("校验：两条都失败时把两个原因都带回来", async () => {
  const verification = await verifyAuthorization({
    authorization: AUTHORIZATION_HEADER,
    fetchImpl: async () => jsonResponse({ success: false, code: "05050006", message: "暂无权限" }),
  })
  assert.equal(verification.ok, false)
  assert.match(verification.reason, /getUser v1/)
  assert.match(verification.reason, /getUser v2/)
  assert.match(verification.reason, /暂无权限/)
})

test("校验：网络异常不抛出去，转成失败原因", async () => {
  const verification = await verifyAuthorization({
    authorization: AUTHORIZATION_HEADER,
    fetchImpl: async () => {
      throw new Error("ECONNRESET")
    },
  })
  assert.equal(verification.ok, false)
  assert.match(verification.reason, /ECONNRESET/)
})
