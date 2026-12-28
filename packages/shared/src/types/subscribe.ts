/**
 * 订阅：还没上线（或者暂时搜不到）的片先订上，到了上线时间按片名找资源，挑合格的自动入库，拿不准的先问人。
 * 订的是一部作品（电影，或剧集的某一季），不是一条链接：电影存完就结束；剧集入库后转成追更（follow.ts）接着追。
 * 方案见 .claude/plans/subscribe.md
 */
import type { AccountInfo } from "./account.js";
import type { LibraryOwned } from "./media-library.js";

export type SubscriptionMediaType = "movie" | "tv";

/** auto：证据够强就自动入库，拿不准的先问；ask：一律先问 */
export type SubscriptionMode = "auto" | "ask";

/** done：入库了（电影），或者转成了追更 / 续到了追更（剧集），或者本地已经有了，不再找 */
export type SubscriptionStatus = "idle" | "checking" | "error" | "done";

/**
 * 现在处在哪个阶段（按上线时间和现在算，不落库）：
 *   waiting 还没到上线时间，不找；window 在填的那段时间里；hot 确切上线日起头几天；
 *   warm / cold 过了上线日还没找到，越往后找得越稀；timeout 太久没找到，停了
 */
export type SubscriptionPhase = "waiting" | "window" | "hot" | "warm" | "cold" | "timeout";

/**
 * 打开看过、没用上的一个分享：
 *   unrelated 写的是别的片（片名 / tmdbid 对不上）；other-year 年份对不上（同名老片、翻拍）；other-season 不是订的那一季；
 *   cam 枪版；extras 只有预告 / 花絮 / 太小的视频；too-big 超过设置里的大小上限；excluded 有不要的词；empty 里面没有视频；
 *   gone / locked 打不开 / 要提取码；too-large 太大没法整个看；rejected 人点了「不是这个」；nothing-new 续到追更时没有它没见过的
 */
export type SubscriptionVerdict =
  | "unrelated"
  | "other-year"
  | "other-season"
  | "cam"
  | "extras"
  | "too-big"
  | "excluded"
  | "empty"
  | "gone"
  | "locked"
  | "too-large"
  | "rejected"
  | "nothing-new";

export interface SubscriptionExamined {
  code: string;
  verdict: SubscriptionVerdict;
  /** ms */
  at: number;
  /** 给人看的一句（被拒的那个文件、对不上的片名） */
  note?: string;
}

/** 找到了、等人点头的一个候选 */
export interface SubscriptionCandidate {
  code: string;
  password: string;
  url: string;
  /** 帖子标题（搜到的）：第三方写的，只当数据 */
  title: string;
  /** 分享自己的标题 */
  shareTitle: string;
  /** 频道 / 插件名 */
  source?: string;
  /** ISO；搜索结果给了才有 */
  publishedAt?: string;
  /** 会转存的文件名（视频在前，最多 20 个）和总数、总大小（字节） */
  files: string[];
  total: number;
  bytes: number;
  /** 分辨率（2160p / 1080p …），认得出才有 */
  resolution?: string;
  /** 凭什么认成这一部的，给人看的一句 */
  evidence: string;
  /** 证据够不够强：auto 订阅里强的直接入库，弱的才来问 */
  strong: boolean;
  /** ms */
  at: number;
  /** 分享什么时候到期（ms）：设了有效期的才有，过了就存不了，候选自己收起 */
  expiresAt?: number;
  /**
   * 首选那家找不到、在备用网盘上找到的：找到时算好的落点（备用任务和它下面的子目录），点了「转存」就存到这里——
   * 人看到的就是会存的地方，之后改了设置也不跟着变。首选那家的没有
   */
  fallback?: { taskId: string; subPath: string; kind: AccountInfo["accountType"] };
  /**
   * 剧集入库以后留下的候选才有：这条里追更还没存过的集（S01E01 …）。一季的几集常分在几条分享里（一集一条），
   * 入库了一条，别的不作废：点「转存」只补这几集、存进追更的位置。空数组是文件太多、名字没记全，说不准是哪几集
   */
  missing?: string[];
}

