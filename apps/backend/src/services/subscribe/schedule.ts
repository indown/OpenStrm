/**
 * 订阅什么时候找（纯函数，不碰库和网络）。
 *
 * 日期按服务器本地时间的那一天算，开始时间往前提 6 小时：容器的时区和人不一致时（容器跑 UTC、人在东八区），
 * 不至于晚大半天才开始找；早几个小时没有代价，上线前搜到的帖子在 pick.ts 里本来就会被筛掉。
 *
 *   上线日（时间段第一天）之前   不找
 *   时间段里                     12 小时一次
 *   确切上线日当天起 3 天        1 小时一次（资源一般当天就出）
 *   没填日期 / 过了上线日        6 小时一次
 *   14 天以后                    每天一次，提醒一次「还没找到」
 *   60 天以后                    停下，提醒一次；人点「继续」从那一刻重新算
 *   没找成（PanSou 连不上之类）  先隔半小时，再翻倍，最长到上面各自的间隔
 *
 * 「多久没找到」最早从订阅那一刻算：订一部早就上线了的（TMDB 上的数字版日期是两年前），不能一订上就算超过 60 天。
 * 每小时一次只看真正的上线日（订的时候已经过了三天的，按 6 小时一次）
 */
import type { Subscription, SubscriptionPhase } from "@openstrm/shared";

const HOUR = 3600_000;
const DAY = 24 * HOUR;

export const SCHEDULE = {
  LEAD_MS: 6 * HOUR,
  HOT_DAYS: 3,
  MISSING_DAYS: 14,
  TIMEOUT_DAYS: 60,
  /** 各阶段的间隔（分钟） */
  HOT_MIN: 60,
  WINDOW_MIN: 12 * 60,
  WARM_MIN: 6 * 60,
  COLD_MIN: 24 * 60,
  /** 没找成先隔这么久再试（分钟），之后每次翻倍，最长到这个阶段平时的间隔 */
  RETRY_MIN: 30,
} as const;

/** YYYY-MM-DD → 本地那天 0 点（ms）；格式不对、日子不存在（2 月 30 日）是 null */
export function localDayStart(date: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(y, mo - 1, d);
  // new Date 会把 2 月 30 日滚成 3 月 2 日：滚过的不算
  if (t.getFullYear() !== y || t.getMonth() !== mo - 1 || t.getDate() !== d) return null;
  return t.getTime();
}

export interface Timing {
  /** 开始找（ms） */
  startAt: number;
  /** 上线日（确切日期那天、时间段最后一天）；没填是订阅时 */
  airAt: number;
  /**
   * 「多久没找到」从这一刻起算（ms）：上线日，但不早于订阅时（订的时候早就上线了的从订阅时算）；点过「继续」、改过上线时间的从那一刻
   */
  dueAt: number;
  /** 填的是确切的一天 */
  exact: boolean;
  /** 填的是一段时间 */
  window: boolean;
}

export function timingOf(s: Pick<Subscription, "airFrom" | "airTo" | "createdAt" | "resumedAt">): Timing {
  const created = s.createdAt * 1000;
  const from = localDayStart(s.airFrom);
  const rawTo = localDayStart(s.airTo);
  // 只填了起点、或者终点比起点还早：当确切的一天
  const to = from !== null && rawTo !== null && rawTo > from ? rawTo : from;
  const startAt = from !== null ? from - SCHEDULE.LEAD_MS : created;
  const airAt = to ?? created;
  const dueAt = Math.max(airAt, created, s.resumedAt ?? 0);
  return { startAt, airAt, dueAt, exact: from !== null && to === from, window: from !== null && to !== null && to > from };
}

/** 现在处在哪个阶段（入库了、停了的另说：调用方看 status / enabled） */
export function phaseAt(s: Pick<Subscription, "airFrom" | "airTo" | "createdAt" | "resumedAt">, now: number): SubscriptionPhase {
  const t = timingOf(s);
  if (now < t.startAt) return "waiting";
  if (t.window && now < t.airAt) return "window";
  // 确切日期：开始找（提前的那 6 小时）到上线后 3 天都算头几天。看的是真正的上线日，不是订阅时、不是点「继续」的时候
  if (t.exact && now - t.airAt < SCHEDULE.HOT_DAYS * DAY) return "hot";
  const since = now - t.dueAt;
  if (since < SCHEDULE.MISSING_DAYS * DAY) return "warm";
  if (since < SCHEDULE.TIMEOUT_DAYS * DAY) return "cold";
  return "timeout";
}

/** 这个阶段多久找一次（分钟）；不找的阶段是 null */
export function intervalOf(phase: SubscriptionPhase): number | null {
  switch (phase) {
    case "hot":
      return SCHEDULE.HOT_MIN;
    case "window":
      return SCHEDULE.WINDOW_MIN;
    case "warm":
      return SCHEDULE.WARM_MIN;
    case "cold":
      return SCHEDULE.COLD_MIN;
    default:
      return null;
  }
}

/** 首选网盘单独找多久（小时），设置里没填时 */
export const FALLBACK_AFTER_HOURS = 24;

/**
 * 从什么时候起连备用网盘一起找（ms）：上线那天 0 点（一段时间的是第一天）往后 afterHours；订的时候已经过了上线日、没填日期的，
 * 从订阅那一刻算——首选至少要单独找过这么久。改日期、点「继续」不重新等：首选一直在找，没理由再让它一遍
 */
export function fallbackOpensAt(s: Pick<Subscription, "airFrom" | "createdAt">, afterHours: number): number {
  const from = localDayStart(s.airFrom);
  return Math.max(from ?? 0, s.createdAt * 1000) + Math.max(0, afterHours) * HOUR;
}

/** 过了上线日这么久还没找到，该提醒一次了 */
export function missingDue(s: Pick<Subscription, "airFrom" | "airTo" | "createdAt" | "resumedAt">, now: number): boolean {
  return now - timingOf(s).dueAt >= SCHEDULE.MISSING_DAYS * DAY;
}

/**
 * 下一次什么时候找。还没到开始时间的就排在开始时间；否则按阶段的间隔，再加 ±10% 抖动，几条订阅不会总在同一秒挤到网盘。
 * 间隔跨进了更密的阶段（时间段里 12 小时一次，下一次已经过了开始找的点）不用管：每一轮都按那一刻重新算。
 *
 * 没找成的（streak：连着几次）比平时早一点再试：多半是 PanSou 在重启、网络断了一下，过一会儿就好。以前是在平时的间隔上翻倍，
 * 6 小时一次的赶上一次重启就要等半天
 */
export function nextCheckAt(
  s: Pick<Subscription, "airFrom" | "airTo" | "createdAt" | "resumedAt">,
  now: number,
  streak: number,
  random: () => number,
): number {
  const t = timingOf(s);
  if (now < t.startAt) return t.startAt;
  const minutes = intervalOf(phaseAt(s, now)) ?? SCHEDULE.COLD_MIN;
  const base = minutes * 60_000;
  const delay = streak > 0 ? Math.min(SCHEDULE.RETRY_MIN * 60_000 * 2 ** Math.min(streak - 1, 10), base) : base;
  const jitter = 1 + (random() - 0.5) * 0.2;
  return now + Math.round(delay * jitter);
}
