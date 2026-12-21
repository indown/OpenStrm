/**
 * 订阅什么时候找（schedule.ts）。日期按本地时间算，所以期望值也用本地时间的 Date 拼。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/services/subscribe/schedule.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { SCHEDULE, fallbackOpensAt, intervalOf, localDayStart, missingDue, nextCheckAt, phaseAt, timingOf } from "./schedule.js";

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const day = (y: number, m: number, d: number) => new Date(y, m - 1, d).getTime();
/** 2026-12-01 本地 0 点建的订阅 */
const CREATED = day(2026, 12, 1);
const sub = (over: { airFrom?: string; airTo?: string; resumedAt?: number | null } = {}) => ({
  airFrom: over.airFrom ?? "",
  airTo: over.airTo ?? over.airFrom ?? "",
  createdAt: Math.floor(CREATED / 1000),
  resumedAt: over.resumedAt ?? null,
});
const fixed = () => 0.5;

test("日期：只认存在的 YYYY-MM-DD，本地那天 0 点", () => {
  assert.equal(localDayStart("2026-12-20"), day(2026, 12, 20));
  assert.equal(localDayStart(" 2026-12-20 "), day(2026, 12, 20));
  assert.equal(localDayStart("2026-02-30"), null, "2 月 30 日不存在");
  assert.equal(localDayStart("2026-12"), null);
  assert.equal(localDayStart(""), null);
});

test("确切日期：开始时间往前提 6 小时；之前等着，当天起 3 天每小时一次，之后 6 小时、两周后每天一次、60 天停", () => {
  const s = sub({ airFrom: "2026-12-20" });
  const d20 = day(2026, 12, 20);
  const t = timingOf(s);
  assert.equal(t.startAt, d20 - 6 * HOUR);
  assert.equal(t.dueAt, d20);
  assert.equal(t.exact, true);
  assert.equal(t.window, false);

  assert.equal(phaseAt(s, d20 - 6 * HOUR - 1), "waiting");
  assert.equal(phaseAt(s, d20 - 6 * HOUR), "hot", "提前的那 6 小时就开始找");
  assert.equal(phaseAt(s, d20 + 3 * DAY - 1), "hot");
  assert.equal(phaseAt(s, d20 + 3 * DAY), "warm");
  assert.equal(phaseAt(s, d20 + 14 * DAY - 1), "warm");
  assert.equal(phaseAt(s, d20 + 14 * DAY), "cold");
  assert.equal(phaseAt(s, d20 + 60 * DAY - 1), "cold");
  assert.equal(phaseAt(s, d20 + 60 * DAY), "timeout");

  assert.equal(intervalOf("hot"), 60);
  assert.equal(intervalOf("warm"), 6 * 60);
  assert.equal(intervalOf("cold"), 24 * 60);
  assert.equal(intervalOf("waiting"), null);
  assert.equal(intervalOf("timeout"), null);
});

test("一段时间：里面 12 小时一次；过了最后一天按 6 小时、每天的往下走（没有每小时那一段）", () => {
  const s = sub({ airFrom: "2027-01-01", airTo: "2027-03-31" });
  const t = timingOf(s);
  assert.equal(t.window, true);
  assert.equal(t.exact, false);
  assert.equal(t.dueAt, day(2027, 3, 31));
  assert.equal(phaseAt(s, day(2026, 12, 31)), "waiting");
  assert.equal(phaseAt(s, day(2027, 2, 1)), "window");
  assert.equal(intervalOf("window"), 12 * 60);
  assert.equal(phaseAt(s, day(2027, 3, 31) + HOUR), "warm");
  assert.equal(phaseAt(s, day(2027, 3, 31) + 14 * DAY), "cold");
});

test("终点比起点早、只填了起点：当确切的一天", () => {
  assert.equal(timingOf({ ...sub(), airFrom: "2026-12-20", airTo: "2026-12-10" }).exact, true);
  assert.equal(timingOf({ ...sub(), airFrom: "2026-12-20", airTo: "" }).exact, true);
});

test("没填日期：从订阅起 6 小时一次，两周后每天一次，60 天停", () => {
  const s = sub();
  const t = timingOf(s);
  assert.equal(t.startAt, CREATED);
  assert.equal(t.dueAt, CREATED);
  assert.equal(phaseAt(s, CREATED), "warm");
  assert.equal(phaseAt(s, CREATED + 14 * DAY), "cold");
  assert.equal(phaseAt(s, CREATED + 60 * DAY), "timeout");
});

test("「还没找到」的提醒：从上线日（时间段最后一天）满 14 天", () => {
  const s = sub({ airFrom: "2026-12-20" });
  assert.equal(missingDue(s, day(2026, 12, 20) + 14 * DAY - 1), false);
  assert.equal(missingDue(s, day(2026, 12, 20) + 14 * DAY), true);
});

