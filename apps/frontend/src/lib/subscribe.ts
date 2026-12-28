/**
 * 订阅在界面上的说法：上线时间、现在在哪个阶段、多久找一次、入库结果，还有弹框里 TMDB 日期的预填；
 * 追更页上「等你处理」收哪些事、「等上线」那条时间轴怎么分段。
 * 追更页和订阅弹框共用，别各写各的。阶段由后端按服务器时间算好（phase），这里只管说成人话
 */
import type {
  ShareFollowSummary,
  SubscribePrepare,
  SubscriptionCandidate,
  SubscriptionFallbackOff,
  SubscriptionFallbackPlan,
  SubscriptionPhase,
  SubscriptionSummary,
} from "@openstrm/shared";
import type { StatusTone } from "@/components/status-badge";
import { DRIVE_FULL_LABEL } from "@/lib/drive";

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
    // 入库了还留着候选：一季的几集分在几条分享里，这几条里还有没存过的集
    const more = s.pending.length > 0 ? `；还有 ${s.pending.length} 条候选里有没存过的集，等你确认` : "";
    if (r?.followMode === "created") return { label: "已转成追更", tone: "success", detail: `之后的集由追更「${r.followName ?? ""}」接着追${more}` };
    if (r?.followMode === "continued") return { label: "已续到追更", tone: "success", detail: `新的一季续到了追更「${r.followName ?? ""}」${more}` };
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
    return { label: "等你确认", tone: "warning", detail: allAsk(s) ? `找到 ${s.pending.length} 条，等你确认` : `找到 ${s.pending.length} 条拿不准的，看一眼再存` };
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

/** 还有多久：「大约 40 分钟后」「大约 3 小时后」；已经到点的是「马上」 */
export function laterText(at: number, now = Date.now()): string {
  const minutes = Math.round((at - now) / 60_000);
  if (minutes < 1) return "马上";
  if (minutes < 60) return `大约 ${minutes} 分钟后`;
  if (minutes < 24 * 60) return `大约 ${Math.round(minutes / 60)} 小时后`;
  return `大约 ${Math.round(minutes / (24 * 60))} 天后`;
}

/** 会存到哪：任务目录 / 子目录 / 片名 (年份)，剧集再下一层 Season N（和后端 landingOf 一个口径）。任务删了的是 null */
export function landingText(s: Pick<SubscriptionSummary, "mediaType" | "season" | "title" | "year" | "subPath">, originPath: string | null): string {
  return [originPath ?? "（任务已删除）", s.subPath, `${s.title}${s.year ? ` (${s.year})` : ""}`, s.mediaType === "tv" ? `Season ${s.season}` : ""].filter(Boolean).join("/");
}

const squash = (text: string): string => text.toLowerCase().replace(/\s+/g, "");

/** 按片名找：中文名、原名都认，大小写和空格不算；没填就是全部 */
export function matchesTitle(s: Pick<SubscriptionSummary, "title" | "originalTitle">, query: string): boolean {
  const q = squash(query);
  return q === "" || squash(s.title).includes(q) || squash(s.originalTitle).includes(q);
}

/* ------------------------------- 追更页：等你处理 ------------------------------- */

/**
 * 最近一次没找成（PanSou 连不上、账号掉线……），隔一阵会自己再试。
 * 看连续失败的次数，不看 status：重找的那一两分钟里 status 换成了「在找」，原因还留着——那一行中途消失、没找成又冒出来，
 * 人会以为点没了。还没到上线时间的不算：下一次本来就排在上线那天，没什么要人处理的
 */
export const isFailing = (s: SubscriptionSummary): boolean => s.enabled && s.status !== "done" && s.phase !== "waiting" && s.errorStreak > 0 && s.lastError !== "";

/** 入库了，但有一步没成：strm 没生成好、有几集没转存成。一个都没存的（落点里本来就有）那句只是说明，不算 */
export const hasLeftover = (s: SubscriptionSummary): boolean => s.status === "done" && Boolean(s.result?.code && s.result.note) && (s.result?.total ?? 0) > 0;

/**
 * 剧集入库了、还留着候选等人点：一季的几集常分在几条分享里（一集一条），入库了一条，别的里面还有没存过的集的不作废。
 * 点「转存」只补没存过的那几集，存进追更的位置
 */
export const hasLeftoverPicks = (s: Pick<SubscriptionSummary, "status" | "pending">): boolean => s.status === "done" && s.pending.length > 0;

/** 留下的候选会补哪几集：「没存过的：S01E01、S01E03」；说不准是哪几集的（文件太多、名字没记全）只说会补 */
export function missingText(missing: readonly string[]): string {
  if (missing.length === 0) return "只补没存过的集";
  return `没存过的：${missing.slice(0, 6).join("、")}${missing.length > 6 ? ` 等 ${missing.length} 集` : ""}`;
}

