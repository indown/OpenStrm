/**
 * 订阅的编排层，路由、Telegram 和智能体工具只调这里。方案 .claude/plans/subscribe.md
 *
 *   - 建：按 TMDB 取片名、别名、年份存下来（认片用），算出什么时候开始找；
 *   - 循环每分钟挑到期的顺序跑（多久一次见 schedule.ts）。一轮：按片名搜 → 凭帖子先筛（pick.ts）→ 打开、整棵列出来 →
 *     认片、挑版本（evaluate.ts）→ 证据强的自动入库（auto 订阅），弱的进待确认、发通知；
 *   - 入库：电影存进「片名 (年份)」，剧集存进「片名 (年份)/Season N」并转成追更——先建追更再转存：整理第一批时追更已经在了，
 *     记得下整理结果（learnFollowOrganized 按快照认）。选了续到已有 115 追更的（下一季），走那条追更的换链接，只存它没见过的；
 *   - 状态全在 subscriptions 表里，重启接着跑。
 *
 * 网盘的差异全在 DriveProvider 里：订阅不存网盘类型，任务的账号是哪家就只看哪家的分享。
 */
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type {
  AppSettings,
  OrganizeHint,
  ResourceHit,
  ShareFollowSummary,
  SubscribePrepare,
  Subscription,
  SubscriptionCandidate,
  SubscriptionExamined,
  SubscriptionMediaType,
  SubscriptionMode,
  SubscriptionResult,
  SubscriptionRun,
  SubscriptionSummary,
  SubscriptionVerdict,
  TaskDefinition,
} from "@openstrm/shared";
import { getTask } from "../../db/repositories/tasks.js";
import { readAppSettings } from "../../db/repositories/settings.js";
import {
  countActiveSubscriptions,
  deleteSubscription as deleteRow,
  findSubscription,
  getSubscription,
  insertSubscription,
  listDueSubscriptions,
  listSubscriptions as listRows,
  listSubscriptionsOfWork,
  updateSubscription,
} from "../../db/repositories/subscriptions.js";
import { getShareFollow, listShareFollowRefs, listShareFollows } from "../../db/repositories/share-follows.js";
import { HttpError, upstreamError } from "../../lib/http-error.js";
import { moduleLogger } from "../../lib/logger.js";
import { createPollingLoop } from "../../lib/polling.js";
import { KEY } from "../../db/keys.js";
import { readKv, writeKv } from "../../db/repositories/life.js";
import { accountIssueOf, driveErrorToHttp, SHARE_PASSWORD_PROBLEM } from "../drive/errors.js";
import { noteAccountOk, recordAccountIssue } from "../drive/account-health.js";
import { KIND_LABEL, parseShareRef, providerForTask, withPassword } from "../drive/registry.js";
import { ShareGoneError, splitPath, type DriveProvider, type ShareProvider, type ShareRef } from "../drive/types.js";
import { ensureSaveDir, saveSelectionToTask } from "../share/receive.js";
import { scheduleEmbyRefresh } from "../media-server.js";
import { normalizeSubPath } from "../strm/naming.js";
import { issueFromDrive, notify, type NotifyEvent } from "../notify.js";
import { baseName, type ListedEntry } from "../follow/diff.js";
import { FollowTooLargeError, listAll, walkEntries, type Budget, type ShareMeta } from "../follow/listing.js";
import { applyRelink, createFollow, deleteFollow, updateFollow } from "../follow/service.js";
import { isVideoName } from "../library/search-text.js";
import { localOwned, ownedOfWork, type LocalOwned } from "../library/owned.js";
import { pansouConn, searchSettled } from "../pansou/search.js";
import { TmdbClient } from "../organize/identify.js";
import { cleanValue } from "../organize/template.js";
import { getAirInfo, type TmdbAirInfo, type TmdbDetails, type TmdbSearchResult } from "../tmdb.js";
import { evaluateShare, isAttachmentName, ownerOf, specTitles, type EvalGroup, type EvalPrefs, type WorkSpec } from "./evaluate.js";
import { describeSkipped, pickCandidates, type PickCandidate } from "./pick.js";
import { intervalOf, localDayStart, missingDue, nextCheckAt, phaseAt, SCHEDULE, timingOf } from "./schedule.js";

const log = moduleLogger("subscribe");

export const SUBSCRIBE = {
  TICK_MS: 60_000,
  /** 每轮最多打开几条：打开一个分享至少一次请求，分享接口打得太密会被封 IP */
  MAX_PER_ROUND: 5,
  EXAMINED_KEEP: 500,
  /** 等人点头的最多攒几条：攒满了先不找新的（不挤、不丢，也就不会被重复找到、重复通知） */
  PENDING_KEEP: 10,
  /** 候选、结果里留几个文件名 */
  FILES_SHOWN: 20,
  RECENT_KEEP: 20,
  /** 自动找连着几次没找成才发通知：头一次半小时后就再试，6 次是大半天（刚上线、每小时一次的是四五个小时） */
  FAIL_NOTIFY_STREAK: 6,
  /** 会长的分享（夸克）上「没认出正片」这类结论多久作废、再看 */
  REEXAMINE_MS: 24 * 3600_000,
  /** 入库前问「本地已经有了吗」最多等多久（第一次要扫盘） */
  OWNED_WAIT_MS: 5_000,
  /** 认片用的写法最多存几个 */
  TITLES_MAX: 40,
  /** 找之前按 TMDB 刷新认片用的片名和年份，一个进程里一条订阅多久最多一次（电影改档、新一季定了日子要跟上） */
  META_REFRESH_MS: 12 * 3600_000,
} as const;

/* ------------------------------- 依赖注入 ------------------------------- */

/** 建订阅、订阅弹框要的 TMDB：片名和别名（走整理那边的缓存），上线时间（不缓存） */
export interface SubscribeTmdb {
  details(mediaType: SubscriptionMediaType, id: number): Promise<TmdbDetails | null>;
  airInfo(mediaType: SubscriptionMediaType, id: number): Promise<TmdbAirInfo | null>;
  search(query: string, kind: SubscriptionMediaType | "multi", year?: string): Promise<TmdbSearchResult[]>;
}

/** 网盘那几步走 DriveProvider（测试用 setDriveProviderFactory 换假网盘）；这里是别的外部依赖和时间 */
interface Deps {
  notify: (event: NotifyEvent) => Promise<unknown>;
  now: () => number;
  /** 下次时间的抖动，[0,1)；测试钉成 0.5 就没有抖动 */
  random: () => number;
  /** 打开两条候选之间、一轮里两条订阅之间的间隔 */
  gapMs: number;
  /** 按片名搜资源：回归一化过的结果；没配、对面出错都抛。一次要等上一分多钟，停服务时靠 signal 放手 */
  search: (keyword: string, signal?: AbortSignal) => Promise<ResourceHit[]>;
  /** 没配 TMDB 是 null */
  tmdb: () => SubscribeTmdb | null;
  owned: (waitMs: number) => Promise<LocalOwned | null>;
}

function realTmdb(): SubscribeTmdb | null {
  const key = readAppSettings().tmdb?.apiKey?.trim();
  if (!key) return null;
  // 片名一律按简体中文问：搜的是中文资源站（和资源搜索页的 TMDB 候选一个口径），设置里的语言可能是给刮削配的英文 / 繁体
  const client = new TmdbClient(key, "zh-CN");
  return {
    details: (kind, id) => client.details(kind, id),
    airInfo: (kind, id) => getAirInfo(key, kind, id, "zh-CN"),
    search: (query, kind, year) => client.search(query, kind, year),
  };
}

const realDeps: Deps = {
  notify,
  now: () => Date.now(),
  random: Math.random,
  gapMs: 2_000,
  search: async (keyword, signal) => (await searchSettled(keyword, { signal })).items,
  tmdb: realTmdb,
  owned: localOwned,
};

let deps: Deps = { ...realDeps };

/** 仅供测试：换掉外部依赖和时间；传 null 恢复 */
export function setSubscribeServiceDeps(partial: Partial<Deps> | null): void {
  deps = partial ? { ...realDeps, ...partial } : { ...realDeps };
}

/* ------------------------------- 小工具 ------------------------------- */

const errMsg = (err: unknown): string => (err instanceof Error && err.message ? err.message : String(err));

/** 给人看的名字：剧集带季 */
export const nameOf = (s: Pick<Subscription, "mediaType" | "title" | "season">): string => (s.mediaType === "tv" ? `${s.title} 第 ${s.season} 季` : s.title);

