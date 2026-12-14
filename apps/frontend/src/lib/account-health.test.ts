import assert from "node:assert/strict";
import { test } from "node:test";
import type { AccountHealth } from "@openstrm/shared";
import { ago, checkMessage, entryWhere, fixLabel, healthBadge, healthSummary, problemHint } from "./account-health";

const NOW = 1_800_000_000_000;
const MIN = 60_000;

const authHealth: AccountHealth = {
  status: "auth",
  entries: [
    { area: "task", issue: "auth", source: "/tv → tv", message: "请重新登录", since: NOW - 10 * MIN, at: NOW - 3 * MIN },
    { area: "monitor", issue: "auth", message: "登录超时", since: NOW - 60 * MIN, at: NOW - 30 * MIN },
  ],
};

test("ago：刚刚 / 分钟 / 小时 / 天；时钟往回拨也不出负数", () => {
  assert.equal(ago(NOW - 30_000, NOW), "刚刚");
  assert.equal(ago(NOW - 3 * MIN, NOW), "3 分钟前");
  assert.equal(ago(NOW - 5 * 60 * MIN, NOW), "5 小时前");
  assert.equal(ago(NOW - 2 * 24 * 60 * MIN, NOW), "2 天前");
  assert.equal(ago(NOW + MIN, NOW), "刚刚");
});

test("状态标签：登录失效红、被风控黄、正常绿（悬停说最近一次成功在哪）、未检测灰", () => {
  const auth = healthBadge(authHealth, NOW);
  assert.deepEqual([auth.label, auth.tone], ["登录失效", "danger"]);
  assert.equal(auth.title, "同步任务（/tv → tv） · 3 分钟前：请重新登录\n网盘监控 · 30 分钟前：登录超时");

  const blocked = healthBadge({ status: "blocked", entries: [{ area: "follow", issue: "blocked", source: "The Show", message: "405", since: NOW, at: NOW }] }, NOW);
  assert.deepEqual([blocked.label, blocked.tone], ["被风控", "warning"]);

  const ok = healthBadge({ status: "ok", entries: [], okAt: NOW - 2 * MIN, okArea: "monitor" }, NOW);
  assert.deepEqual([ok.label, ok.tone, ok.title], ["正常", "success", "最近一次访问网盘成功：2 分钟前（网盘监控）"]);

  const unknown = healthBadge({ status: "unknown", entries: [] }, NOW);
  assert.deepEqual([unknown.label, unknown.tone], ["未检测", "neutral"]);
  assert.match(unknown.title, /检测/);
});

test("标签下面那一行：最近的一处，多处加「还有 n 处」；没问题回 null", () => {
  assert.equal(healthSummary(authHealth, NOW), "同步任务（/tv → tv） · 3 分钟前，还有 1 处");
  assert.equal(healthSummary({ ...authHealth, entries: [authHealth.entries[1]] }, NOW), "网盘监控 · 30 分钟前");
  assert.equal(healthSummary({ status: "ok", entries: [] }, NOW), null);
  assert.equal(entryWhere(authHealth.entries[1], NOW), "网盘监控 · 30 分钟前");
});

test("修凭据的按钮按网盘叫：115 重新扫码，夸克 cookie，OpenList 密码，CD2 令牌", () => {
  assert.equal(fixLabel("115"), "重新扫码");
  assert.equal(fixLabel("quark"), "更新 cookie");
  assert.equal(fixLabel("openlist"), "更新密码");
  assert.equal(fixLabel("cd2"), "更新令牌");
  assert.equal(fixLabel("x"), "更新凭据");
});

test("别的页面上的提示：说在哪撞上的、原话、去账户页", () => {
  assert.equal(problemHint("main", authHealth, NOW), "账号「main」登录失效（同步任务（/tv → tv） · 3 分钟前：请重新登录）。点这里去「账户」页更新凭据");
  assert.match(problemHint("main", { status: "blocked", entries: [] }, NOW), /^账号「main」被网盘风控。停一会再试/);
});

test("检测结果的提示：成了 success、账号问题 error、网络 warning（说清不是账号的问题）", () => {
  const ok = { status: "ok", entries: [] } as AccountHealth;
  assert.deepEqual(checkMessage("main", { ok: true, health: ok }), { level: "success", text: "账号「main」能正常访问网盘" });
  assert.deepEqual(checkMessage("main", { ok: false, issue: "auth", message: "请重新登录", health: authHealth }), {
    level: "error",
    text: "账号「main」登录失效：请重新登录",
  });
  assert.equal(checkMessage("qk", { ok: false, issue: "blocked", message: "405", health: ok }).level, "error");
  const net = checkMessage("qk", { ok: false, issue: null, message: "连不上网盘接口（ECONNREFUSED）", health: ok });
  assert.equal(net.level, "warning");
  assert.match(net.text, /不像是账号的问题/);
});