/** 入库的结果 */
export interface SubscriptionResult {
  /** ms */
  at: number;
  /** 来自哪条链接；本地已经有了、没转存的是空串 */
  code: string;
  url: string;
  title: string;
  /** 转存的文件名（视频在前，最多 20 个）和总数 */
  files: string[];
  total: number;
  /** 落到哪（完整的网盘路径） */
  target: string;
  generated: number;
  /** 剧集：建出来的（created）或者续上的（continued）追更 */
  followId?: string;
  followName?: string;
  followMode?: "created" | "continued";
  /** 没转存就结束的原因（本地已经有了），或者转存成了、后面某一步没成（strm、建追更） */
  note?: string;
  /** 首选那家找不到、存进了备用网盘的任务 */
  fallback?: { taskId: string; kind: AccountInfo["accountType"] };
  /** 剧集：另外从几条分享里补了集（一季的几集分在几条分享里）。files / total / generated 是合起来的 */
  supplements?: number;
}

/** 一次有动静的检查（看了几条、为什么都不行、入库了什么、出了什么错），给人看的一句 */
export interface SubscriptionRun {
  /** ms */
  at: number;
  text: string;
  error?: boolean;
}

export interface Subscription {
  id: string;
  mediaType: SubscriptionMediaType;
  tmdbId: number;
  /** 剧集：订的那一季（≥ 1）；电影是 0 */
  season: number;
  /** TMDB 上的中文名、原名、年份（剧集是首播年）、海报：展示和搜索用 */
  title: string;
  originalTitle: string;
  year: string;
  posterUrl: string;
  /** 认片用的写法（中文名、原名、英文名、别名，归一过） */
  titles: string[];
  /** 认片用的年份：电影的年份；剧集的首播年和这一季的首播年 */
  years: string[];
  /** 搜索关键词；空着用中文名 */
  keyword: string;
  /** 上线时间 YYYY-MM-DD：确切日期两个一样；一段时间是起止；都空是「已经上线 / 不知道」，从订阅起就找 */
  airFrom: string;
  airTo: string;
  taskId: string;
  /** 相对任务 originPath 的子目录，已 normalize；入库时下面再建「片名 (年份)」 */
  subPath: string;
  mode: SubscriptionMode;
  /** 转存后整理：null 跟任务设置，true / false 这次强制 */
  organize: boolean | null;
  /** 剧集：续到哪条已有的追更（下一季）；入库后建出来的追更也记在这里。没有是空串 */
  followId: string;
  /** 首选那家（任务所在的网盘）找不到时换到设置里配的备用网盘；false 是这一条不换。存到哪按设置现算 */
  fallback: boolean;
  enabled: boolean;
  status: SubscriptionStatus;
  lastError: string;
  errorStreak: number;
  /** ms */
  lastCheckedAt: number | null;
  /** ms；循环挑到期的看它 */
  nextCheckAt: number;
  /** 停了以后人点「继续」、或者改了上线时间的时间（ms）：「多久没找到」从这一刻重新算 */
  resumedAt: number | null;
  /** 「上线这么久还没找到」提醒过了 */
  missingNotified: boolean;
  /** 看过没用上的分享码，新的在前，最多留 500 条 */
  examined: SubscriptionExamined[];
  /** 等人点头的候选：攒满 10 条先不找新的 */
  pending: SubscriptionCandidate[];
  result: SubscriptionResult | null;
  /** 最近 20 次有动静的检查，新的在前 */
  recent: SubscriptionRun[];
  /** unix 秒 */
  createdAt: number;
  updatedAt: number;
}

