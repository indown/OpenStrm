/**
 * 凭据形状检查：只有 115 的网页版 cookie 会被拦。夹具用短 UID，避开 check-hygiene 的凭据形状。
 * 凭据齐不齐：四种账号各缺什么。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/services/drive/credentials.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { credentialProblem, credentialsChanged, missingCredentials, staleSessionPatch } from "./credentials.js";

test("credentialProblem：115 的 A1 cookie 报 WEB_COOKIE，别的端、别的网盘、没有 UID 的都放过", () => {
  assert.equal(credentialProblem("115", "UID=12_A1_123; CID=c; SEID=s")?.code, "WEB_COOKIE");
  assert.equal(credentialProblem("115", "UID=12_D1_123; CID=c; SEID=s"), null);
  assert.equal(credentialProblem("115", "CID=c; SEID=s"), null);
  assert.equal(credentialProblem("quark", "UID=12_A1_123; __puus=x"), null);
  assert.equal(credentialProblem("openlist", undefined), null);
  assert.equal(credentialProblem("115", 123), null);
});

test("missingCredentials：四种账号各缺什么；没带 accountType（只改备注之类）不查", () => {
  assert.match(missingCredentials({ accountType: "115", name: "a" }) ?? "", /cookie/);
  assert.equal(missingCredentials({ accountType: "115", name: "a", cookie: "c" }), null);
  assert.match(missingCredentials({ accountType: "quark", name: "a" }) ?? "", /cookie/);
  assert.match(missingCredentials({ accountType: "openlist", name: "a", account: "u", password: "p" }) ?? "", /url/);
  assert.equal(missingCredentials({ accountType: "openlist", name: "a", account: "u", password: "p", url: "http://ol" }), null);

  assert.match(missingCredentials({ accountType: "cd2", name: "a", apiToken: "t" }) ?? "", /地址/);
  assert.match(missingCredentials({ accountType: "cd2", name: "a", url: "  ", apiToken: "t" }) ?? "", /地址/);
  assert.match(missingCredentials({ accountType: "cd2", name: "a", url: "http://cd2:19798/x/y", apiToken: "t" }) ?? "", /不像个地址/);
  assert.match(missingCredentials({ accountType: "cd2", name: "a", url: "cd2:19798" }) ?? "", /令牌/);
  assert.match(missingCredentials({ accountType: "cd2", name: "a", url: "cd2:19798", username: "u" }) ?? "", /令牌/, "只有用户名、没有口令不算一组");
  assert.equal(missingCredentials({ accountType: "cd2", name: "a", url: "cd2:19798", apiToken: "t" }), null);
  assert.equal(missingCredentials({ accountType: "cd2", name: "a", url: "https://cd2.example.com/", username: "u", password: "p" }), null);

  assert.equal(missingCredentials({ name: "a", note: "x" }), null);
});

test("credentialsChanged：换 cookie / 密码 / 令牌 / 用户名 / 地址 / 类型才算；只写回 OpenList 的 token、改不相干的字段不算", () => {
  const c115 = { accountType: "115", name: "a", cookie: "UID=12_D1_123; CID=c; SEID=s" };
  assert.equal(credentialsChanged(c115, { ...c115 }), false);
  assert.equal(credentialsChanged(c115, { ...c115, note: "x" }), false);
  assert.equal(credentialsChanged(c115, { ...c115, cookie: "UID=12_D1_456; CID=c; SEID=s" }), true);

  const ol = { accountType: "openlist", name: "o", account: "u", password: "p", url: "http://ol" };
  assert.equal(credentialsChanged(ol, { ...ol, token: "t", expiresAt: 1 }), false, "任务登录后写回的令牌不是用户换的凭据");
  assert.equal(credentialsChanged(ol, { ...ol, password: "p2" }), true);
  assert.equal(credentialsChanged(ol, { ...ol, account: "u2" }), true);
  assert.equal(credentialsChanged(ol, { ...ol, url: "http://ol2" }), true);

  const cd2 = { accountType: "cd2", name: "c", url: "http://cd2:19798", apiToken: "t1" };
  assert.equal(credentialsChanged(cd2, { ...cd2, apiToken: "t2" }), true);
  assert.equal(credentialsChanged(cd2, { ...cd2, username: "me" }), true);
  assert.equal(credentialsChanged(cd2, { ...cd2, accountType: "openlist" }), true);
  // 缺字段和空串一样：CD2 只用令牌时库里没有 username，表单交回空串不算换了
  assert.equal(credentialsChanged(cd2, { ...cd2, username: "", password: "" }), false);
});

test("staleSessionPatch：账号里存着登录令牌（OpenList）的才作废，别的账号回 null", () => {
  assert.deepEqual(staleSessionPatch({ accountType: "openlist", token: "t", expiresAt: 1 }), { token: "", expiresAt: 0 });
  assert.equal(staleSessionPatch({ accountType: "openlist", token: "", expiresAt: 0 }), null);
  assert.equal(staleSessionPatch({ accountType: "115", cookie: "c" }), null);
});