export function formatBytes(n: number): string {
  if (n >= 1024 ** 4) return `${(n / 1024 ** 4).toFixed(1)} TB`;
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(n / 1024 ** 2))} MB`;
}

/** 本地的今天 YYYY-MM-DD */
function todayOf(now: number): string {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

const VERDICT_LABEL: Record<SubscriptionVerdict, string> = {
  unrelated: "写的是别的片",
  "other-year": "年份对不上",
  "other-season": "不是这一季",
  cam: "枪版",
  extras: "只有预告 / 花絮",
  "too-big": "超过大小上限",
  excluded: "带不要的词",
  empty: "里面没有视频",
  gone: "打不开",
  locked: "要提取码",
  "too-large": "太大没法整个看",
  rejected: "你说不是",
  "nothing-new": "没有新的",
};

/** 会长的分享（夸克）上，这几种结论分享长了以后就不一定了：过一阵再看。其余的（片名、年份对不上、打不开）一直算数 */
const MAY_CHANGE: ReadonlySet<SubscriptionVerdict> = new Set(["empty", "extras", "other-season", "cam", "too-big", "nothing-new"]);

/** 记一条动态；和上一条说的一样（又是「都看过了」）只更新时间，别把 20 条位置全占了 */
function pushRecent(recent: SubscriptionRun[], run: SubscriptionRun): SubscriptionRun[] {
  const head = recent[0];
  if (head && head.text === run.text && Boolean(head.error) === Boolean(run.error)) return [run, ...recent.slice(1)];
  return [run, ...recent].slice(0, SUBSCRIBE.RECENT_KEEP);
}

function mergeExamined(fresh: SubscriptionExamined[], old: SubscriptionExamined[]): SubscriptionExamined[] {
  const codes = new Set(fresh.map((x) => x.code));
  return [...fresh, ...old.filter((x) => !codes.has(x.code))].slice(0, SUBSCRIBE.EXAMINED_KEEP);
}

interface Target {
  task: TaskDefinition;
  provider: DriveProvider;
  share: ShareProvider;
}

/** 订阅存到的任务：任务在、配得全、它的网盘账号能转存分享；不行就抛给人看的原因 */
export function resolveTarget(taskId: string): Target {
  const task = getTask(taskId);
  if (!task) throw new HttpError(404, `任务不存在：${taskId}`);
  if (!task.targetPath || !task.strmPrefix) throw new HttpError(400, "所选任务缺少 targetPath 或 strmPrefix 配置");
  const provider = providerForTask(task, "share");
  return { task, provider, share: provider.share! };
}

function frozenOfTask(taskId: string): boolean {
  try {
    const task = getTask(taskId);
    return task ? providerForTask(task, "share").share?.frozen === true : false;
  } catch {
    return false;
  }
}

function requireTmdb(): SubscribeTmdb {
  const tmdb = deps.tmdb();
  if (!tmdb) throw new HttpError(400, "订阅要先配 TMDB：到设置页「TMDB」填上 API 令牌", { code: "TMDB_NOT_CONFIGURED" });
  return tmdb;
}

/* ------------------------------- 给界面的 ------------------------------- */

export interface SubscribeWatcherStatus {
  running: boolean;
  lastTickAt: number | null;
  lastError: string | null;
  /** 正在找的订阅 id */
  checking: string[];
}

const checking = new Set<string>();

export function present(s: Subscription): SubscriptionSummary {
  const { titles: _titles, years: _years, examined, ...rest } = s;
  const now = deps.now();
  const t = timingOf(s);
  const phase = phaseAt(s, now);
  // 库里是 checking、却不在这个进程的在找名单里：上次找到一半进程退了，当空闲
  const status = s.status === "checking" && !checking.has(s.id) ? "idle" : s.status;
  const active = s.enabled && status !== "done";
  return { ...rest, status, examinedCount: examined.length, phase, intervalMinutes: active ? intervalOf(phase) : null, dueAt: t.dueAt, startAt: t.startAt };
}

export function listSubscriptionSummaries(): { items: SubscriptionSummary[]; watcher: SubscribeWatcherStatus; searchConfigured: boolean } {
  return { items: listRows().map(present), watcher: getSubscribeWatcherStatus(), searchConfigured: pansouConn() !== null };
}

/** 同一部剧已有的追更：整理记录里的 tmdbId 对得上的。frozen 的（115）能续下一季 */
function followsOfWork(tmdbId: number): SubscribePrepare["follows"] {
  const cache = new Map<string, boolean>();
  return listShareFollows()
    .filter((f) => f.organized.some((o) => o.mediaType === "tv" && o.tmdbId === tmdbId))
    .map((f) => {
      let frozen = cache.get(f.taskId);
      if (frozen === undefined) cache.set(f.taskId, (frozen = frozenOfTask(f.taskId)));
      return { id: f.id, name: f.name, taskId: f.taskId, frozen, enabled: f.enabled, status: f.status };
    });
}

/** 剧集默认订哪一季：下一集所在的季；否则还没播（首播日在今天之后或者还没定）的第一季；都播过了是最后一季 */
function defaultSeasonOf(seasons: SubscribePrepare["seasons"], next: SubscribePrepare["nextEpisode"], today: string): number {
  if (next && seasons.some((s) => s.season === next.season)) return next.season;
  const upcoming = seasons.find((s) => !s.airDate || s.airDate >= today);
  return upcoming?.season ?? seasons[seasons.length - 1]?.season ?? 1;
}

export interface WorkCandidate {
  mediaType: SubscriptionMediaType;
  tmdbId: number;
  title: string;
  originalTitle: string;
  year: string;
}

/** 按片名在 TMDB 上找是哪一部（只要电影和剧集）。带年份的两类各找一遍再按热门排到一起：混着搜的那个接口不认年份 */
export async function searchWorks(query: string, year?: string): Promise<WorkCandidate[]> {
  const tmdb = requireTmdb();
  let found: TmdbSearchResult[];
  try {
    found = year
      ? (await Promise.all([tmdb.search(query, "movie", year), tmdb.search(query, "tv", year)])).flat().sort((a, b) => (b.popularity ?? 0) - (a.popularity ?? 0))
      : await tmdb.search(query, "multi");
  } catch (err) {
    throw upstreamError(`TMDB 没有回应：${errMsg(err)}`, {}, err);
  }
  return found.flatMap((r) => (r.mediaType === "person" ? [] : [{ mediaType: r.mediaType, tmdbId: r.id, title: r.title, originalTitle: r.originalTitle ?? "", year: r.year }]));
}

/** 订阅弹框要的：作品、各季、TMDB 给的日期、本地已有、同一部已有的追更和订阅 */
export async function prepareSubscribe(mediaType: SubscriptionMediaType, tmdbId: number): Promise<SubscribePrepare> {
  const tmdb = requireTmdb();
  let details: TmdbDetails | null;
  let air: TmdbAirInfo | null;
  try {
    [details, air] = await Promise.all([tmdb.details(mediaType, tmdbId), tmdb.airInfo(mediaType, tmdbId)]);
  } catch (err) {
    throw upstreamError(`TMDB 没有回应：${errMsg(err)}`, {}, err);
  }
  if (!details) throw new HttpError(404, "TMDB 上找不到这一部");
  const seasons = (air?.seasons ?? []).filter((s) => s.season > 0);
  const releases = air?.releases ?? [];
  const earliest = (types: number[]) => releases.find((r) => types.includes(r.type))?.date ?? "";
  const nextEpisode = air?.nextEpisode ?? null;
  return {
    mediaType,
    tmdbId,
    title: details.title,
    originalTitle: details.originalTitle,
    year: details.year,
    posterUrl: details.posterUrl,
    overview: air?.overview ?? "",
    status: air?.status ?? "",
    seasons,
    theatrical: mediaType === "movie" ? earliest([2, 3]) || air?.releaseDate || "" : "",
    digital: mediaType === "movie" ? earliest([4]) : "",
    nextEpisode,
    defaultSeason: mediaType === "tv" ? defaultSeasonOf(seasons, nextEpisode, todayOf(deps.now())) : 0,
    owned: ownedOfWork(mediaType, tmdbId, await deps.owned(1_500)),
    follows: mediaType === "tv" ? followsOfWork(tmdbId) : [],
    existing: listSubscriptionsOfWork(mediaType, tmdbId).map((s) => ({ id: s.id, season: s.season })),
  };
}

/* ------------------------------- 增删改 ------------------------------- */

export interface CreateSubscriptionInput {
  mediaType: SubscriptionMediaType;
  tmdbId: number;
  season?: number;
  keyword?: string;
  airFrom?: string;
  airTo?: string;
  taskId: string;
  subPath?: string;
  mode?: SubscriptionMode;
  organize?: boolean | null;
  followId?: string;
}

/** 上线时间：格式、先后；只填了起点的是确切的一天（起止一样） */
export function checkDates(fromIn: string | undefined, toIn: string | undefined): { airFrom: string; airTo: string } {
  const airFrom = (fromIn ?? "").trim();
  let airTo = (toIn ?? "").trim();
  if (airFrom && localDayStart(airFrom) === null) throw new HttpError(400, `日期不对：${airFrom}`);
  if (airTo && localDayStart(airTo) === null) throw new HttpError(400, `日期不对：${airTo}`);
  if (airTo && !airFrom) throw new HttpError(400, "填了结束日期也要填开始日期");
  if (airFrom && airTo && airTo < airFrom) throw new HttpError(400, "结束日期不能早于开始日期");
  if (airFrom && !airTo) airTo = airFrom;
  return { airFrom, airTo };
}

/** 续到哪条追更：只有剧集；要在同一个任务里；分享会自己更新的（夸克）不用续，它自己会发现新的一季 */
function checkFollowChoice(followId: string | undefined, mediaType: SubscriptionMediaType, taskId: string, opts: { goneOk?: boolean } = {}): string {
  const id = (followId ?? "").trim();
  if (!id) return "";
  if (mediaType !== "tv") throw new HttpError(400, "只有剧集能续到追更");
  const f = getShareFollow(id);
  // 改订阅时，原来要续的那条追更已经被删了：当没选（入库时本来也会照新订阅的路子来），别让这条订阅从此改不了
  if (!f && opts.goneOk) return "";
  if (!f) throw new HttpError(404, "要续的追更不存在");
  if (f.taskId !== taskId) throw new HttpError(400, `追更「${f.name}」存在别的任务里：订阅存到的任务要和它一样`);
  if (!frozenOfTask(f.taskId)) throw new HttpError(400, `追更「${f.name}」的分享会自己更新，不用续：新的一季它自己会发现`);
  return f.id;
}

/**
 * 认片用的写法和年份：中文名、原名、英文名、别名（归一过、加冒号前的主片名，见 specTitles）；
 * 电影的年份（TMDB 详情的，和最新的上映日的）；剧集的首播年和这一季的首播年
 */
function workMeta(details: TmdbDetails, air: TmdbAirInfo | null, mediaType: SubscriptionMediaType, season: number): { titles: string[]; years: string[] } {
  const extra = mediaType === "tv" ? (air?.seasons.find((x) => x.season === season)?.airDate ?? "") : (air?.releaseDate ?? "");
  const years = [...new Set([details.year, extra.slice(0, 4)].filter((y) => /^\d{4}$/.test(y)))];
  const titles = specTitles([details.title, details.originalTitle, details.enTitle, ...details.aliases]).slice(0, SUBSCRIBE.TITLES_MAX);
  return { titles, years };
}

/** 上次刷新认片信息的时间（进程内）：重启了就再刷一次，不费什么 */
const metaAt = new Map<string, number>();

/**
 * 找之前按 TMDB 刷新认片用的片名和年份（12 小时最多一次）：订的时候还没定日子的新一季、改了档的电影，年份会变；
 * 问不到（没配 TMDB、连不上）就照旧用存着的
 */
async function refreshWork(s: Subscription): Promise<Subscription> {
  const now = deps.now();
  if (now - (metaAt.get(s.id) ?? 0) < SUBSCRIBE.META_REFRESH_MS) return s;
  const tmdb = deps.tmdb();
  if (!tmdb) return s;
  metaAt.set(s.id, now);
  try {
    const [details, air] = await Promise.all([tmdb.details(s.mediaType, s.tmdbId), tmdb.airInfo(s.mediaType, s.tmdbId).catch(() => null)]);
    if (!details) return s;
    const { titles, years } = workMeta(details, air, s.mediaType, s.season);
    if (JSON.stringify(titles) === JSON.stringify(s.titles) && JSON.stringify(years) === JSON.stringify(s.years)) return s;
    log.info(`订阅「${nameOf(s)}」按 TMDB 更新了认片用的片名 / 年份：${years.join("、")}`);
    return updateSubscription(s.id, { titles, years }) ?? s;
  } catch (err) {
    log.debug({ err, id: s.id }, "刷新订阅的 TMDB 信息没成，照旧用存着的");
    return s;
  }
}

/** 入库落在任务目录下的哪：「片名 (年份)」，剧集再下一层 Season N；填了子目录的在它下面 */
export function landingOf(s: Pick<Subscription, "mediaType" | "tmdbId" | "season" | "title" | "year" | "subPath">): string {
  const work = cleanValue(s.year ? `${s.title} (${s.year})` : s.title) || `tmdb-${s.tmdbId}`;
  return normalizeSubPath([s.subPath, work, s.mediaType === "tv" ? `Season ${s.season}` : ""].filter(Boolean).join("/"));
}

/** 第一次什么时候找：还没到开始时间的排在开始时间；已经到了的马上找 */
function firstCheckAt(s: Pick<Subscription, "airFrom" | "airTo" | "createdAt" | "resumedAt">, now: number): number {
  return phaseAt(s, now) === "waiting" ? timingOf(s).startAt : now;
}

export async function createSubscription(input: CreateSubscriptionInput): Promise<SubscriptionSummary> {
  const mediaType = input.mediaType;
  const season = mediaType === "tv" ? Math.trunc(input.season ?? 0) : 0;
  if (mediaType === "tv" && season < 1) throw new HttpError(400, "剧集要选订哪一季");
  const dates = checkDates(input.airFrom, input.airTo);
  const target = resolveTarget(input.taskId);
  const existing = findSubscription(mediaType, input.tmdbId, season);
  if (existing) throw new HttpError(409, mediaType === "tv" ? "这一季已经订了" : "这部已经订了", { data: present(existing) });
  const followId = checkFollowChoice(input.followId, mediaType, target.task.id);

  const tmdb = requireTmdb();
  let details: TmdbDetails | null;
  let air: TmdbAirInfo | null;
  try {
    // 上映 / 首播日也拿来算认片用的年份（老剧出新季，文件名写的常是新季的年份）；拿不到不影响建
    [details, air] = await Promise.all([tmdb.details(mediaType, input.tmdbId), tmdb.airInfo(mediaType, input.tmdbId).catch(() => null)]);
  } catch (err) {
    throw upstreamError(`TMDB 没有回应：${errMsg(err)}`, {}, err);
  }
  if (!details) throw new HttpError(404, "TMDB 上找不到这一部");
  const { titles, years } = workMeta(details, air, mediaType, season);

  const now = deps.now();
  const sec = Math.floor(now / 1000);
  const draft: Subscription = {
    id: randomUUID(),
    mediaType,
    tmdbId: input.tmdbId,
    season,
    title: details.title || details.originalTitle,
    originalTitle: details.originalTitle,
    year: details.year,
    posterUrl: details.posterUrl,
    titles,
    years,
    keyword: (input.keyword ?? "").trim(),
    ...dates,
    taskId: target.task.id,
    subPath: normalizeSubPath(input.subPath),
    mode: input.mode === "ask" ? "ask" : "auto",
    organize: input.organize ?? null,
    followId,
    enabled: true,
    status: "idle",
    lastError: "",
    errorStreak: 0,
    lastCheckedAt: null,
    nextCheckAt: 0,
    resumedAt: null,
    missingNotified: false,
    examined: [],
    pending: [],
    result: null,
    recent: [],
    createdAt: sec,
    updatedAt: sec,
  };
  draft.nextCheckAt = firstCheckAt(draft, now);
  try {
    insertSubscription(draft);
    metaAt.set(draft.id, now);
  } catch (err) {
    // 同一部同时点了两次：前面查重和这里插入之间隔着问 TMDB 的那一下，后到的撞上唯一索引，照查重的说法回 409
    if ((err as { code?: string }).code === "SQLITE_CONSTRAINT_UNIQUE") {
      const dup = findSubscription(mediaType, input.tmdbId, season);
      throw new HttpError(409, mediaType === "tv" ? "这一季已经订了" : "这部已经订了", dup ? { data: present(dup) } : {});
    }
    throw err;
  }
  log.info(`新建订阅「${nameOf(draft)}」（tmdb ${mediaType}/${input.tmdbId}）：${dates.airFrom ? `${dates.airFrom}${dates.airTo !== dates.airFrom ? ` ~ ${dates.airTo}` : ""} 上线` : "从现在起找"}`);
  startSubscribeWatcher();
  return present(draft);
}

export interface UpdateSubscriptionInput {
  keyword?: string;
  airFrom?: string;
  airTo?: string;
  taskId?: string;
  subPath?: string;
  mode?: SubscriptionMode;
  organize?: boolean | null;
  followId?: string;
  enabled?: boolean;
}

export function updateSubscriptionSettings(id: string, input: UpdateSubscriptionInput): SubscriptionSummary {
  const s = getSubscription(id);
  if (!s) throw new HttpError(404, "订阅不存在");
  if (s.status === "done") throw new HttpError(400, "这条订阅已经入库了：要重新找就删掉再订");
  const patch: Partial<Subscription> = {};
  if (input.keyword !== undefined) patch.keyword = input.keyword.trim();
  let datesChanged = false;
  if (input.airFrom !== undefined || input.airTo !== undefined) {
    // 改日期时两个一起给；只给了起点是确切的一天
    const d = checkDates(input.airFrom ?? s.airFrom, input.airFrom !== undefined ? input.airTo : (input.airTo ?? s.airTo));
    datesChanged = d.airFrom !== s.airFrom || d.airTo !== s.airTo;
    Object.assign(patch, d);
  }
  if (input.taskId !== undefined && input.taskId !== s.taskId) {
    resolveTarget(input.taskId);
    patch.taskId = input.taskId;
  }
  if (input.subPath !== undefined) patch.subPath = normalizeSubPath(input.subPath);
  if (input.mode !== undefined) patch.mode = input.mode;
  if (input.organize !== undefined) patch.organize = input.organize;
  const taskId = patch.taskId ?? s.taskId;
  if (input.followId !== undefined) patch.followId = checkFollowChoice(input.followId, s.mediaType, taskId, { goneOk: true });
  else if (patch.taskId && s.followId) {
    // 换了任务：原来要续的追更不在新任务里，就不续了
    const f = getShareFollow(s.followId);
    if (!f || f.taskId !== taskId) patch.followId = "";
  }
  const now = deps.now();
  const resume = input.enabled === true && !s.enabled;
  if (input.enabled !== undefined) patch.enabled = input.enabled;
  if (resume) Object.assign(patch, { resumedAt: now, status: "idle", lastError: "", errorStreak: 0, missingNotified: false });
  // 改了上线时间：「多久没找到」从这一刻重新算。订了两个多月才说「已经上线」的，不能找一次没找到就停了。
  // 上回没找成的也不算了：下一次什么时候找是按新日子排的，退避和那句错都是旧的
  if (datesChanged) Object.assign(patch, { resumedAt: now, missingNotified: false });
  if (datesChanged && s.errorStreak > 0) Object.assign(patch, { errorStreak: 0, lastError: "", ...(s.status === "error" ? { status: "idle" } : {}) });
  if (resume || datesChanged) patch.nextCheckAt = firstCheckAt({ ...s, ...patch }, now);
  const updated = updateSubscription(id, patch) ?? s;
  if (updated.enabled) startSubscribeWatcher();
  return present(updated);
}

export function removeSubscription(id: string): void {
  if (!deleteRow(id)) throw new HttpError(404, "订阅不存在");
}

/* ------------------------------- 找 ------------------------------- */

/** 打开了、整棵列出来了的一条候选 */
interface Opened {
  cand: PickCandidate;
  ref: ShareRef;
  meta: ShareMeta;
  group: EvalGroup;
}

function prefsOf(settings: AppSettings): EvalPrefs {
  const s = settings.subscribe ?? {};
  const bytes = (gb: number | undefined) => (typeof gb === "number" && gb > 0 ? Math.round(gb * 1024 ** 3) : undefined);
  const maxMovieBytes = bytes(s.maxMovieGb);
  const maxEpisodeBytes = bytes(s.maxEpisodeGb);
  return {
    prefer: s.prefer === "1080p" ? "1080p" : "2160p",
    hdr: s.hdr === "prefer" || s.hdr === "avoid" ? s.hdr : "any",
    ...(maxMovieBytes ? { maxMovieBytes } : {}),
    ...(maxEpisodeBytes ? { maxEpisodeBytes } : {}),
    excludeWords: (s.excludeWords ?? []).map((w) => w.trim()).filter(Boolean),
  };
}

const specOf = (s: Subscription): WorkSpec => ({
  mediaType: s.mediaType,
  tmdbId: s.tmdbId,
  season: s.season,
  titles: new Set(s.titles),
  names: [s.title, s.originalTitle],
  years: s.years,
});

/** 不再打开的分享码：看过的（会长的分享上会变的结论过一阵作废）、等人点头的、被追更用过的、入库用过的 */
function seenCodes(s: Subscription, frozen: boolean, now: number): Set<string> {
  const codes = new Set<string>();
  for (const x of s.examined) {
    if (frozen || !MAY_CHANGE.has(x.verdict) || now - x.at < SUBSCRIBE.REEXAMINE_MS) codes.add(x.code);
  }
  for (const p of s.pending) codes.add(p.code);
  for (const f of listShareFollowRefs()) for (const c of f.codes) codes.add(c);
  if (s.result?.code) codes.add(s.result.code);
  return codes;
}

/** 打开一条分享、从根整棵列出来（上限沿用追更的：4 层 / 3000 项 / 30 次请求） */
async function openAndList(share: ShareProvider, ref: ShareRef): Promise<{ meta: ShareMeta; entries: ListedEntry[] }> {
  const session = await share.open(ref);
  const budget: Budget = { requests: 0 };
  const meta: ShareMeta = {};
  const root = await listAll(share, session, "0", budget, meta);
  const entries: ListedEntry[] = [];
  await walkEntries(share, session, root, "", 0, budget, entries, meta);
  return { meta, entries };
}

function candidateOf(o: Opened, now: number): SubscriptionCandidate {
  const { cand, ref, meta, group } = o;
  return {
    code: ref.code,
    password: ref.password,
    url: ref.url,
    title: cand.title,
    shareTitle: meta.title ?? "",
    ...(cand.source ? { source: cand.source } : {}),
    ...(cand.publishedAt ? { publishedAt: cand.publishedAt } : {}),
    files: group.files.slice(0, SUBSCRIBE.FILES_SHOWN).map((e) => baseName(e.path)),
    total: group.files.length,
    bytes: group.bytes,
    ...(group.resolution ? { resolution: group.resolution } : {}),
    evidence: group.evidence,
    strong: group.strong,
    at: now,
    ...(meta.expiresAt ? { expiresAt: meta.expiresAt } : {}),
  };
}

interface Examined {
  accepted: Opened[];
  found: SubscriptionCandidate[];
  verdicts: SubscriptionExamined[];
  /** 打开看了几条（不含一时没连上的） */
  opened: number;
  total: number;
  skippedText: string;
  /** 账号的问题（cookie 失效、被风控）：这一轮到此为止 */
  failure?: string;
}

/**
 * 从搜索结果里挑几条没看过的，逐条：打开、整棵列出来 → 认片、挑版本 → 强证据的（auto 订阅）留着挑一条入库，
 * 弱的（或者 ask 订阅）进待确认。一时没连上的不记，下一轮再来。
 * 待确认放满了的不记成看过：腾出地方以后还会再找到它
 */
async function examine(s: Subscription, target: Target, hits: ResourceHit[], prefs: EvalPrefs, signal?: AbortSignal): Promise<Examined> {
  const { share, provider } = target;
  const now0 = deps.now();
  const pick = pickCandidates({
    hits,
    kind: provider.kind,
    seen: seenCodes(s, share.frozen === true, now0),
    years: s.years,
    season: s.season,
    airFrom: s.airFrom,
    excludeWords: prefs.excludeWords,
    titles: new Set(s.titles),
    limit: SUBSCRIBE.MAX_PER_ROUND,
  });
  const room = SUBSCRIBE.PENDING_KEEP - s.pending.length;
  const out: Examined = { accepted: [], found: [], verdicts: [], opened: 0, total: pick.total, skippedText: describeSkipped(pick.skipped) };
  const spec = specOf(s);
  for (let i = 0; i < pick.candidates.length; i++) {
    const cand = pick.candidates[i];
    // 先问的：放不下了就不用再打开
    if (s.mode === "ask" && out.found.length >= room) break;
    signal?.throwIfAborted();
    if (i > 0 && deps.gapMs > 0) await sleep(deps.gapMs, undefined, { signal });
    const now = deps.now();
    const verdict = (v: SubscriptionVerdict, note?: string) => out.verdicts.push({ code: cand.code, verdict: v, at: now, ...(note ? { note } : {}) });
    const parsed = share.parseLink(cand.url) ?? parseShareRef(cand.url);
    if (!parsed || parsed.kind !== provider.kind) {
      verdict("unrelated", "认不出链接");
      continue;
    }
    const ref = withPassword(parsed, cand.password);
    let listed: { meta: ShareMeta; entries: ListedEntry[] };
    try {
      listed = await openAndList(share, ref);
      noteAccountOk(provider.account.name, "subscribe", { step: "list" });
      // 过了有效期的分享还列得出来，但已经存不了了
      if (listed.meta.forbidden) throw new ShareGoneError(listed.meta.forbidden);
    } catch (err) {
      if (err instanceof FollowTooLargeError) {
        out.opened += 1;
        verdict("too-large", err.message);
        continue;
      }
      const issue = accountIssueOf(provider, err);
      if (issue === "auth" || issue === "blocked") {
        void deps
          .notify({ type: "account-alert", account: provider.account.name, reason: errMsg(err), source: `订阅 ${nameOf(s)}`, issue: issueFromDrive(issue) })
          .catch(() => {});
        recordAccountIssue(provider.account.name, issue, "subscribe", { message: errMsg(err), source: nameOf(s), step: "list" });
        out.failure = errMsg(err);
        break;
      }
      if (issue === "gone" || err instanceof ShareGoneError) {
        out.opened += 1;
        verdict(SHARE_PASSWORD_PROBLEM.test(errMsg(err)) ? "locked" : "gone", errMsg(err));
      } else log.debug({ err, code: cand.code }, `订阅「${nameOf(s)}」打开候选时没连上，这一轮先不看它`);
      continue;
    }
    out.opened += 1;
    const ev = evaluateShare({ spec, prefs, entries: listed.entries, shareTitle: listed.meta.title ?? "", postTitle: cand.title });
    if (!ev.ok) {
      verdict(ev.verdict, ev.note);
      continue;
    }
    const opened: Opened = { cand, ref, meta: listed.meta, group: ev.group };
    if (ev.group.strong && s.mode === "auto") out.accepted.push(opened);
    else if (out.found.length < room) out.found.push(candidateOf(opened, now));
  }
  return out;
}

/** 一轮的说法：「搜到 41 条 115 网盘的分享，打开看了 5 条：2 条枪版、3 条写的是别的片；没打开的：12 条上线前发的」 */
function roundText(kind: string, ex: Examined): string {
  const label = KIND_LABEL[kind as keyof typeof KIND_LABEL] ?? kind;
  // 「115 网盘」前面要空一格，「夸克网盘」不用（中文和数字、英文之间空一格）
  const where = /^[A-Za-z0-9]/.test(label) ? ` ${label}` : label;
  if (ex.total === 0) return `没搜到${where}的分享`;
  const parts = [`搜到 ${ex.total} 条${where}的分享`];
  if (ex.opened > 0) {
    const counts = new Map<SubscriptionVerdict, number>();
    for (const v of ex.verdicts) counts.set(v.verdict, (counts.get(v.verdict) ?? 0) + 1);
    const why = [...counts.entries()].map(([v, n]) => `${n} 条${VERDICT_LABEL[v]}`).join("、");
    parts.push(`，打开看了 ${ex.opened} 条${why ? `：${why}` : ""}`);
  }
  if (ex.found.length > 0) parts.push(`，${ex.found.length} 条等你确认`);
  if (ex.skippedText) parts.push(`；没打开的：${ex.skippedText}`);
  return parts.join("");
}

/** 把过了有效期的待确认收起、记成打不开（再点也存不了） */
function dropExpiredPending(s: Subscription, now: number): Subscription {
  const expired = s.pending.filter((p) => p.expiresAt !== undefined && p.expiresAt < now);
  if (expired.length === 0) return s;
  const codes = new Set(expired.map((p) => p.code));
  return (
    updateSubscription(s.id, {
      pending: s.pending.filter((p) => !codes.has(p.code)),
      examined: mergeExamined(
        expired.map((p) => ({ code: p.code, verdict: "gone" as const, at: now, note: "过了有效期" })),
        s.examined,
      ),
    }) ?? s
  );
}

interface SettleOpts {
  error?: string;
  /** 不算出错、但要人知道的事（没配资源搜索、待确认攒满了）：写在 lastError 里，状态还是正常 */
  note?: string;
  text?: string;
  verdicts?: SubscriptionExamined[];
  found?: SubscriptionCandidate[];
  /** 这一轮白找了（找的时候人换了任务）：不按间隔等，马上再来 */
  again?: boolean;
  /** 人点的。没找成不往连续次数上加，不然等不及多点几下，自动重试反而被推到几小时以后；人正看着，也不用发通知 */
  byHand?: boolean;
}

/** 一轮没入库的收尾：记结论、待确认、状态、下一次；到点的「还没找到」提醒、停下，连续失败的通知 */
function settle(s0: Subscription, o: SettleOpts): SubscriptionRun | null {
  const now = deps.now();
  // 这一轮的这段时间里订阅可能被界面动过（拒了一条候选、改了日期）：按库里现在的算
  const s = getSubscription(s0.id);
  if (!s) return null;
  const phase = phaseAt(s, now);
  const failed = Boolean(o.error);
  // 还没到上线时间、人点了「立即找一次」没找成的：下一次本来就排在上线那天，不记成这条订阅出错。
  // 记了的话，两个月后才上线的会一直挂在出错的里面，说的还是「隔一阵会再试」。没找成这件事在最近几次里有
  const erring = failed && phase !== "waiting";
  const streak = erring ? Math.max(1, s0.errorStreak + (o.byHand ? 0 : 1)) : 0;
  // 先来的一条都不挤：新的只填空位（人多半正看着、Telegram 里的按钮也还挂着）
  const found = (o.found ?? []).filter((c) => !s.pending.some((p) => p.code === c.code)).slice(0, Math.max(0, SUBSCRIBE.PENDING_KEEP - s.pending.length));
  const pending = [...found, ...s.pending];
  // 有候选等着人点头的不停：找到了、只是人还没定，不是「没找到」。停了的话它就不在「等你处理」里了
  const timeout = !failed && s.enabled && pending.length === 0 && phase === "timeout";
  const missing = !failed && !timeout && s.enabled && !s.missingNotified && pending.length === 0 && missingDue(s, now);
  const text = o.error ?? o.text ?? o.note;
  const run: SubscriptionRun | null = text ? { at: now, text, ...(failed ? { error: true } : {}) } : null;
  updateSubscription(s.id, {
    status: erring ? "error" : "idle",
    lastError: erring ? o.error! : (o.note ?? ""),
    errorStreak: streak,
    lastCheckedAt: now,
    nextCheckAt: o.again ? now : nextCheckAt(s, now, streak, deps.random),
    examined: mergeExamined(o.verdicts ?? [], s.examined),
    pending,
    ...(timeout ? { enabled: false } : {}),
    ...(missing ? { missingNotified: true } : {}),
    ...(run ? { recent: pushRecent(s.recent, run) } : {}),
  });
  const name = nameOf(s);
  for (const c of found) {
    log.info(`订阅「${name}」找到一条等人确认的：${c.code}（${c.total} 个文件，${c.evidence}）`);
    void deps
      .notify({
        type: "subscribe-candidate",
        id: s.id,
        name,
        code: c.code,
        title: c.title || c.shareTitle,
        total: c.total,
        files: c.files.slice(0, 8),
        evidence: c.evidence,
        size: formatBytes(c.bytes),
        ...(c.source ? { source: c.source } : {}),
      })
      .catch(() => {});
  }
  if (missing) void deps.notify({ type: "subscribe-missing", id: s.id, name, days: SCHEDULE.MISSING_DAYS }).catch(() => {});
  if (timeout) {
    log.info(`订阅「${name}」${SCHEDULE.TIMEOUT_DAYS} 天没找到，停下`);
    void deps.notify({ type: "subscribe-timeout", id: s.id, name, days: SCHEDULE.TIMEOUT_DAYS }).catch(() => {});
  }
  if (erring && !o.byHand && streak >= SUBSCRIBE.FAIL_NOTIFY_STREAK) {
    const others = listRows().filter((x) => x.id !== s.id && x.enabled && x.status !== "done" && x.errorStreak > 0 && x.lastError === o.error).length;
    void deps.notify({ type: "subscribe-failed", id: s.id, name, detail: o.error!, others }).catch(() => {});
  }
  return run;
}

/** 入库了：电影到此结束；剧集记下建出来的 / 续上的追更 */
function finishDone(s: Subscription, result: SubscriptionResult, verdicts: SubscriptionExamined[] = []): SubscriptionRun {
  const now = deps.now();
  const latest = getSubscription(s.id) ?? s;
  const follow = result.followMode === "created" ? `，转成追更「${result.followName}」` : result.followMode === "continued" ? `，续到追更「${result.followName}」` : "";
  const text = result.code ? `入库了：${result.total} 个文件 → ${result.target}，生成 ${result.generated} 个 strm${follow}` : (result.note ?? "本地已经有了，没有再转存");
  const run: SubscriptionRun = { at: now, text };
  updateSubscription(s.id, {
    status: "done",
    result,
    pending: [],
    lastError: "",
    errorStreak: 0,
    lastCheckedAt: now,
    examined: mergeExamined(verdicts, latest.examined),
    ...(result.followId ? { followId: result.followId } : {}),
    recent: pushRecent(latest.recent, run),
  });
  setInflight(s.id, null);
  const name = nameOf(s);
  log.info(`订阅「${name}」${text}`);
  void deps
    .notify({
      type: "subscribe-done",
      id: s.id,
      name,
      files: result.files.slice(0, 8),
      total: result.total,
      target: result.target,
      generated: result.generated,
      link: result.title || result.code,
      ...(result.followName ? { follow: result.followName } : {}),
      ...(result.followMode ? { followMode: result.followMode } : {}),
      ...(result.note ? { note: result.note } : {}),
    })
    .catch(() => {});
  return run;
}

/**
 * 剧集的追更在转存之前就建好了，分享里的文件全算「见过」：转存到一半进程没了（容器重启、被杀），追更留着，
 * 这些集就再也没人存——订阅跳过被追更用着的分享，追更又以为它们早就有了。建好就记一笔，办完再划掉，启动时按它收回
 */
function setInflight(id: string, followId: string | null): void {
  const all = readKv<Record<string, string>>(KEY.subscribeInflight) ?? {};
  if (followId === null && !(id in all)) return;
  const { [id]: _old, ...rest } = all;
  writeKv(KEY.subscribeInflight, followId === null ? rest : { ...rest, [id]: followId });
}

/**
 * 启动时：转存到一半进程就没了的，收回先建好的追更、马上重新找。已经存进网盘的那部分不会再存一份：
 * 重新入库时会看落点里有没有同名的。要赶在追更的循环起来之前调。回收回了哪几条订阅
 */
export function recoverInterruptedSubscriptions(): string[] {
  const all = readKv<Record<string, string>>(KEY.subscribeInflight) ?? {};
  const ids = Object.keys(all).filter((id) => {
    const s = getSubscription(id);
    // 已经记成入库了、只差划掉这一笔：追更是好的，别收
    if (s?.status === "done") return false;
    if (getShareFollow(all[id])) deleteFollow(all[id]);
    if (!s) return false;
    updateSubscription(id, { status: "idle", nextCheckAt: deps.now() });
    log.warn({ id }, `订阅「${nameOf(s)}」上次转存到一半进程就没了，收回先建好的追更，重新找`);
    return true;
  });
  if (Object.keys(all).length > 0) writeKv(KEY.subscribeInflight, {});
  return ids;
}

type IngestOutcome =
  | { kind: "done"; result: SubscriptionResult }
  /** 不自动存，拿去问人（剧集本地已经有这一季、可能只是一部分）：note 接在证据后面 */
  | { kind: "ask"; note: string }
  /** 这一条不用了（续到追更时没有它没见过的、片名对不上）：记成看过，换下一条 */
  | { kind: "skip"; verdict: SubscriptionVerdict; note: string }
  | { kind: "error"; error: string };

/** 文件名，视频在前 */
function namesOf(files: ListedEntry[]): string[] {
  const names = files.map((e) => baseName(e.path));
  return [...names.filter(isVideoName), ...names.filter((n) => !isVideoName(n))].slice(0, SUBSCRIBE.FILES_SHOWN);
}

/** 网盘上这个目录里已经有的文件名；目录不在、列不出来都当没有（不挡转存） */
async function namesAt(provider: DriveProvider, path: string): Promise<Set<string>> {
  try {
    const node = await provider.resolvePath(splitPath(path).join("/"));
    if (!node?.isDir) return new Set();
    return new Set((await provider.listDir(node.id)).filter((e) => !e.isDir).map((e) => e.name));
  } catch {
    return new Set();
  }
}

/**
 * 入库一条：本地已经有了的不存；选了续到已有 115 追更的走它的换链接；其余存进「片名 (年份)」（剧集再下一层 Season N），
 * 剧集先建追更再转存。转存带整理提示（订的这一部的 tmdbId），整理时直接按它认
 */
async function ingest(s: Subscription, target: Target, o: Opened, settings: AppSettings, opts: { confirmed?: boolean } = {}): Promise<IngestOutcome> {
  const { task, provider, share } = target;
  const tv = s.mediaType === "tv";
  const now = deps.now();
  const { group, ref, meta, cand } = o;
  const linkTitle = cand.title || meta.title || ref.code;

  // 本地已经有了：电影就是有了，不存；剧集只知道有这一季、不知道有几集（可能是人手动存了前几集、订阅是为了要后面的），
  // 不自动存也不就此结束，拿去问人。人点了「转存」（confirmed）就照存
  if (!opts.confirmed && !(tv && s.followId)) {
    const owned = ownedOfWork(s.mediaType, s.tmdbId, await deps.owned(SUBSCRIBE.OWNED_WAIT_MS));
    const have = tv ? owned.filter((x) => x.seasons.includes(s.season)) : owned;
    if (have.length > 0) {
      const where = have.map((x) => `${x.taskLabel} · ${x.path}`).join("、");
      if (tv) return { kind: "ask", note: `本地已经有第 ${s.season} 季（${where}），存的话按这条链接再存一份、转成追更` };
      return { kind: "done", result: { at: now, code: "", url: "", title: "", files: [], total: 0, target: "", generated: 0, note: `本地已经有了（${where}），没有再转存` } };
    }
  }

  if (tv && s.followId) {
    const f = getShareFollow(s.followId);
    if (f) {
      // 订阅上明说了整不整理：续上的这条追更也照这个来（这次续进来的和以后的新集都走追更）。没说的不动它
      if (s.organize !== null && f.organize !== s.organize) updateFollow(f.id, { organize: s.organize });
      try {
        const r = await applyRelink(f.id, ref.url, { via: "search", hintTitle: cand.title });
        const run = r.preview.run;
        if (!run || run.added.length === 0) {
          if (run?.error) return { kind: "error", error: run.error };
          return { kind: "skip", verdict: "nothing-new", note: `追更「${f.name}」看了这条链接：没有它没见过的` };
        }
        return {
          kind: "done",
          result: {
            at: now,
            code: ref.code,
            url: ref.url,
            title: linkTitle,
            files: run.added.slice(0, SUBSCRIBE.FILES_SHOWN).map(baseName),
            total: run.added.length,
            target: r.preview.targets.join("、"),
            generated: run.generated,
            followId: f.id,
            followName: f.name,
            followMode: "continued",
            ...(run.error ? { note: `有没转存成的：${run.error}` } : {}),
          },
        };
      } catch (err) {
        const code = err instanceof HttpError ? (err.extra as { code?: unknown }).code : undefined;
        if (code === "LINK_UNRELATED") return { kind: "skip", verdict: "unrelated", note: errMsg(err) };
        if (code === "LINK_USED") return { kind: "skip", verdict: "nothing-new", note: errMsg(err) };
        return { kind: "error", error: `续到追更「${f.name}」没成：${errMsg(err)}` };
      }
    }
    // 追更被删了：照新订阅的路子来，存完建一条新的
  }

  const landing = landingOf(s);
  const base = `${task.originPath}/${landing}`;

  // 落点里已经有同名的了（删了订阅又订一次、早先手动存过；没整理过的本地目录认不出是哪一部）：已有的不再存，
  // 网盘会照样再复制一份。视频已有的，它的字幕这些也不带
  const there = await namesAt(provider, base);
  const groupVideos = group.files.map((e) => baseName(e.path)).filter(isVideoName);
  const files = group.files.filter((e) => {
    const name = baseName(e.path);
    if (there.has(name)) return false;
    // 字幕这些跟着它那个视频：视频已经在了，它也不带（归属按名字整个对上，不按开头：`1.mp4` 不认领 `10.chs.ass`）
    const owner = isAttachmentName(name) ? ownerOf(name, groupVideos) : null;
    return !(owner && there.has(owner));
  });
  const nothingNew = !files.some((e) => isVideoName(baseName(e.path)));
  if (nothingNew && !tv) {
    return {
      kind: "done",
      result: { at: now, code: "", url: "", title: "", files: [], total: 0, target: base, generated: 0, note: `网盘上「${base}」里已经有这些视频了，没有再转存` },
    };
  }

  // 剧集先建追更再转存：整理第一批时追更已经在了，记得下整理结果。快照里有这组所在目录的全部条目（这次没带的广告文件以后也不会补）
  let follow: ShareFollowSummary | null = null;
  if (tv) {
    try {
      follow = await createFollow({
        // 分享码直接给：链接认不认得出是哪家的（解析规则）不该决定建不建得起来
        shareUrl: ref.url,
        shareCode: ref.code,
        receiveCode: ref.password,
        watchCid: group.dirId,
        watchPath: group.dir,
        scope: [""],
        taskId: task.id,
        subPath: landing,
        name: nameOf(s),
        keyword: s.keyword || s.title,
        ...(share.frozen ? { find: s.mode === "ask" ? ("ask" as const) : ("auto" as const) } : {}),
        // 订阅上的「转存后整理」也管之后追更来的新集
        organize: s.organize,
      });
    } catch (err) {
      return { kind: "error", error: `建追更没成：${errMsg(err)}` };
    }
    setInflight(s.id, follow.id);
    if (nothingNew) {
      return {
        kind: "done",
        result: {
          at: now,
          code: ref.code,
          url: ref.url,
          title: linkTitle,
          files: [],
          total: 0,
          target: base,
          generated: 0,
          followId: follow.id,
          followName: follow.name,
          followMode: "created",
          note: `网盘上「${base}」里已经有这些集了，没有再转存；之后的集由追更接着追`,
        },
      };
    }
  }
  /** 没转存成：先建好的追更收回，这条分享下一轮还能再试 */
  const dropFollow = () => {
    if (follow) deleteFollow(follow.id);
    setInflight(s.id, null);
  };
  let createdDir: string;
  try {
    createdDir = await ensureSaveDir(provider, task.originPath, landing);
  } catch (err) {
    dropFollow();
    return { kind: "error", error: `建保存目录没成：${errMsg(err)}` };
  }
  const hints: OrganizeHint[] = files
    .filter((e) => isVideoName(baseName(e.path)))
    .map((e) => ({
      path: `${landing}/${baseName(e.path)}`,
      mediaType: s.mediaType,
      tmdbId: s.tmdbId,
      season: null,
      episodeOffset: 0,
      seasonFallback: tv ? s.season : null,
      titles: [],
      label: s.title,
      origin: "subscribe",
    }));
  let generated = 0;
  let note = "";
  try {
    const r = await saveSelectionToTask({
      task,
      provider,
      ref,
      items: files.map((e) => ({ id: e.id, name: baseName(e.path), isDir: false, ...(e.token ? { token: e.token } : {}), parentId: group.dirId })),
      subPath: landing,
      mode: "sync",
      settings,
      ...(s.organize !== null ? { organize: s.organize } : {}),
      copyTrigger: "subscribe",
      organizeTrigger: "subscribe",
      ...(createdDir ? { createdDir } : {}),
      organizeHints: hints,
    });
    if ("generatedCount" in r) generated = r.generatedCount;
  } catch (err) {
    const received = err instanceof HttpError && err.extra.received === true;
    const cause = err instanceof HttpError && err.cause !== undefined ? err.cause : err;
    if (!received) {
      dropFollow();
      recordAccountIssue(task.account, accountIssueOf(provider, cause), "subscribe", { message: errMsg(err), source: nameOf(s), step: "receive" });
      return { kind: "error", error: `转存没成：${errMsg(err)}` };
    }
    // 转存成了、strm 没生成好：东西已经在网盘上了，别再存一遍；同步一次任务会补上 strm
    note = `转存成了，strm 没生成好：${errMsg(err)}（同步一次任务会补上）`;
  }
  noteAccountOk(task.account, "subscribe");
  if (generated > 0) scheduleEmbyRefresh();
  return {
    kind: "done",
    result: {
      at: now,
      code: ref.code,
      url: ref.url,
      title: linkTitle,
      files: namesOf(files),
      total: files.length,
      target: base,
      generated,
      ...(follow ? { followId: follow.id, followName: follow.name, followMode: "created" as const } : {}),
      ...(note ? { note } : {}),
    },
  };
}

async function runCheck(s0: Subscription, byHand: boolean, signal?: AbortSignal): Promise<SubscriptionRun | null> {
  const end = (s: Subscription, o: SettleOpts) => settle(s, { ...o, byHand });
  let target: Target;
  try {
    target = resolveTarget(s0.taskId);
  } catch (err) {
    return end(s0, { error: errMsg(err) });
  }
  if (!pansouConn()) return end(s0, { note: "还没配资源搜索：到设置页「资源搜索」填上 PanSou 的地址，订阅才会去找" });
  const s = dropExpiredPending(await refreshWork(s0), deps.now());
  if (s.pending.length >= SUBSCRIBE.PENDING_KEEP) {
    return end(s, { note: `等你确认的已有 ${SUBSCRIBE.PENDING_KEEP} 条，先不找新的：处理掉几条再接着找` });
  }
  const settings = readAppSettings();
  const prefs = prefsOf(settings);
  const keyword = (s.keyword || s.title).trim();
  let hits: ResourceHit[];
  try {
    hits = await deps.search(keyword, signal);
    // 中文名搜不到这家网盘的分享、原名又是拉丁字母的（外国片的资源常用原名发）：再拿原名搜一次
    const alt = s.originalTitle.trim();
    if (!s.keyword && !hits.some((h) => h.kind === target.provider.kind) && alt && alt !== keyword && /[A-Za-z]/.test(alt)) {
      hits = [...hits, ...(await deps.search(alt, signal))];
    }
  } catch (err) {
    signal?.throwIfAborted();
    return end(s, { error: `资源搜索出错：${errMsg(err)}` });
  }
  const ex = await examine(s, target, hits, prefs, signal);
  const text = roundText(target.provider.kind, ex);
  if (ex.failure) return end(s, { error: ex.failure, verdicts: ex.verdicts, found: ex.found });

  // 强证据的里挑分最高的入库；同分的挑新发的
  ex.accepted.sort((a, b) => b.group.score - a.group.score || (b.cand.publishedAt ?? "").localeCompare(a.cand.publishedAt ?? ""));
  const verdicts = [...ex.verdicts];
  const found = [...ex.found];
  for (const o of ex.accepted) {
    signal?.throwIfAborted();
    // 搜加上一个个打开看要一两分钟，人可能改了主意。删了、暂停了就不存（不记成看过，继续以后还会找到）；
    // 换了任务的别存进老地方；改成先问的拿去问
    const cur = getSubscription(s.id);
    if (!cur || (s0.enabled && !cur.enabled)) return end(s, { verdicts });
    if (cur.taskId !== s.taskId) return end(s, { text: "找的时候换了任务，这一轮没存，马上按新的重新找", verdicts, found, again: true });
    if (cur.mode === "ask") {
      found.push(candidateOf(o, deps.now()));
      continue;
    }
    const out = await ingest(cur, target, o, settings);
    if (out.kind === "done") return finishDone(s, out.result, verdicts);
    if (out.kind === "skip") {
      verdicts.push({ code: o.ref.code, verdict: out.verdict, at: deps.now(), note: out.note });
      continue;
    }
    if (out.kind === "ask") {
      const c = candidateOf(o, deps.now());
      found.push({ ...c, evidence: `${c.evidence}；${out.note}` });
      continue;
    }
    // 转存没成：这一条不记成看过，下一轮还能再试；整轮按出错退避
    return end(s, { error: out.error, verdicts, found });
  }
  return end(s, { text: found.length > ex.found.length ? roundText(target.provider.kind, { ...ex, found }) : text, verdicts, found });
}

export interface SubscribeCheckResult {
  subscription: SubscriptionSummary;
  /** 这次的动静；什么都没说的是 null */
  run: SubscriptionRun | null;
}

/**
 * 找一次。界面的「立即找一次」和循环都走这里；同一条不会并发。
 * auto 是到点了自己找的，不给就当人点的（没找成怎么算不一样，见 SettleOpts.byHand）；signal 是停服务：放手、不算出错，重启后照样到期
 */
export async function checkSubscription(id: string, { auto = false, signal }: { auto?: boolean; signal?: AbortSignal } = {}): Promise<SubscribeCheckResult> {
  const s = getSubscription(id);
  if (!s) throw new HttpError(404, "订阅不存在");
  if (s.status === "done") throw new HttpError(400, "这条订阅已经入库了");
  if (checking.has(id)) throw new HttpError(409, "正在找，稍后再试");
  checking.add(id);
  updateSubscription(id, { status: "checking" });
  try {
    let run: SubscriptionRun | null;
    try {
      run = await runCheck(s, !auto, signal);
    } catch (err) {
      if (signal?.aborted) {
        if (getSubscription(id)?.status === "checking") updateSubscription(id, { status: s.status === "checking" ? "idle" : s.status });
        throw err;
      }
      // 意料之外的错（库、某一步的 bug）：照出错收尾——退避、记下原因——不然状态卡在「在找」、下次时间还是过去的，
      // 循环每分钟又从头打一遍分享接口
      log.warn({ err, id }, `订阅「${nameOf(s)}」这一轮意外出错`);
      try {
        settle(s, { error: `这一轮出错了：${errMsg(err)}`, byHand: !auto });
      } catch (inner) {
        log.warn({ err: inner, id }, "订阅出错后记状态也没成");
      }
      throw err;
    }
    const latest = getSubscription(id);
    if (!latest) throw new HttpError(404, "订阅在找的时候被删了");
    return { subscription: present(latest), run };
  } finally {
    checking.delete(id);
  }
}

/** 把一条候选从待确认里拿掉、记成看过 */
function dropCandidate(s: Subscription, code: string, verdict: SubscriptionVerdict, note?: string): Subscription {
  const latest = getSubscription(s.id) ?? s;
  return (
    updateSubscription(s.id, {
      pending: latest.pending.filter((p) => p.code !== code),
      examined: mergeExamined([{ code, verdict, at: deps.now(), ...(note ? { note } : {}) }], latest.examined),
    }) ?? latest
  );
}

/**
 * 等人点头的候选：拒绝就记成看过、不再提；接受就重新打开、重新认一遍（拿新的 id / token；强弱不再看，人看过了），
 * 照它入库。不合格了（过期、没了、东西换了）收起并说原因
 */
export async function resolveCandidate(
  id: string,
  code: string,
  action: "accept" | "reject",
): Promise<{ subscription: SubscriptionSummary; run?: SubscriptionRun }> {
  const s = getSubscription(id);
  if (!s) throw new HttpError(404, "订阅不存在");
  const c = s.pending.find((p) => p.code === code);
  if (!c) throw new HttpError(404, "这条候选已经处理过了");
  if (action === "reject") return { subscription: present(dropCandidate(s, code, "rejected")) };
  if (s.status === "done") throw new HttpError(400, "这条订阅已经入库了");
  if (checking.has(id)) throw new HttpError(409, "正在找，稍后再试");
  checking.add(id);
  try {
    const target = resolveTarget(s.taskId);
    const parsed = target.share.parseLink(c.url) ?? parseShareRef(c.url);
    if (!parsed || parsed.kind !== target.provider.kind) {
      dropCandidate(s, code, "unrelated", "认不出链接");
      throw new HttpError(400, "认不出这条链接，已经收起");
    }
    const ref = withPassword(parsed, c.password);
    let listed: { meta: ShareMeta; entries: ListedEntry[] };
    try {
      listed = await openAndList(target.share, ref);
      if (listed.meta.forbidden) throw new ShareGoneError(listed.meta.forbidden);
    } catch (err) {
      if (err instanceof ShareGoneError || accountIssueOf(target.provider, err) === "gone") {
        dropCandidate(s, code, "gone", errMsg(err));
        throw new HttpError(400, `分享不可用：${errMsg(err)}`, { code: "SHARE_GONE" }, { cause: err });
      }
      throw driveErrorToHttp(err, "打开分享失败");
    }
    const ev = evaluateShare({ spec: specOf(s), prefs: prefsOf(readAppSettings()), entries: listed.entries, shareTitle: listed.meta.title ?? "", postTitle: c.title });
    if (!ev.ok) {
      dropCandidate(s, code, ev.verdict, ev.note);
      throw new HttpError(400, `这条分享现在不合格了：${ev.note || VERDICT_LABEL[ev.verdict]}，已经收起`);
    }
    const cand: PickCandidate = { code, password: c.password, url: c.url, title: c.title, ...(c.publishedAt ? { publishedAt: c.publishedAt } : {}), ...(c.source ? { source: c.source } : {}) };
    const out = await ingest(s, target, { cand, ref, meta: listed.meta, group: ev.group }, readAppSettings(), { confirmed: true });
    if (out.kind === "done") {
      const run = finishDone(s, out.result);
      return { subscription: present(getSubscription(id) ?? s), run };
    }
    if (out.kind === "skip") {
      dropCandidate(s, code, out.verdict, out.note);
      throw new HttpError(400, `${out.note}，已经收起`);
    }
    if (out.kind === "ask") throw new HttpError(400, out.note);
    throw upstreamError(out.error);
  } finally {
    checking.delete(id);
  }
}

/* ------------------------------- 循环 ------------------------------- */

let lastTickAt: number | null = null;

/**
 * 跑一轮：到期的订阅顺序找。导出为函数是为了测试能直接触发，不用等一分钟。
 * 单条失败不影响其余；正在被手动找的跳过。停服务时（signal）手上这条放手，后面的不再找
 */
export async function tickSubscriptions(signal?: AbortSignal): Promise<void> {
  const due = listDueSubscriptions(deps.now()).map((s) => s.id);
  for (let i = 0; i < due.length; i++) {
    if (signal?.aborted) return;
    // 轮到它的时候再看一眼：前面几条可能找了好几分钟，这期间被暂停、删掉、改了日子的不找了
    const s = getSubscription(due[i]);
    if (!s || !s.enabled || s.status === "done" || s.nextCheckAt > deps.now() || checking.has(s.id)) continue;
    try {
      await checkSubscription(s.id, { auto: true, signal });
    } catch (err) {
      if (signal?.aborted) return;
      log.warn({ err, id: s.id }, "订阅检查抛错");
    }
    if (i < due.length - 1 && deps.gapMs > 0) await sleep(deps.gapMs, undefined, { signal }).catch(() => {});
  }
  lastTickAt = deps.now();
}

const loop = createPollingLoop({
  name: "订阅循环",
  log,
  intervalMs: SUBSCRIBE.TICK_MS,
  tick: tickSubscriptions,
  // 都入库了、都停了就收工；再订一条、继续一条时 startSubscribeWatcher 会重新起
  shouldContinue: () => countActiveSubscriptions() > 0,
  doneMessage: "没有在找的订阅，循环停止",
});

export function getSubscribeWatcherStatus(): SubscribeWatcherStatus {
  return { running: loop.running, lastTickAt, lastError: loop.lastError, checking: [...checking] };
}

/** 有在找的订阅就起循环；已在跑或一条都没有都不动 */
export function startSubscribeWatcher(): void {
  if (loop.running || countActiveSubscriptions() === 0) return;
  log.info("订阅循环启动");
  loop.start();
}

export async function stopSubscribeWatcher(): Promise<void> {
  await loop.stop();
}

/** 仅供测试：清掉进程里的在找名单 */
export function __test_resetSubscribe(): void {
  checking.clear();
  metaAt.clear();
  lastTickAt = null;
}
