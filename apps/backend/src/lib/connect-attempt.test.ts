/**
 * 每个地址的连接等待从 Node 默认的 250 毫秒放宽到 2 秒（connect-attempt.ts）。
 * 为什么要放宽、在哪台机器上量出来的，见 .claude/plans/account-health.md 末尾那一节。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/lib/connect-attempt.test.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import { afterEach, test } from "node:test";
import { CONNECT_ATTEMPT_TIMEOUT_MS, raiseConnectAttemptTimeout } from "./connect-attempt.js";

const original = net.getDefaultAutoSelectFamilyAttemptTimeout();
afterEach(() => net.setDefaultAutoSelectFamilyAttemptTimeout(original));

test("Node 默认每个地址只等 250 毫秒：放宽到 2 秒", () => {
  net.setDefaultAutoSelectFamilyAttemptTimeout(250);
  assert.equal(CONNECT_ATTEMPT_TIMEOUT_MS, 2000);
  assert.equal(raiseConnectAttemptTimeout(), 2000, "返回生效的值");
  assert.equal(net.getDefaultAutoSelectFamilyAttemptTimeout(), 2000);
});

test("启动 Node 时自己设了更大的（--network-family-autoselection-attempt-timeout），听他的", () => {
  net.setDefaultAutoSelectFamilyAttemptTimeout(5000);
  assert.equal(raiseConnectAttemptTimeout(), 5000);
  assert.equal(net.getDefaultAutoSelectFamilyAttemptTimeout(), 5000);
});

test("两个进程入口 import 的那个文件：一载入就放宽", async () => {
  net.setDefaultAutoSelectFamilyAttemptTimeout(250);
  await import("./connect-attempt.boot.js");
  assert.equal(net.getDefaultAutoSelectFamilyAttemptTimeout(), 2000);
});

test("API 和 Emby 代理两个进程的入口都 import 了它（取直链的是代理进程，漏了它播放照样偶发失败）", () => {
  for (const entry of ["index.ts", "proxy.ts"]) {
    const source = fs.readFileSync(new URL(`../${entry}`, import.meta.url), "utf8");
    assert.match(source, /^import "\.\/lib\/connect-attempt\.boot\.js";$/m, entry);
  }
});
