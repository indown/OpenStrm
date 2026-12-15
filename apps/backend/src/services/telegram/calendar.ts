/**
 * 用按钮选日期的日历：点一天、一整月，或者先点最早再点最晚选一段。只管画和认按钮，日期用在哪由调用方定。
 * 手机上点日期比打字快，群里也能用（机器人在群里收不到普通文字）。
 */
import { localDayStart } from "../subscribe/schedule.js";
import type { InlineKeyboard } from "./bot.js";

export interface CalendarState {
  /** 正显示的月份，YYYY-MM */
  month: string;
  /** 在选一段时间：已经点了的最早一天，还没点是空串。只选一天时没有这一项 */
  from?: string;
}

const pad = (n: number): string => String(n).padStart(2, "0");
const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;
const WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"];
/** 没有日期的格子：按钮上的字不能是空的 */
const BLANK = { text: "·", callback_data: "noop" };

/** 往前 / 往后几个月 */
export function addMonths(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(y, m - 1 + n, 1);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
}

const daysIn = (month: string): number => {
  const [y, m] = month.split("-").map(Number);
  return new Date(y, m, 0).getDate();
};

/** 这个月的第一天和最后一天 */
export const monthSpan = (month: string): { airFrom: string; airTo: string } => ({ airFrom: `${month}-01`, airTo: `${month}-${pad(daysIn(month))}` });

/**
 * 画出来：星期一排、日期按周排、翻月一排、几个快捷的。
 * data 把动作拼成按钮的回调数据；chosen 是现在填着的那天（标出来）；today 是今天
 */
export function renderCalendar(cal: CalendarState, opts: { today: string; chosen?: string; data: (verb: string) => string }): InlineKeyboard {
  const [year, month] = cal.month.split("-").map(Number);
  const marked = cal.from || opts.chosen;
  const day = (n: number) => {
    const date = `${cal.month}-${pad(n)}`;
    return { text: date === marked ? `[${n}]` : date === opts.today ? `‹${n}›` : String(n), callback_data: opts.data(`d${date}`) };
  };
  // 周一打头
  const lead = (new Date(year, month - 1, 1).getDay() + 6) % 7;
  const cells = [...Array.from({ length: lead }, () => BLANK), ...Array.from({ length: daysIn(cal.month) }, (_, i) => day(i + 1))];
  while (cells.length % 7 !== 0) cells.push(BLANK);
  const weeks: InlineKeyboard = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  const ranging = cal.from !== undefined;
  return [
    WEEKDAYS.map((text) => ({ text, callback_data: "noop" })),
    ...weeks,
    [
      { text: `◀ ${Number(addMonths(cal.month, -1).slice(5))} 月`, callback_data: opts.data(`m${addMonths(cal.month, -1)}`) },
      { text: `${year} 年 ${month} 月`, callback_data: "noop" },
      { text: `${Number(addMonths(cal.month, 1).slice(5))} 月 ▶`, callback_data: opts.data(`m${addMonths(cal.month, 1)}`) },
    ],
    [
      { text: `整个 ${month} 月`, callback_data: opts.data(`w${cal.month}`) },
      { text: ranging ? "只选一天" : "选一段时间", callback_data: opts.data("r") },
    ],
    [{ text: "已经上线 / 不知道", callback_data: opts.data("n") }],
  ];
}

/** 点了日历上的一个按钮：换一种显示（cal），或者日期定了（date，起止都空是不管日期）；不是日历的按钮、日期不对是 null */
export function pressCalendar(cal: CalendarState, verb: string): { cal: CalendarState } | { date: { airFrom: string; airTo: string } } | null {
  const value = verb.slice(1);
  switch (verb[0]) {
    case "m":
      return MONTH.test(value) ? { cal: { ...cal, month: value } } : null;
    case "w":
      return MONTH.test(value) ? { date: monthSpan(value) } : null;
    case "r":
      return verb === "r" ? { cal: { month: cal.month, ...(cal.from === undefined ? { from: "" } : {}) } } : null;
    case "n":
      return verb === "n" ? { date: { airFrom: "", airTo: "" } } : null;
    case "d": {
      if (localDayStart(value) === null) return null;
      if (cal.from === undefined) return { date: { airFrom: value, airTo: value } };
      // 选一段：头一下是最早；第二下更早的话，当成重新点最早
      return !cal.from || value < cal.from ? { cal: { ...cal, from: value } } : { date: { airFrom: cal.from, airTo: value } };
    }
    default:
      return null;
  }
}
