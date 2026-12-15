/**
 * 日历按钮：排得对不对、点了算什么。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/services/telegram/calendar.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { addMonths, monthSpan, pressCalendar, renderCalendar, type CalendarState } from "./calendar.js";

const draw = (cal: CalendarState, opts: { today?: string; chosen?: string } = {}) =>
  renderCalendar(cal, { today: opts.today ?? "2026-12-15", chosen: opts.chosen, data: (verb) => `sbn:AbCdEf12:c${verb}` });
/** 星期那一排下面、翻月那一排上面的格子 */
const weeks = (rows: ReturnType<typeof draw>) => rows.slice(1, -3).map((row) => row.map((b) => b.text));

test("一个月排成几周：周一打头，前后空着的填点，每排七个", () => {
  // 2026-12-01 是周二
  const rows = weeks(draw({ month: "2026-12" }, { today: "2020-01-01" }));
  assert.deepEqual(rows[0], ["·", "1", "2", "3", "4", "5", "6"]);
  assert.deepEqual(rows.at(-1), ["28", "29", "30", "31", "·", "·", "·"]);
  assert.ok(rows.every((r) => r.length === 7));
  // 2027-02 正好四周、2028-02 是闰年
  assert.equal(weeks(draw({ month: "2027-02" })).flat().filter((t) => t !== "·").length, 28);
  assert.equal(weeks(draw({ month: "2028-02" })).flat().filter((t) => t !== "·").length, 29);
  // 周日打头的月份：前面空六格
  assert.deepEqual(weeks(draw({ month: "2026-11" }))[0], ["·", "·", "·", "·", "·", "·", "1"]);
});

test("合 Telegram 的规矩：一排最多 8 个、一共不到 100 个、回调数据不超过 64 字节、字都不空", () => {
  for (const month of ["2026-08", "2026-12", "2027-01", "2028-02"]) {
    const buttons = draw({ month, from: "" });
    assert.ok(buttons.flat().length < 100);
    for (const row of buttons) {
      assert.ok(row.length <= 8);
      for (const b of row) assert.ok(b.text.trim() && Buffer.byteLength(b.callback_data) <= 64, JSON.stringify(b));
    }
  }
});

test("今天、现在填着的那天、选一段时点过的最早一天都标出来", () => {
  const text = (rows: ReturnType<typeof draw>) => weeks(rows).flat();
  assert.ok(text(draw({ month: "2026-12" }, { chosen: "2026-12-20" })).includes("[20]"));
  assert.ok(text(draw({ month: "2026-12" })).includes("‹15›"));
  assert.ok(text(draw({ month: "2026-12", from: "2026-12-18" }, { chosen: "2026-12-20" })).includes("[18]"), "在选一段：标刚点的");
});

test("翻月跨年", () => {
  assert.equal(addMonths("2026-12", 1), "2027-01");
  assert.equal(addMonths("2027-01", -1), "2026-12");
  const nav = draw({ month: "2026-12" }).at(-3)!;
  assert.deepEqual(nav.map((b) => b.text), ["◀ 11 月", "2026 年 12 月", "1 月 ▶"]);
  assert.deepEqual(pressCalendar({ month: "2026-12" }, "m2027-01"), { cal: { month: "2027-01" } });
  assert.deepEqual(pressCalendar({ month: "2026-12", from: "2026-12-20" }, "m2027-01"), { cal: { month: "2027-01", from: "2026-12-20" } }, "翻月不丢已经点的最早一天");
});

test("点一天、整个月、不知道", () => {
  assert.deepEqual(pressCalendar({ month: "2026-12" }, "d2026-12-20"), { date: { airFrom: "2026-12-20", airTo: "2026-12-20" } });
  assert.deepEqual(pressCalendar({ month: "2026-12" }, "w2027-02"), { date: { airFrom: "2027-02-01", airTo: "2027-02-28" } });
  assert.deepEqual(monthSpan("2028-02"), { airFrom: "2028-02-01", airTo: "2028-02-29" });
  assert.deepEqual(pressCalendar({ month: "2026-12" }, "n"), { date: { airFrom: "", airTo: "" } });
});

test("选一段：先最早再最晚；第二下更早的当重新点最早；可以改回只选一天", () => {
  const start = pressCalendar({ month: "2026-12" }, "r");
  assert.deepEqual(start, { cal: { month: "2026-12", from: "" } });
  assert.deepEqual(pressCalendar({ month: "2026-12", from: "" }, "d2026-12-20"), { cal: { month: "2026-12", from: "2026-12-20" } });
  assert.deepEqual(pressCalendar({ month: "2027-01", from: "2026-12-20" }, "d2027-01-10"), { date: { airFrom: "2026-12-20", airTo: "2027-01-10" } });
  assert.deepEqual(pressCalendar({ month: "2026-12", from: "2026-12-20" }, "d2026-12-05"), { cal: { month: "2026-12", from: "2026-12-05" } });
  assert.deepEqual(pressCalendar({ month: "2026-12", from: "2026-12-20" }, "d2026-12-20"), { date: { airFrom: "2026-12-20", airTo: "2026-12-20" } });
  assert.deepEqual(pressCalendar({ month: "2026-12", from: "2026-12-20" }, "r"), { cal: { month: "2026-12" } });
});

test("不是日历按钮的、日子不存在的不认", () => {
  for (const verb of ["", "x", "d", "d2026-02-30", "d20261220", "m2026-13", "w2026", "r1", "n1"]) assert.equal(pressCalendar({ month: "2026-12" }, verb), null, verb);
});
