/**
 * 账号状态的记和清：按 area 各一条、一处成功只清自己那条、检测通过清全部、换凭据清空；
 * 失效记录落库（丢掉内存重读还在），「最近一次成功」只在内存。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/services/drive/account-health.itest.ts
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { KEY } from "../../db/keys.js";
import { deleteKv, readKv, writeKv } from "../../db/repositories/life.js";
import { accountHealth, accountsWithIssues, clearAccountHealth, noteAccountOk, recordAccountIssue, resetAccountHealth } from "./account-health.js";

beforeEach(() => {
  deleteKv(KEY.accountHealth);
  resetAccountHealth();
});

test("没记过、没成功过：unknown；只成功过：ok，带上时间和在哪", () => {
  assert.deepEqual(accountHealth("a"), { status: "unknown", entries: [] });
  noteAccountOk("a", "monitor", { now: 1000 });
  assert.deepEqual(accountHealth("a"), { status: "ok", entries: [], okAt: 1000, okArea: "monitor" });
});

test("只记 auth / blocked：null、gone（分享没了）不是账号问题，不记", () => {
  recordAccountIssue("a", null, "task", { message: "x" });
  recordAccountIssue("a", undefined, "task", { message: "x" });
  recordAccountIssue("a", "gone", "follow", { message: "分享已取消" });
  assert.equal(accountHealth("a").status, "unknown");
  assert.deepEqual(accountsWithIssues(), []);
});

test("同一处再撞上：第一次的时间留着，原话 / 对象换最新的；有 auth 就算登录失效，最近的排前面", () => {
  recordAccountIssue("a", "blocked", "monitor", { message: "405" }, 1000);
  assert.equal(accountHealth("a").status, "blocked");
  recordAccountIssue("a", "auth", "task", { message: "请重新登录", source: "/tv → tv" }, 2000);
  recordAccountIssue("a", "auth", "task", { message: "登录超时", source: "/movie → movie" }, 3000);
  const h = accountHealth("a");
  assert.equal(h.status, "auth");
  assert.deepEqual(
    h.entries.map((e) => [e.area, e.issue, e.message, e.source, e.since, e.at]),
    [
      ["task", "auth", "登录超时", "/movie → movie", 2000, 3000],
      ["monitor", "blocked", "405", undefined, 1000, 1000],
    ],
  );
});

test("一处成功只清自己那条（115 网页版 cookie：监控成、同步不成，不能互相抹掉）", () => {
  recordAccountIssue("a", "auth", "task", { message: "请重新登录" }, 1000);
  noteAccountOk("a", "monitor", { now: 2000 });
  const h = accountHealth("a");
  assert.equal(h.status, "auth", "监控那边成功不清同步任务的记录");
  assert.equal(h.okArea, "monitor");
  noteAccountOk("a", "task", { now: 3000 });
  assert.equal(accountHealth("a").status, "ok");
  assert.deepEqual(accountsWithIssues(), []);
});

test("带 step 记的，只有同一步又成了才清（追更列分享成了，不清转存撞上的那条）；不带 step 的成功照清", () => {
  recordAccountIssue("a", "auth", "follow", { message: "转存：请重新登录", source: "The Show", step: "receive" });
  noteAccountOk("a", "follow", { step: "list" });
  assert.equal(accountHealth("a").status, "auth", "列分享成了不说明转存能成");
  assert.equal(accountHealth("a").entries[0].step, "receive");

  recordAccountIssue("a", "auth", "follow", { message: "列分享：require login", step: "list" });
  noteAccountOk("a", "follow", { step: "list" });
  assert.equal(accountHealth("a").entries.length, 0, "列分享撞上的，列分享成了就清");

  recordAccountIssue("a", "auth", "follow", { message: "转存：请重新登录", step: "receive" });
  noteAccountOk("a", "follow");
  assert.equal(accountHealth("a").entries.length, 0, "转存成了（不带 step）不论哪一步都清");

  // step 落库读回来也在
  recordAccountIssue("a", "blocked", "follow", { message: "405", step: "list" });
  resetAccountHealth();
  assert.equal(accountHealth("a").entries[0].step, "list");
});

test("检测通过清全部；换凭据（clearAccountHealth）连最近一次成功一起清掉", () => {
  recordAccountIssue("a", "auth", "task", { message: "x" });
  recordAccountIssue("a", "blocked", "follow", { message: "y" });
  noteAccountOk("a", "check", { now: 5000 });
  assert.deepEqual(accountHealth("a"), { status: "ok", entries: [], okAt: 5000, okArea: "check" });

  recordAccountIssue("a", "auth", "library", { message: "z" });
  clearAccountHealth("a");
  assert.deepEqual(accountHealth("a"), { status: "unknown", entries: [] });
});

test("失效记录落库：丢掉内存重读还在；最近一次成功只在内存；原话截到 300 字", () => {
  recordAccountIssue("a", "auth", "task", { message: "长".repeat(1000), source: "/tv → tv" }, 1000);
  noteAccountOk("b", "monitor", { now: 2000 });
  resetAccountHealth();
  const h = accountHealth("a");
  assert.equal(h.status, "auth");
  assert.equal(h.entries[0].message.length, 300);
  assert.equal(h.entries[0].source, "/tv → tv");
  assert.equal(accountHealth("b").status, "unknown", "成功记录不落库，重启后要等下一次访问");

  // 都清掉之后 kv 里也不留空壳
  noteAccountOk("a", "check");
  assert.equal(readKv(KEY.accountHealth), null);
});

test("账号叫 __proto__ 也只是一个普通的键；库里存坏了的条目读的时候跳过", () => {
  recordAccountIssue("__proto__", "auth", "task", { message: "x" });
  resetAccountHealth();
  assert.equal(accountHealth("__proto__").status, "auth");
  assert.deepEqual(accountsWithIssues(), ["__proto__"]);

  writeKv(KEY.accountHealth, {
    good: [
      { area: "task", issue: "auth", message: "请重新登录", since: 1, at: 2 },
      { area: "nowhere", issue: "auth", message: "x", since: 1, at: 2 },
      { area: "monitor", issue: "expired", message: "x", since: 1, at: 2 },
      { area: "follow", issue: "blocked", since: 1, at: 2 },
    ],
    bad: "not-a-list",
    empty: [{ nothing: true }],
  });
  resetAccountHealth();
  assert.deepEqual(accountHealth("good").entries.map((e) => e.area), ["task"]);
  assert.deepEqual(accountsWithIssues().sort(), ["good"]);
});