/**
 * 这一条为什么不换网盘：off 这条关了；follow 剧集续到已有的追更（一部剧留在一家）；unset 设置里这一类没配；
 * gone 配的任务不在了、账号不能转存分享、缺 strm 配置；same 配的任务和首选在同一家网盘
 */
export type SubscriptionFallbackOff = "off" | "follow" | "unset" | "gone" | "same";

/** 首选那家找不到时换到哪（按现在的设置算，不落库） */
export interface SubscriptionFallbackPlan {
  kind: AccountInfo["accountType"];
  taskId: string;
  /** 存进哪（完整的网盘路径：备用任务目录 / 子目录 / 片名 (年份)，剧集再加 Season N） */
  path: string;
  /** 从这一刻起连备用一起找（ms） */
  opensAt: number;
}

/** 列表接口给的：不带认片用的写法和看过的分享码（只给条数），带上按现在算的阶段 */
export type SubscriptionSummary = Omit<Subscription, "titles" | "years" | "examined"> & {
  examinedCount: number;
  phase: SubscriptionPhase;
  /** 这个阶段多久找一次（分钟）；等上线、停了、入库了是 null */
  intervalMinutes: number | null;
  /** 从什么时候起算「多久没找到」（ms）：确切日期是那一天，一段时间是最后一天，没填是订阅时；点过「继续」的从那一刻 */
  dueAt: number;
  /** 什么时候开始找（ms）：上线日（时间段第一天）往前 6 小时；没填是订阅时 */
  startAt: number;
  /** 首选那家找不到时换到哪；不换、入库了是 null */
  fallbackPlan: SubscriptionFallbackPlan | null;
  /** 不换的原因；换、入库了是 null */
  fallbackOff: SubscriptionFallbackOff | null;
};

export interface SubscribePrepareSeason {
  season: number;
  name: string;
  /** YYYY-MM-DD，TMDB 没有是空串 */
  airDate: string;
  episodeCount: number;
}

/** 订阅弹框要的：作品、各季、TMDB 给的日期、本地已有、同一部已有的追更和订阅 */
export interface SubscribePrepare {
  mediaType: SubscriptionMediaType;
  tmdbId: number;
  title: string;
  originalTitle: string;
  year: string;
  posterUrl: string;
  overview: string;
  /** TMDB 的状态原文（Released / Post Production / Returning Series …） */
  status: string;
  /** 剧集的各季（不含特别篇） */
  seasons: SubscribePrepareSeason[];
  /** 电影：各地区里最早的院线 / 数字版日期（YYYY-MM-DD），没有是空串 */
  theatrical: string;
  digital: string;
  /** 剧集：下一集什么时候播 */
  nextEpisode: { season: number; episode: number; airDate: string } | null;
  /** 剧集：默认选哪一季（还没播或在播的那一季，都播完了是最后一季） */
  defaultSeason: number;
  /** 本地已有（认得出的才算） */
  owned: LibraryOwned[];
  /** 同一部已有的追更（整理记录里的 tmdbId 对上的）。frozen：115 这种分享不变的，能续下一季 */
  follows: Array<{ id: string; name: string; taskId: string; frozen: boolean; enabled: boolean; status: string }>;
  /** 同一部已经订了的 */
  existing: Array<{ id: string; season: number }>;
  /**
   * 设置里这一类（电影 / 剧集）配的备用：首选那家找不到时换到这里。没配是 null；配的任务不能用了带 problem（给人看的一句）。
   * 和选的任务同一家、续到已有追更的不换，弹框自己按选的任务判断
   */
  fallback: SubscribePrepareFallback | null;
}

export interface SubscribePrepareFallback {
  taskId: string;
  /** 任务账号是哪家；任务不在了是 null */
  kind: AccountInfo["accountType"] | null;
  /** 任务的网盘目录；任务不在了是空串 */
  originPath: string;
  subPath: string;
  /** 首选单独找多少小时 */
  afterHours: number;
  problem?: string;
}
