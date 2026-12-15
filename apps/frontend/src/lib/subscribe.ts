/**
 * 订阅在界面上的说法：上线时间、现在在哪个阶段、多久找一次、入库结果，还有弹框里 TMDB 日期的预填。
 * 追更页「等上线」一组和订阅弹框共用，别各写各的。阶段由后端按服务器时间算好（phase），这里只管说成人话
 */
import type { SubscribePrepare, SubscriptionSummary } from "@openstrm/shared";
import type { StatusTone } from "@/components/status-badge";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** 片名（剧集带季） */
export const subscriptionName = (s: Pick<SubscriptionSummary, "mediaType" | "title" | "season">): string =>
  s.mediaType === "tv" ? `${s.title} 第 ${s.season} 季` : s.title;

/** YYYY-MM-DD → 本地那天 0 点；格式不对、日子不存在是 null（和后端 schedule.ts 一个口径） */
export function localDayStart(date: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(y, mo - 1, d);
  if (t.getFullYear() !== y || t.getMonth() !== mo - 1 || t.getDate() !== d) return null;
  return t.getTime();
}

/** 本地的今天 YYYY-MM-DD */
export function todayString(now = Date.now()): string {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** YYYY-MM-DD → 「12 月 20 日」，不是今年的带上年份 */
export function dayLabel(date: string, now = Date.now()): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return date;
  const md = `${Number(m[2])} 月 ${Number(m[3])} 日`;
  return Number(m[1]) === new Date(now).getFullYear() ? md : `${m[1]} 年 ${md}`;
}

/** 上线时间：「12 月 20 日上线」「1 月 1 日 ~ 3 月 31 日之间上线」「没填上线时间」 */
export function airLabel(s: Pick<SubscriptionSummary, "airFrom" | "airTo">, now = Date.now()): string {
  if (!s.airFrom) return "没填上线时间";
  if (!s.airTo || s.airTo === s.airFrom) return `${dayLabel(s.airFrom, now)}上线`;
  return `${dayLabel(s.airFrom, now)} ~ ${dayLabel(s.airTo, now)}之间上线`;
}

/** 「每小时找一次」「6 小时找一次」「每天找一次」 */
export function intervalText(minutes: number | null): string {
  if (!minutes) return "";
  if (minutes === 60) return "每小时找一次";
  if (minutes === 24 * 60) return "每天找一次";
  if (minutes % 60 === 0) return `${minutes / 60} 小时找一次`;
  return `${minutes} 分钟找一次`;
}

export interface PhaseView {
  /** 徽标上的两三个字 */
  label: string;
  tone: StatusTone;
  /** 徽标旁边的一句 */
  detail: string;
}

