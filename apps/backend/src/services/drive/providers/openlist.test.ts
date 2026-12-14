/**
 * OpenList Provider 的错误归类：401 是登录态没了；403 只有说的是权限 / token 才算，`file [x] exists` 这种文件系统层的 403 不是账号问题。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AccountOpenlist } from "@openstrm/shared";
import { isOpenlistMissing, OpenlistError, OpenlistLoginError } from "../../openlist/client.js";
import { OpenlistProvider } from "./openlist.js";

const provider = new OpenlistProvider({ accountType: "openlist", name: "ol", account: "a", password: "p", url: "http://127.0.0.1:1" } satisfies AccountOpenlist);

test("classifyError：401 / 权限类 403 是 auth，撞名的 403 和其它错误不是账号问题", () => {
  assert.equal(provider.classifyError(new OpenlistError("OpenList /api/fs/list 失败：token is expired", 401)), "auth");
  assert.equal(provider.classifyError(new OpenlistError("OpenList /api/fs/list 失败：permission denied", 403)), "auth");
  assert.equal(provider.classifyError(new OpenlistError("OpenList /api/fs/move 失败：file [x.mkv] exists", 403)), null);
  assert.equal(provider.classifyError(new OpenlistError("OpenList /api/fs/rename 失败：object not found", 500)), null);
  assert.equal(provider.classifyError(new OpenlistError("OpenList 连不上", undefined, true)), null);
  assert.equal(provider.classifyError(new Error("x")), null);
});

test("classifyError：换 token 被拒是账号问题（改了密码 / 用户没了 / 被禁是 auth，失败太多次是 blocked），连不上和 5xx 不是", () => {
  // 新版 OpenList 的原话（2026-12-14 对着最新镜像核过）：密码错、用户不存在都是 401；连错 5 次之后 429
  assert.equal(provider.classifyError(new OpenlistLoginError("OpenList 登录失败：Invalid username or password", 401)), "auth");
  assert.equal(
    provider.classifyError(new OpenlistLoginError("OpenList 登录失败：Too many unsuccessful sign-in attempts have been made using an incorrect username or password, Try again later.", 429)),
    "blocked",
  );
  // 老版本 AList 的说法
  assert.equal(provider.classifyError(new OpenlistLoginError("OpenList 登录失败：password is incorrect", 400)), "auth");
  assert.equal(provider.classifyError(new OpenlistLoginError("OpenList 登录失败：The user is disabled", 403)), "auth");
  assert.equal(provider.classifyError(new OpenlistLoginError("OpenList 登录失败：HTTP 401", 401)), "auth");
  assert.equal(provider.classifyError(new OpenlistLoginError("OpenList 登录失败：Too many unsuccessful sign-in attempts", 429)), "blocked");
  assert.equal(provider.classifyError(new OpenlistLoginError("OpenList 登录失败：connect ECONNREFUSED", undefined, true)), null);
  assert.equal(provider.classifyError(new OpenlistLoginError("OpenList 登录失败：HTTP 502", 502)), null);
});

test("isOpenlistMissing：登录那一步的「user not found」不算路径没了", () => {
  assert.equal(isOpenlistMissing(new OpenlistLoginError("OpenList 登录失败：user not found", 400)), false);
  assert.equal(isOpenlistMissing(new OpenlistError("OpenList /api/fs/get 失败：object not found", 500)), true);
});
