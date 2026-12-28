import assert from "node:assert/strict";
import { test } from "node:test";
import type { LifeAccountStatus } from "./api";
import { accountActions, accountNotice, accountRun, inText } from "./life";

const NOW = 1_800_000_000_000;
const acct = (over: Partial<LifeAccountStatus> = {}): LifeAccountStatus => ({
  name: "kk",
  running: false,
  cursor: { time: 0, id: "0" },
  source: "snapshot",
  startedAt: null,
  lastPollAt: null,
  lastError: null,
  stats: { rounds: 0, events: 0, handled: 0, skipped: 0, failed: 0, deferred: 0 },
  backlog: 0,
  syncing: [],
  retryAt: null,
  stopped: false,
  ...over,
});

test("一个账号的状态：在跑、等着自己再试、单独停掉的、没带上的", () => {
  assert.equal(accountRun(acct({ running: true })), "running");
  assert.equal(accountRun(acct({ retryAt: NOW + 30_000 })), "retrying");
  assert.equal(accountRun(acct({ stopped: true })), "stopped");
  assert.equal(accountRun(acct()), "idle");
});

test("能点什么：监控整体没开着的一个都没有；在跑的重启 / 停止，等再试的现在试 / 别试了，停着的启动", () => {
  assert.deepEqual(accountActions(acct({ running: true }), false), []);
  assert.deepEqual(accountActions(acct({ running: true }), true), ["restart", "stop"]);
  assert.deepEqual(accountActions(acct({ retryAt: NOW + 30_000 }), true), ["start", "stop"]);
  assert.deepEqual(accountActions(acct({ stopped: true }), true), ["start"]);
  assert.deepEqual(accountActions(acct(), true), ["start"]);
});

test("账号下面那句话：错误带上什么时候自己再试；单独停掉的、后来才勾上的说怎么起；没事的不说", () => {
  assert.deepEqual(accountNotice(acct({ lastError: "网盘不可用：连不上网盘接口（ECONNREFUSED）", retryAt: NOW + 40_000 }), true, NOW), {
    tone: "danger",
    text: "最近错误：网盘不可用：连不上网盘接口（ECONNREFUSED）（40 秒后自己再试）",
  });
  assert.equal(accountNotice(acct({ lastError: "cookie 和账号 a 相同，同一个网盘只监控一次" }), true, NOW)?.text, "最近错误：cookie 和账号 a 相同，同一个网盘只监控一次");
  assert.equal(accountNotice(acct({ running: true, lastError: "某个目录列不了" }), true, NOW)?.text, "最近错误：某个目录列不了", "在跑的循环自己会退避，不说再试");
  assert.equal(accountNotice(acct({ stopped: true }), true, NOW)?.text, "单独停掉了：点「启动」再起来；重启整个监控也会带上它");
  assert.equal(accountNotice(acct(), true, NOW)?.text, "监控启动以后才勾上的：点「启动」带上它");
  assert.equal(accountNotice(acct(), false, NOW), null, "监控没开着：没什么可说的");
  assert.equal(accountNotice(acct({ running: true }), true, NOW), null);
  assert.match(accountNotice(acct({ running: true, backlog: 3, syncing: ["/tv"] }), true, NOW)?.text ?? "", /同步任务在跑（\/tv）：这里面的 3 条变化先记下了/);
});

test("多久以后", () => {
  assert.equal(inText(NOW + 500, NOW), "马上");
  assert.equal(inText(NOW + 40_000, NOW), "40 秒后");
  assert.equal(inText(NOW + 5 * 60_000, NOW), "5 分钟后");
  assert.equal(inText(NOW - 5_000, NOW), "马上", "到点了还没轮到");
});