/** 现在是什么状况：入库了 / 停了 / 出错 / 等你确认 / 等上线（还有几天）/ 在找（多久一次） */
export function phaseView(s: SubscriptionSummary, now = Date.now()): PhaseView {
  if (s.status === "done") {
    const r = s.result;
    // 没转存就结束的：本地 strm 目录里认得出、或者落点里已经有同名的视频
    if (r && !r.code) return { label: "已经有了", tone: "neutral", detail: r.note ?? "已经有了，没有再转存" };
    if (r?.followMode === "created") return { label: "已转成追更", tone: "success", detail: `之后的集由追更「${r.followName ?? ""}」接着追` };
    if (r?.followMode === "continued") return { label: "已续到追更", tone: "success", detail: `新的一季续到了追更「${r.followName ?? ""}」` };
    return { label: "已入库", tone: "success", detail: r ? `${r.total} 个文件 → ${r.target}` : "" };
  }
  if (s.status === "checking") return { label: "在找", tone: "brand", detail: "正在搜、打开分享看" };
  if (!s.enabled) {
    return s.phase === "timeout"
      ? { label: "已停", tone: "neutral", detail: "过了上线时间太久还没找到，停下了；点「继续」再找" }
      : { label: "已暂停", tone: "neutral", detail: "点「继续」接着找" };
  }
  if (s.status === "error") return { label: "出错", tone: "danger", detail: s.lastError };
  if (s.pending.length > 0) {
    return { label: "等你确认", tone: "warning", detail: s.mode === "ask" ? `找到 ${s.pending.length} 条，等你确认` : `找到 ${s.pending.length} 条拿不准的，看一眼再存` };
  }
  const every = intervalText(s.intervalMinutes);
  const from = localDayStart(s.airFrom);
  switch (s.phase) {
    case "waiting": {
      const until = from ?? s.startAt;
      const days = Math.ceil((until - now) / DAY);
      return { label: "等上线", tone: "neutral", detail: days >= 1 ? `还有 ${days} 天，到时候开始找` : "今天开始找" };
    }
    case "window":
      return { label: "在找", tone: "brand", detail: `在上线时间段里，${every}` };
    case "hot":
      return { label: "在找", tone: "brand", detail: `${from !== null ? `上线第 ${Math.max(1, Math.floor((now - from) / DAY) + 1)} 天，` : ""}${every}` };
    case "warm":
    case "cold": {
      const days = Math.max(0, Math.floor((now - s.dueAt) / DAY));
      // 订的时候早就过了上线时间（「多久没找到」从订阅那一刻算）：说订了几天，别说成过了上线时间几天
      const airDay = localDayStart(s.airTo || s.airFrom);
      const head = airDay !== null && s.dueAt <= airDay ? `过了上线时间 ${days} 天还没找到` : `订了 ${days} 天还没找到`;
      return { label: "在找", tone: "brand", detail: days >= 1 ? `${head}，${every}` : every };
    }
    default:
      return { label: "在找", tone: "brand", detail: "太久没找到，这一轮之后会停下" };
  }
}

export type DateMode = "exact" | "window" | "none";

export interface AirSuggestion {
  mode: DateMode;
  from: string;
  to: string;
  /** 日期从哪来、或者为什么没有，写在日期下面 */
  note: string;
}

/**
 * 弹框里预填的上线时间：电影用 TMDB 上各地区最早的数字版日期（流媒体上线）；只有院线日期的不猜，写出来让人自己填。
 * 剧集用这一季的首播日。TMDB 上的日期常常是定档后才有人补，只当参考
 */
export function suggestedAir(p: Pick<SubscribePrepare, "mediaType" | "digital" | "theatrical" | "seasons">, season: number, now = Date.now()): AirSuggestion {
  const today = todayString(now);
  if (p.mediaType === "movie") {
    if (p.digital) return { mode: "exact", from: p.digital, to: p.digital, note: `TMDB 上的数字版（流媒体）日期：${p.digital}${p.digital <= today ? "，已经过了，订了就开始找" : ""}` };
    return { mode: "none", from: "", to: "", note: p.theatrical ? `TMDB 上只有院线日期（${p.theatrical}），流媒体哪天上还没有；知道的话自己填` : "TMDB 上还没有上线日期；知道的话自己填" };
  }
  const s = p.seasons.find((x) => x.season === season);
  if (s?.airDate) return { mode: "exact", from: s.airDate, to: s.airDate, note: `TMDB 上第 ${season} 季的首播日：${s.airDate}${s.airDate <= today ? "，已经开播了，订了就开始找" : ""}` };
  return { mode: "none", from: "", to: "", note: `TMDB 上第 ${season} 季还没定日子；知道的话自己填` };
}

/**
 * 本地已经有了的，到时候会怎样。照后端入库那一步真会做的说：自动存之前才看本地有没有；
 * 人点了「转存」的、续到已有追更的都不看（和智能体 subscribe_add 的预览一个口径）
 */