/** 一件等人处理的事 */
export type Attention =
  /** 订阅找到了拿不准的（或者设了一律先问）：挑一条。入库了还留着候选的（hasLeftoverPicks）也是它 */
  | { kind: "pick"; key: string; sub: SubscriptionSummary }
  /** 追更按片名找到的新链接 */
  | { kind: "link"; key: string; follow: ShareFollowSummary }
  /** 入库时有一步没成：看一眼，清掉 */
  | { kind: "leftover"; key: string; sub: SubscriptionSummary }
  /** 没找成。PanSou 断了、账号掉线时几十部会同时出错，同一个原因的合成一件 */
  | { kind: "failing"; key: string; message: string; subs: SubscriptionSummary[] };

/**
 * 「等你处理」那一段：候选在前，出错在后。
 * 先后用不会变的日子排，不用候选是什么时候找到的：拒掉一条，这一部就换了位置，接着点的那一下会落到别的片上
 */
export function attentionOf(subs: readonly SubscriptionSummary[], follows: readonly ShareFollowSummary[] = []): Attention[] {
  const picks = subs
    .filter((s) => (s.enabled && s.status !== "done" && s.pending.length > 0) || hasLeftoverPicks(s))
    .sort((a, b) => a.startAt - b.startAt || a.createdAt - b.createdAt);
  const links = follows.filter((f) => f.pending.length > 0).sort((a, b) => a.createdAt - b.createdAt);
  const leftovers = subs.filter(hasLeftover).sort((a, b) => a.result!.at - b.result!.at);
  const failing = new Map<string, SubscriptionSummary[]>();
  for (const s of subs) if (isFailing(s)) failing.set(s.lastError, [...(failing.get(s.lastError) ?? []), s]);
  return [
    ...picks.map((sub): Attention => ({ kind: "pick", key: `pick:${sub.id}`, sub })),
    ...links.map((follow): Attention => ({ kind: "link", key: `link:${follow.id}`, follow })),
    ...leftovers.map((sub): Attention => ({ kind: "leftover", key: `leftover:${sub.id}`, sub })),
    ...[...failing].map(([message, list]): Attention => ({ kind: "failing", key: `failing:${message}`, message, subs: list.sort(huntOrder) })),
  ];
}

/* ------------------------------- 追更页：等上线（时间轴上的一排海报） ------------------------------- */

/** 时间轴上放哪一类：在等的（在找、没到时间）、停了的、入库了的 */
export type ShelfView = "live" | "paused" | "done";

/** 在「等你处理」里的不在「在等」里重复放。停着的不去打扰人，它的候选在弹框里看 */
export function shelfViews(subs: readonly SubscriptionSummary[]): Record<ShelfView, SubscriptionSummary[]> {
  return {
    live: subs.filter((s) => s.status !== "done" && s.enabled && s.pending.length === 0 && !isFailing(s)),
    paused: subs.filter((s) => s.status !== "done" && !s.enabled),
    done: subs.filter((s) => s.status === "done"),
  };
}

/** 过了上线时间这么多天还没找到，值得提醒（后端也是这时候发一次「还没找到」，见 schedule.ts 的 MISSING_DAYS） */
const LATE_DAYS = 14;
const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

/** 那一天离今天几天（按日历算，不按 24 小时算） */
function daysAway(at: number, now: number): number {
  const midnight = (ms: number) => new Date(ms).setHours(0, 0, 0, 0);
  return Math.round((midnight(at) - midnight(now)) / DAY);
}

const monthDay = (at: number): string => `${new Date(at).getMonth() + 1} 月 ${new Date(at).getDate()} 日`;

function monthLabel(at: number, now: number): string {
  const d = new Date(at);
  return `${d.getFullYear() === new Date(now).getFullYear() ? "" : `${d.getFullYear()} 年 `}${d.getMonth() + 1} 月`;
}

const isWindow = (s: Pick<SubscriptionSummary, "airFrom" | "airTo">): boolean => s.airFrom !== "" && s.airTo !== "" && s.airTo !== s.airFrom;