test("点过「继续」：多久没找到从那一刻重新算（每小时一次只看真正的上线日，继续以后是 6 小时一次）", () => {
  const resumedAt = day(2026, 12, 20) + 70 * DAY;
  const s = sub({ airFrom: "2026-12-20", resumedAt });
  assert.equal(timingOf(s).dueAt, resumedAt);
  assert.equal(phaseAt(s, resumedAt + HOUR), "warm");
  assert.equal(phaseAt(s, resumedAt + 60 * DAY), "timeout");
  // 上线前就停了又继续的：上线日还在后面，照上线日算
  const early = sub({ airFrom: "2026-12-20", resumedAt: day(2026, 12, 10) });
  assert.equal(timingOf(early).dueAt, day(2026, 12, 20));
});

test("订的时候早就过了上线日（TMDB 上的数字版日期是两年前）：从订阅时算，不会一订上就停，也不是每小时一次", () => {
  const s = sub({ airFrom: "2024-04-16" });
  const t = timingOf(s);
  assert.equal(t.airAt, day(2024, 4, 16));
  assert.equal(t.dueAt, CREATED);
  assert.equal(phaseAt(s, CREATED + HOUR), "warm");
  assert.equal(missingDue(s, CREATED + 14 * DAY - 1), false);
  assert.equal(missingDue(s, CREATED + 14 * DAY), true);
  assert.equal(phaseAt(s, CREATED + 59 * DAY), "cold");
  assert.equal(phaseAt(s, CREATED + 60 * DAY), "timeout");
  // 昨天才上线的：照样是头几天，每小时一次
  const fresh = sub({ airFrom: "2026-11-30" });
  assert.equal(phaseAt(fresh, CREATED + HOUR), "hot");
  assert.equal(phaseAt(fresh, day(2026, 12, 3) + HOUR), "warm");
});

test("下一次：等着的排在开始时间；之后按阶段的间隔，±10% 抖动", () => {
  const s = sub({ airFrom: "2026-12-20" });
  const d20 = day(2026, 12, 20);
  assert.equal(nextCheckAt(s, day(2026, 12, 1), 0, fixed), d20 - SCHEDULE.LEAD_MS);
  assert.equal(nextCheckAt(s, d20, 0, fixed), d20 + HOUR);
  assert.equal(nextCheckAt(s, d20 + 20 * DAY, 0, fixed), d20 + 21 * DAY);
  const low = nextCheckAt(s, d20, 0, () => 0);
  const high = nextCheckAt(s, d20, 0, () => 0.999);
  assert.ok(low >= d20 + 0.9 * HOUR && high <= d20 + 1.1 * HOUR && low < high);
});

test("没找成：先隔半小时，再翻倍，最长不超过这个阶段平时的间隔（PanSou 重启一下，不该等到半天以后）", () => {
  const s = sub({ airFrom: "2026-12-20" });
  const d20 = day(2026, 12, 20);
  const hours = (at: number) => [1, 2, 3, 4, 5, 6, 7, 30].map((streak) => (nextCheckAt(s, at, streak, fixed) - at) / HOUR);
  assert.deepEqual(hours(d20), [0.5, 1, 1, 1, 1, 1, 1, 1], "头几天每小时一次");
  assert.deepEqual(hours(d20 + 5 * DAY), [0.5, 1, 2, 4, 6, 6, 6, 6], "6 小时一次");
  assert.deepEqual(hours(d20 + 20 * DAY), [0.5, 1, 2, 4, 8, 16, 24, 24], "一天一次");
  assert.equal(nextCheckAt(s, day(2026, 12, 1), 3, fixed), d20 - SCHEDULE.LEAD_MS, "还没到时间的照旧排在开始时间");
});

test("几时起连备用网盘一起找：上线那天 0 点往后等够；订的时候早就上线了、没填日期的从订阅那一刻算；0 是不等", () => {
  const d20 = day(2026, 12, 20);
  assert.equal(fallbackOpensAt(sub({ airFrom: "2026-12-20" }), 24), d20 + DAY, "确切日期：上线那天 0 点起等 1 天");
  assert.equal(fallbackOpensAt(sub({ airFrom: "2026-12-20", airTo: "2026-12-31" }), 6), d20 + 6 * HOUR, "一段时间：从第一天算");
  assert.equal(fallbackOpensAt(sub(), 24), CREATED + DAY, "没填日期：从订阅那一刻算");
  assert.equal(fallbackOpensAt(sub({ airFrom: "2024-04-16" }), 72), CREATED + 3 * DAY, "订的时候早就上线了：首选也得单独找够");
  assert.equal(fallbackOpensAt(sub({ airFrom: "2026-12-20" }), 0), d20, "不等：上线那天起两家一起找");
  assert.equal(fallbackOpensAt(sub({ airFrom: "2026-12-20", resumedAt: d20 + 30 * DAY }), 24), d20 + DAY, "点过「继续」的不重新等");
});