export function ownedNote(tv: boolean, mode: "auto" | "ask", continues: boolean): string {
  if (continues) return "续到追更时不看本地，只看追更见过没有，没见过的会存。";
  if (mode === "ask") return "找到了照样会先问你，点「转存」就会再存一份。";
  return tv ? "找到了会先问你，不会自动再存。" : "把握大的到时候不会再存。";
}

/** 弹框里的三种填法 → 提交的起止；不对的返回原因 */
export function airInput(mode: DateMode, from: string, to: string): { airFrom: string; airTo: string } | { error: string } {
  if (mode === "none") return { airFrom: "", airTo: "" };
  if (localDayStart(from) === null) return { error: "日期要写成 2026-12-20 这样" };
  if (mode === "exact") return { airFrom: from, airTo: from };
  if (localDayStart(to) === null) return { error: "结束日期要写成 2026-12-20 这样" };
  if (to < from) return { error: "结束日期不能早于开始日期" };
  return { airFrom: from, airTo: to };
}

/** 订阅存进去的上线时间 → 弹框里的填法 */
export function dateModeOf(s: Pick<SubscriptionSummary, "airFrom" | "airTo">): DateMode {
  if (!s.airFrom) return "none";
  return s.airTo && s.airTo !== s.airFrom ? "window" : "exact";
}

/** 任务默认选哪个时要看的那几项 */
export interface TaskHint {
  id: string;
  originPath: string;
  targetPath?: string;
  organize?: { libraryType?: "movie" | "tv" | "mixed" };
}

const MOVIE_DIR = /movie|film|电影/i;
const TV_DIR = /(?<![a-z])tv(?![a-z])|show|series|剧|番|动漫|动画/i;

/**
 * 订阅弹框默认选哪个任务：上次订同一类时选的 → 整理设置里库类型对得上的 → 目录名像电影 / 剧集目录的 → 第一个。
 * 第一次订剧集时直接拿第一个任务的话，常常是电影任务（真机冒烟时剧集就这么存进了电影目录）
 */
export function defaultTaskId(tasks: readonly TaskHint[], mediaType: "movie" | "tv", remembered: string): string {
  if (remembered && tasks.some((t) => t.id === remembered)) return remembered;
  const byType = tasks.find((t) => t.organize?.libraryType === mediaType);
  if (byType) return byType.id;
  const looks = mediaType === "movie" ? MOVIE_DIR : TV_DIR;
  const other = mediaType === "movie" ? TV_DIR : MOVIE_DIR;
  const byName = tasks.find((t) => {
    const text = `${t.originPath} ${t.targetPath ?? ""}`;
    return looks.test(text) && !other.test(text);
  });
  return byName?.id ?? tasks[0]?.id ?? "";
}

/** 字节 → 「18.0 GB」「800 MB」 */
export function sizeLabel(bytes: number): string {
  if (bytes >= 1024 ** 4) return `${(bytes / 1024 ** 4).toFixed(1)} TB`;
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}

/** 列表里的先后：等你确认 / 出错的在前，然后在找的、等上线的（近的在前），停了的，入库了的最后 */
export function subscriptionOrder(a: SubscriptionSummary, b: SubscriptionSummary): number {
  const rank = (s: SubscriptionSummary) =>
    s.status === "done" ? 5 : !s.enabled ? 4 : s.pending.length > 0 || s.status === "error" ? 0 : s.phase === "waiting" ? 2 : 1;
  return rank(a) - rank(b) || a.startAt - b.startAt || a.createdAt - b.createdAt;
}

/** TMDB 状态原文的说法：认不出的原样给 */
const TMDB_STATUS: Record<string, string> = {
  Rumored: "传闻中",
  Planned: "筹备中",
  "In Production": "拍摄中",
  "Post Production": "后期制作中",
  Released: "已上映",
  Canceled: "已取消",
  "Returning Series": "连载中",
  Ended: "已完结",
  Pilot: "试播",
};

export const tmdbStatusLabel = (status: string): string => TMDB_STATUS[status] ?? status;