/** 海报下面那一句，十来个字以内：什么时候来、找了几天。完整的说法在弹框里（phaseView） */
export function tileLine(s: SubscriptionSummary, now = Date.now()): { line: string; warn: boolean } {
  const say = (line: string, warn = false) => ({ line, warn });
  if (s.status === "checking") return say("正在找…");
  if (s.status === "done") {
    if (hasLeftover(s)) return say("有一步没成", true);
    if (hasLeftoverPicks(s)) return say(`${s.pending.length} 条等你确认`, true);
    if (!s.result) return say("已入库");
    if (!s.result.code) return say("本来就有");
    if (s.result.followMode) return say(s.result.followMode === "created" ? "转成追更了" : "续到追更了");
    return say(`${monthDay(s.result.at)}入库`);
  }
  const from = localDayStart(s.airFrom);
  if (!s.enabled) {
    if (s.pending.length > 0) return say(`${s.pending.length} 条等你确认`, true);
    if (from === null) return say("没填上线时间");
    // 不是今年的只写到月：一格只有十来个字宽
    return say(new Date(from).getFullYear() === new Date(now).getFullYear() ? `${monthDay(from)}上线` : `${monthLabel(from, now)}上线`);
  }
  if (s.phase === "waiting") {
    const day = from ?? s.startAt;
    const days = daysAway(day, now);
    const since = isWindow(s) ? "起" : "";
    if (days <= 0) return say(`今天${since}`);
    if (days === 1) return say(`明天${since}`);
    return say(days <= 7 ? `${WEEKDAYS[new Date(day).getDay()]}${since}，${days} 天后` : `${monthDay(day)}${since}`);
  }
  if (s.phase === "window") return say(`${monthDay(localDayStart(s.airTo) ?? s.dueAt)}前上线`);
  if (s.phase === "hot") return say(`上线第 ${Math.max(1, Math.floor((now - (from ?? s.dueAt)) / DAY) + 1)} 天`);
  const days = Math.floor((now - s.dueAt) / DAY);
  if (days >= 1) return say(`${days} 天没找到`, days >= LATE_DAYS);
  // 填的是一段时间：到了最后一天，阶段就从「在时间段里」换过来了，可它多半已经找了好些天，不能说刚开始。
  // 服务器可能在别的时区，两边的 0 点差几个小时，所以比的是差不差一天
  const last = isWindow(s) ? localDayStart(s.airTo) : null;
  return say(last !== null && Math.abs(s.dueAt - last) < DAY ? "最晚今天上线" : "刚开始找");
}

export interface ShelfTile {
  sub: SubscriptionSummary;
  line: string;
  /** 用警告色写：两周没找到、停了但还有候选、入库时有一步没成 */
  warn: boolean;
}

/** 时间轴上的一段 */
export interface ShelfGroup {
  key: string;
  label: string;
  /** 在找的那一段用品牌色：正在干活，别的都是等着 */
  active: boolean;
  tiles: ShelfTile[];
}

/** 在找的先后：刚上线的最有盼头，排最前；填了一段时间的其次；过了日子还没找到的在后，近的在前 */
const HUNT_RANK: Record<SubscriptionPhase, number> = { hot: 0, window: 1, warm: 2, cold: 2, timeout: 2, waiting: 3 };
/** 按哪一天排，要和海报下写的那句一致：「上线第 N 天」看上线日，「N 天没找到」看 dueAt（上线以后才订的从订阅时算） */
const huntDay = (s: SubscriptionSummary): number => (s.phase === "hot" ? (localDayStart(s.airFrom) ?? s.dueAt) : s.dueAt);
function huntOrder(a: SubscriptionSummary, b: SubscriptionSummary): number {
  return HUNT_RANK[a.phase] - HUNT_RANK[b.phase] || huntDay(b) - huntDay(a) || a.createdAt - b.createdAt;
}

/**
 * 时间轴分段。在等的：在找 → 7 天内 → 各个月；入库了的：最近 7 天 → 往前各个月；停了的：太久没找到自动停的、人暂停的。
 * 先后只看日子，不看是不是正在找：点了「立即找一次」，那张海报不能跑到别处去
 */
export function shelfGroups(view: ShelfView, subs: readonly SubscriptionSummary[], now = Date.now()): ShelfGroup[] {
  const groups = new Map<string, ShelfGroup>();
  const put = (label: string, sub: SubscriptionSummary, active = false) => {
    let group = groups.get(label);
    if (!group) groups.set(label, (group = { key: label, label, active, tiles: [] }));
    group.tiles.push({ sub, ...tileLine(sub, now) });
  };
  const byStart = [...subs].sort((a, b) => a.startAt - b.startAt || a.createdAt - b.createdAt);
  if (view === "done") {
    const landedAt = (s: SubscriptionSummary) => s.result?.at ?? s.updatedAt * 1000;
    for (const s of [...subs].sort((a, b) => landedAt(b) - landedAt(a))) put(now - landedAt(s) < 7 * DAY ? "最近 7 天" : monthLabel(landedAt(s), now), s);
  } else if (view === "paused") {
    for (const s of byStart.filter((x) => x.phase === "timeout")) put("太久没找到", s);
    for (const s of byStart.filter((x) => x.phase !== "timeout")) put("暂停的", s);
  } else {
    for (const s of subs.filter((x) => x.phase !== "waiting").sort(huntOrder)) put("在找", s, true);
    for (const s of byStart.filter((x) => x.phase === "waiting")) {
      const day = localDayStart(s.airFrom) ?? s.startAt;
      put(daysAway(day, now) <= 7 ? "7 天内" : monthLabel(day, now), s);
    }
  }
  return [...groups.values()];
}

/* ------------------------------- 设置页：大小上限 ------------------------------- */

/** 上限最多填多少 GB（后端同样的上限，schemas/entities.ts） */
const GB_LIMIT_MAX = 1000;

/** 空着是不限 */
export const gbLimitOk = (v: number | undefined): boolean => v === undefined || (v > 0 && v <= GB_LIMIT_MAX);

/**
 * 输入框里的字 → 上限（GB）。填了但不对的回 NaN，让表单校验拦住保存：
 * 当成 undefined 就是「不限」，一保存原来的上限就悄悄没了，自动订阅会把多大的都存进来
 */
export function gbLimit(raw: string): number | undefined {
  const text = raw.trim();
  if (text === "") return undefined;
  const n = Number(text);
  return gbLimitOk(n) ? n : Number.NaN;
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

/* ------------------------------- 首选网盘找不到时换一家 ------------------------------- */

/**
 * 候选不全是「拿不准的」：一律先问的；或者里面有备用网盘上找到的（首选那家有拿不准的在等人时，备用那家把握大的也先问）。
 * 这时说「找到 N 条，等你确认」
 */
export const allAsk = (s: Pick<SubscriptionSummary, "mode" | "pending">): boolean => s.mode === "ask" || s.pending.some((p) => p.fallback);

/** 网盘的全名：「夸克网盘」「115 网盘」 */
export const driveName = (kind: string | null | undefined): string => (kind ? (DRIVE_FULL_LABEL[kind as keyof typeof DRIVE_FULL_LABEL] ?? kind) : "");

/** 等多久说成人话：24 → 1 天，6 → 6 小时（和后端 subscribe/fallback.ts 一个口径） */
export function waitText(hours: number): string {
  return hours > 0 && hours % 24 === 0 ? `${hours / 24} 天` : `${hours} 小时`;
}

/** 「12 月 22 日 00:00」，不是今年的带上年份 */
function clockLabel(ms: number, now: number): string {
  const d = new Date(ms);
  const md = `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return d.getFullYear() === new Date(now).getFullYear() ? md : `${d.getFullYear()} 年 ${md}`;
}

/** 已有订阅的「找不到时」：「12 月 22 日 00:00 起也找夸克网盘」，到了的是「也在找夸克网盘」 */
export function fallbackWhen(plan: Pick<SubscriptionFallbackPlan, "kind" | "opensAt">, now = Date.now()): string {
  return plan.opensAt <= now ? `也在找${driveName(plan.kind)}` : `${clockLabel(plan.opensAt, now)} 起也找${driveName(plan.kind)}`;
}

/** 不换网盘的原因，给人看；设置里没配的不用说（大多数人没配），是空串 */
export function fallbackOffText(off: SubscriptionFallbackOff | null): string {
  switch (off) {
    case "off":
      return "这一条设成了不换网盘";
    case "follow":
      return "续到已有的追更，一部剧留在一家网盘，不换";
    case "gone":
      return "设置页「订阅」里配的备用任务用不了（删了、账号不能转存，或者缺 strm 配置）";
    case "same":
      return "设置页「订阅」里配的备用任务和这一条在同一家网盘，不换";
    default:
      return "";
  }
}

/**
 * 订阅弹框里换不换：fb 是设置里这一类配的备用，primaryKind 是选的任务那家。
 * none：没配，不说；off：不换，reason 说为什么；on：能换，弹框给勾选框
 */
export type FallbackChoice = { kind: "none" } | { kind: "off"; reason: string } | { kind: "on"; fb: NonNullable<SubscribePrepare["fallback"]> };

export function fallbackChoice(fb: SubscribePrepare["fallback"] | undefined, primaryKind: string | undefined, continuesFollow: boolean): FallbackChoice {
  if (!fb) return { kind: "none" };
  if (fb.problem) return { kind: "off", reason: `设置页「订阅」里配的备用任务用不了：${fb.problem}` };
  if (continuesFollow) return { kind: "off", reason: `续到已有的追更不换网盘：一部剧留在一家，找不到就一直找${driveName(primaryKind) ? driveName(primaryKind) : "这一家"}的` };
  if (primaryKind && fb.kind === primaryKind) return { kind: "off", reason: `设置里配的备用任务也在${driveName(fb.kind)}，这一条不换` };
  return { kind: "on", fb };
}

/** 等人点头的候选怎么排：首选那家的在前（优先级），同一家里证据强的在前 */
export function candidateOrder(a: Pick<SubscriptionCandidate, "fallback" | "strong">, b: Pick<SubscriptionCandidate, "fallback" | "strong">): number {
  return Number(Boolean(a.fallback)) - Number(Boolean(b.fallback)) || Number(b.strong) - Number(a.strong);
}
