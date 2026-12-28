/**
 * 订阅的编排层，路由、Telegram 和智能体工具只调这里。方案 .claude/plans/subscribe.md
 *
 *   - 建：按 TMDB 取片名、别名、年份存下来（认片用），算出什么时候开始找；
 *   - 循环每分钟挑到期的顺序跑（多久一次见 schedule.ts）。一轮：按片名搜 → 凭帖子先筛（pick.ts）→ 打开、整棵列出来 →
 *     认片、挑版本（evaluate.ts）→ 证据强的自动入库（auto 订阅），弱的进待确认、发通知；
 *   - 入库：电影存进「片名 (年份)」，剧集存进「片名 (年份)/Season N」并转成追更——先建追更再转存：整理第一批时追更已经在了，
 *     记得下整理结果（learnFollowOrganized 按快照认）。选了续到已有 115 追更的（下一季），走那条追更的换链接，只存它没见过的；
 *   - 剧集的一季常常分在几条分享里（一集一条）：挑中的那条入库以后，这一轮别的强证据候选里追更没见过的集也存下来；
 *     等人确认的候选里还有没存过的集的不作废，点了照补（supplementCandidate）；
 *   - 状态全在 subscriptions 表里，重启接着跑。
 *
 * 网盘的差异全在 DriveProvider 里：订阅不存网盘类型，任务的账号是哪家就只看哪家的分享。
 * 首选那家（订阅选的任务）找不到时，过了设置里的等待时间再连备用那家一起找（设置 subscribe.fallback，纯函数在 fallback.ts）：
 * 分享只能转存进同一家网盘，换一家就是换一个任务存，所以「一家」在这里都是一个落点（Place：任务 + 子目录）。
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
  SubscriptionFallbackOff,
  SubscriptionFallbackPlan,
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
import { ShareGoneError, type DriveProvider, type ShareProvider, type ShareRef } from "../drive/types.js";
import { ensureSaveDir, fileNamesAt, saveSelectionToTask } from "../share/receive.js";
import { scheduleEmbyRefresh } from "../media-server.js";
import { normalizeSubPath } from "../strm/naming.js";
import { issueFromDrive, notify, type NotifyEvent } from "../notify.js";
import { baseName, type ListedEntry } from "../follow/diff.js";
import { FollowTooLargeError, listAll, walkEntries, type Budget, type ShareMeta } from "../follow/listing.js";
import {
  applyRelink,
  createFollow,
  deleteFollow,
  dismissFollowLink,
  hurryFollowForGaps,
  supplementFollow,
  supplementPreview,
  updateFollow,
  type FollowSupplementResult,
} from "../follow/service.js";
import type { SupplementItem } from "../follow/relink.js";
import { isVideoName } from "../library/search-text.js";
import { localOwned, ownedOfWork, type LocalOwned } from "../library/owned.js";
import { pansouConn, searchSettled } from "../pansou/search.js";
import { TmdbClient } from "../organize/identify.js";
import { cleanValue } from "../organize/template.js";
import { getAirInfo, type TmdbAirInfo, type TmdbDetails, type TmdbSearchResult } from "../tmdb.js";
import { evaluateShare, isAttachmentName, ownerOf, specTitles, type EvalGroup, type EvalPrefs, type WorkSpec } from "./evaluate.js";
import { fallbackFollowedText, fallbackLast, fallbackOffOf } from "./fallback.js";
import { describeSkipped, pickCandidates, type PickCandidate } from "./pick.js";
import { FALLBACK_AFTER_HOURS, fallbackOpensAt, intervalOf, localDayStart, missingDue, nextCheckAt, phaseAt, SCHEDULE, timingOf } from "./schedule.js";

const log = moduleLogger("subscribe");

export const SUBSCRIBE = {
  TICK_MS: 60_000,
  /** 每轮最多打开几条：打开一个分享至少一次请求，分享接口打得太密会被封 IP */
  MAX_PER_ROUND: 5,
  EXAMINED_KEEP: 500,
  /** 等人点头的最多攒几条：攒满了先不找新的（不挤、不丢，也就不会被重复找到、重复通知） */
  PENDING_KEEP: 10,
  /**
   * 其中备用网盘找到的最多占几条：攒满了先不看备用那家，首选照找。夸克一搜就是一两百条，不限的话两三轮就把 10 条占满，
   * 整条订阅跟着停找，首选那家后来有了也没人看
   */
  FALLBACK_PENDING_KEEP: 5,
  /** 首选那家还有没打开的、备用已经轮到：隔这么久接着看首选（平时要 6 小时，等不起；再密就把分享接口打太狠了） */
  CATCH_UP_MS: 30 * 60_000,
  /** 首选那家找到了、连着这么多次没存进去：不像是抖了一下（空间满了、任务目录没了），下一次起也看备用，拿来问 */
  STUCK_STREAK: 2,
  /** 一起配上备用的几部，隔这么久轮一部：别一股脑去开分享 */
  STAGGER_MS: 5 * 60_000,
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
  /** 剧集入库后这一季前面还缺集的：转成的追更头一次检查提前到这么久以后（平时要等满一个间隔，6 小时） */
  GAP_HURRY_MS: 10 * 60_000,
  /** 点候选时这条订阅正忙（另一条候选还在转存、循环正在找）：最多等这么久，等不到再说忙 */
  ACCEPT_WAIT_MS: 120_000,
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

/** 一家网盘上的落点：任务（定了是哪家网盘）和任务目录下的子目录。fallback：设置里配的备用那家 */
interface Place extends Target {
  subPath: string;
  fallback: boolean;
}

/** 首选：订阅自己选的任务和子目录 */
function primaryOf(s: Pick<Subscription, "taskId" | "subPath">): Place {
  return { ...resolveTarget(s.taskId), subPath: s.subPath, fallback: false };
}

/** 设置里这一类配的备用。place 是 null 的：任务不在了、账号不能转存分享、缺 strm 配置，problem 说为什么 */
interface FallbackConfig {
  taskId: string;
  subPath: string;
  afterHours: number;
  place: Place | null;
  problem: string;
}

/** 设置里这一类（电影 / 剧集）的备用；没配是 null */
function fallbackConfigOf(mediaType: SubscriptionMediaType, settings: AppSettings): FallbackConfig | null {
  const fb = settings.subscribe?.fallback;
  const taskId = fb?.[mediaType]?.taskId?.trim() ?? "";
  if (!taskId) return null;
  const hours = fb?.afterHours;
  const afterHours = typeof hours === "number" && Number.isFinite(hours) && hours >= 0 ? hours : FALLBACK_AFTER_HOURS;
  const subPath = normalizeSubPath(fb?.[mediaType]?.subPath);
  try {
    return { taskId, subPath, afterHours, place: { ...resolveTarget(taskId), subPath, fallback: true }, problem: "" };
  } catch (err) {
    return { taskId, subPath, afterHours, place: null, problem: errMsg(err) };
  }
}

/** 这一条换到哪、从几时起；不换的给原因 */
type FallbackPlan = { place: Place; opensAt: number } | { off: SubscriptionFallbackOff };

/**
 * 剧集续到已有的追更（不换网盘）。要续的追更被删了的不算：入库时照新订阅的路子来（ingest），那就和新订阅一样能换。
 * 定换不换（fallbackPlanOf）和存之前再看一眼（tryAccepted）都用它：两处说法不一样的话，追更删了的那条每轮都被当成「人改了主意」、
 * 存不进去、马上又来一轮（评审）
 */
const continuesFollow = (s: Pick<Subscription, "mediaType" | "followId">): boolean => s.mediaType === "tv" && s.followId !== "" && getShareFollow(s.followId) !== null;

function fallbackPlanOf(s: Subscription, primaryKind: string, config: FallbackConfig | null): FallbackPlan {
  const off = fallbackOffOf({
    enabled: s.fallback,
    continuesFollow: continuesFollow(s),
    configured: config !== null,
    usable: Boolean(config?.place),
    sameKind: config?.place?.provider.kind === primaryKind,
  });
  if (off || !config?.place) return { off: off ?? "gone" };
  return { place: config.place, opensAt: fallbackOpensAt(s, config.afterHours) };
}

/** 这一条的备用；不换、首选那家本来就找不成的是 null */
function openPlanOf(s: Subscription, settings: AppSettings): { place: Place; opensAt: number } | null {
  try {
    const plan = fallbackPlanOf(s, resolveTarget(s.taskId).provider.kind, fallbackConfigOf(s.mediaType, settings));
    return "place" in plan ? plan : null;
  } catch {
    return null;
  }
}

/** 改完以后备用是不是刚轮得到：原来不换、换了一个任务、开得更早了。是就回几时起，别等到平时的下一次 */
function newlyOpens(before: ReturnType<typeof openPlanOf>, after: ReturnType<typeof openPlanOf>): number | null {
  if (!after) return null;
  return !before || before.place.task.id !== after.place.task.id || after.opensAt < before.opensAt ? after.opensAt : null;
}

/** 落点的完整网盘路径：任务目录 / 子目录 / 片名 (年份)，剧集再加 Season N */
const pathAt = (s: Subscription, place: Pick<Place, "task" | "subPath">): string => `${place.task.originPath}/${landingOf({ ...s, subPath: place.subPath })}`;

const driveLabel = (kind: string): string => KIND_LABEL[kind as keyof typeof KIND_LABEL] ?? kind;

/** 「12 月 22 日 00:00」 */
function clockText(ms: number): string {
  const d = new Date(ms);
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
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

/** 一批订阅一起给界面时共用的：设置读一次，任务是哪家、这一类的备用各算一次 */
interface PresentCtx {
  settings: AppSettings;
  kinds: Map<string, string | null>;
  configs: Map<SubscriptionMediaType, FallbackConfig | null>;
}

const presentCtx = (): PresentCtx => ({ settings: readAppSettings(), kinds: new Map(), configs: new Map() });

/** 首选那家是哪家网盘：任务不在了、不能转存分享的是 null（这一轮本来就找不成，谈不上换不换） */
function primaryKindIn(ctx: PresentCtx, taskId: string): string | null {
  if (!ctx.kinds.has(taskId)) {
    let kind: string | null;
    try {
      kind = resolveTarget(taskId).provider.kind;
    } catch {
      kind = null;
    }
    ctx.kinds.set(taskId, kind);
  }
  return ctx.kinds.get(taskId) ?? null;
}

function configIn(ctx: PresentCtx, mediaType: SubscriptionMediaType): FallbackConfig | null {
  if (!ctx.configs.has(mediaType)) ctx.configs.set(mediaType, fallbackConfigOf(mediaType, ctx.settings));
  return ctx.configs.get(mediaType) ?? null;
}

/** 首选那家找不到时换到哪（按现在的设置算）；入库了、首选那家本来就找不成的都不说 */
function fallbackViewOf(s: Subscription, ctx: PresentCtx): { fallbackPlan: SubscriptionFallbackPlan | null; fallbackOff: SubscriptionFallbackOff | null } {
  if (s.status === "done") return { fallbackPlan: null, fallbackOff: null };
  const kind = primaryKindIn(ctx, s.taskId);
  if (!kind) return { fallbackPlan: null, fallbackOff: null };
  const plan = fallbackPlanOf(s, kind, configIn(ctx, s.mediaType));
  if ("off" in plan) return { fallbackPlan: null, fallbackOff: plan.off };
  return { fallbackPlan: { kind: plan.place.provider.kind, taskId: plan.place.task.id, path: pathAt(s, plan.place), opensAt: plan.opensAt }, fallbackOff: null };
}

export function present(s: Subscription, ctx: PresentCtx = presentCtx()): SubscriptionSummary {
  const { titles: _titles, years: _years, examined, ...rest } = s;
  const now = deps.now();
  const t = timingOf(s);
  const phase = phaseAt(s, now);
  // 库里是 checking、却不在这个进程的在找名单里：上次找到一半进程退了，当空闲
  const status = s.status === "checking" && !checking.has(s.id) ? "idle" : s.status;
  const active = s.enabled && status !== "done";
  return {
    ...rest,
    // 入库以后留着的候选：没有循环替它收拾，给人看之前按追更现在的快照现算一遍——追更自己续上了那几集的（找到就续上、人贴了链接）、
    // 过了有效期的不给人看，还缺哪几集也跟着变。库里那份不动，点到已经没用的会当场收起
    ...(status === "done" && rest.pending.length > 0 ? { pending: leftoversOf(s, s.result?.followId, rest.pending, now).keep } : {}),
    status,
    examinedCount: examined.length,
    phase,
    intervalMinutes: active ? intervalOf(phase) : null,
    dueAt: t.dueAt,
    startAt: t.startAt,
    ...fallbackViewOf(s, ctx),
  };
}

export function listSubscriptionSummaries(): { items: SubscriptionSummary[]; watcher: SubscribeWatcherStatus; searchConfigured: boolean } {
  const ctx = presentCtx();
  return { items: listRows().map((s) => present(s, ctx)), watcher: getSubscribeWatcherStatus(), searchConfigured: pansouConn() !== null };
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
    fallback: prepareFallbackOf(mediaType),
  };
}

/** 订阅弹框要的备用：设置里这一类配的；和选的任务同一家、续追更的不换，弹框按选的任务自己判断 */
function prepareFallbackOf(mediaType: SubscriptionMediaType): SubscribePrepare["fallback"] {
  const cfg = fallbackConfigOf(mediaType, readAppSettings());
  if (!cfg) return null;
  return {
    taskId: cfg.taskId,
    kind: cfg.place?.provider.kind ?? null,
    originPath: cfg.place?.task.originPath ?? getTask(cfg.taskId)?.originPath ?? "",
    subPath: cfg.subPath,
    afterHours: cfg.afterHours,
    ...(cfg.problem ? { problem: cfg.problem } : {}),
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
  /** 首选那家找不到时换不换到设置里的备用网盘；不给是换 */
  fallback?: boolean;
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
    fallback: input.fallback !== false,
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
  fallback?: boolean;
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
  if (input.fallback !== undefined) patch.fallback = input.fallback;
  const taskId = patch.taskId ?? s.taskId;
  if (input.followId !== undefined) patch.followId = checkFollowChoice(input.followId, s.mediaType, taskId, { goneOk: true });
  else if (patch.taskId && s.followId) {
    // 换了任务：原来要续的追更不在新任务里，就不续了
    const f = getShareFollow(s.followId);
    if (!f || f.taskId !== taskId) patch.followId = "";
  }
  if (patch.taskId) patch.pending = rehome({ ...s, ...patch }, s.pending);
  const now = deps.now();
  const resume = input.enabled === true && !s.enabled;
  if (input.enabled !== undefined) patch.enabled = input.enabled;
  if (resume) Object.assign(patch, { resumedAt: now, status: "idle", lastError: "", errorStreak: 0, missingNotified: false });
  // 改了上线时间：「多久没找到」从这一刻重新算。订了两个多月才说「已经上线」的，不能找一次没找到就停了。
  // 上回没找成的也不算了：下一次什么时候找是按新日子排的，退避和那句错都是旧的
  if (datesChanged) Object.assign(patch, { resumedAt: now, missingNotified: false });
  if (datesChanged && s.errorStreak > 0) Object.assign(patch, { errorStreak: 0, lastError: "", ...(s.status === "error" ? { status: "idle" } : {}) });
  if (resume || datesChanged) patch.nextCheckAt = firstCheckAt({ ...s, ...patch }, now);
  // 打开了换网盘、换了任务：备用刚轮得到的，下一次提前
  const settings = readAppSettings();
  const opensAt = newlyOpens(openPlanOf(s, settings), openPlanOf({ ...s, ...patch }, settings));
  if (opensAt !== null) patch.nextCheckAt = Math.min(patch.nextCheckAt ?? s.nextCheckAt, Math.max(now, opensAt));
  const updated = updateSubscription(id, patch) ?? s;
  if (updated.enabled) startSubscribeWatcher();
  return present(updated);
}

/**
 * 设置存完以后：刚轮得到备用的订阅，下一次提前到轮到的那一刻（已经轮到的马上，几部一起的错开）。
 * 两周没找到的一天才找一次，不提前的话界面上写着「也在找夸克网盘」，其实要白等大半天。before 是存之前的设置
 */
export function fallbackSettingsChanged(before: AppSettings): void {
  const now = deps.now();
  const after = readAppSettings();
  let turn = 0;
  for (const s of listRows()) {
    if (!s.enabled || s.status === "done") continue;
    const opensAt = newlyOpens(openPlanOf(s, before), openPlanOf(s, after));
    if (opensAt === null) continue;
    const due = Math.max(opensAt, now + turn * SUBSCRIBE.STAGGER_MS);
    if (due >= s.nextCheckAt) continue;
    updateSubscription(s.id, { nextCheckAt: due });
    if (opensAt <= now) turn += 1;
  }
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

function candidateOf(o: Opened, now: number, place: Pick<Place, "fallback" | "task" | "subPath" | "provider">): SubscriptionCandidate {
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
    // 备用那家找到的：记下这时候的落点，点了「转存」就存这里（之后改了设置也不跟着变）
    ...(place.fallback ? { fallback: { taskId: place.task.id, subPath: place.subPath, kind: place.provider.kind } } : {}),
  };
}

interface Examined {
  accepted: Opened[];
  found: SubscriptionCandidate[];
  verdicts: SubscriptionExamined[];
  /** 打开看了几条（不含一时没连上的） */
  opened: number;
  /** 一时没连上的几条：不记成看过，下一轮再来 */
  missed: number;
  /** 合格、这一轮轮不到打开的几条（每轮有上限） */
  left: number;
  total: number;
  skippedText: string;
  /** 账号的问题（cookie 失效、被风控）：这一轮到此为止 */
  failure?: string;
}

/** 账号的问题（登录过期、被风控）当场告警。按账号和问题节流：几十部一起撞上只发一条 */
function alertAccount(s: Subscription, account: string, issue: "auth" | "blocked", reason: string): void {
  void deps.notify({ type: "account-alert", account, reason, source: `订阅 ${nameOf(s)}`, issue: issueFromDrive(issue) }).catch(() => {});
}

interface ExamineOpts {
  /** 强证据的留着直接入库；false 的（一律先问，或者首选那家有拿不准的在等人时的备用那家）都进待确认 */
  auto: boolean;
  /** 待确认还放得下几条 */
  room: number;
}

/**
 * 从搜索结果里挑这一家的几条没看过的，逐条：打开、整棵列出来 → 认片、挑版本 → 强证据的（opts.auto）留着挑一条入库，
 * 弱的（或者不自动的）进待确认。一时没连上的不记，下一轮再来。
 * 待确认放满了的不记成看过：腾出地方以后还会再找到它
 */
async function examine(s: Subscription, place: Place, hits: ResourceHit[], prefs: EvalPrefs, opts: ExamineOpts, signal?: AbortSignal): Promise<Examined> {
  const { share, provider } = place;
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
  const room = Math.max(0, opts.room);
  const out: Examined = { accepted: [], found: [], verdicts: [], opened: 0, missed: 0, left: pick.left, total: pick.total, skippedText: describeSkipped(pick.skipped) };
  const spec = specOf(s);
  for (let i = 0; i < pick.candidates.length; i++) {
    const cand = pick.candidates[i];
    // 都拿去问的：放不下了就不用再打开
    if (!opts.auto && out.found.length >= room) break;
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
        alertAccount(s, provider.account.name, issue, errMsg(err));
        recordAccountIssue(provider.account.name, issue, "subscribe", { message: errMsg(err), source: nameOf(s), step: "list" });
        out.failure = errMsg(err);
        break;
      }
      if (issue === "gone" || err instanceof ShareGoneError) {
        out.opened += 1;
        verdict(SHARE_PASSWORD_PROBLEM.test(errMsg(err)) ? "locked" : "gone", errMsg(err));
      } else {
        out.missed += 1;
        log.debug({ err, code: cand.code }, `订阅「${nameOf(s)}」打开候选时没连上，这一轮先不看它`);
      }
      continue;
    }
    out.opened += 1;
    const ev = evaluateShare({ spec, prefs, entries: listed.entries, shareTitle: listed.meta.title ?? "", postTitle: cand.title });
    if (!ev.ok) {
      verdict(ev.verdict, ev.note);
      continue;
    }
    const opened: Opened = { cand, ref, meta: listed.meta, group: ev.group };
    if (ev.group.strong && opts.auto) out.accepted.push(opened);
    else if (out.found.length < room) out.found.push(candidateOf(opened, now, place));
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
  if (ex.missed > 0) parts.push(`，${ex.missed} 条没连上`);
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
  /** 出错时接在原因后面的一句（备用那家找的结果）：只进动态，不进 lastError——同一个原因的几部要能合成一条通知 */
  more?: string;
  /** 下一次最晚排在这一刻：备用那家轮到的时候（界面上说的「几时起也找」才算数），或者首选那家还有没打开的、要早点接着看 */
  wakeAt?: number;
}

/** 一轮没入库的收尾：记结论、待确认、状态、下一次；到点的「还没找到」提醒、停下，连续失败的通知 */
function settle(s0: Subscription, o: SettleOpts): SubscriptionRun | null {
  const now = deps.now();
  // 这一轮的这段时间里订阅可能被界面动过（拒了一条候选、改了日期）：按库里现在的算
  const s = getSubscription(s0.id);
  if (!s) return null;
  // 已经入库了（入库记下以后、补集的时候出了意外）：不能把它改回「没找到 / 出错」接着找，那会再入库一遍
  if (s.status === "done") return null;
  const phase = phaseAt(s, now);
  const failed = Boolean(o.error);
  // 还没到上线时间、人点了「立即找一次」没找成的：下一次本来就排在上线那天，不记成这条订阅出错。
  // 记了的话，两个月后才上线的会一直挂在出错的里面，说的还是「隔一阵会再试」。没找成这件事在最近几次里有
  const erring = failed && phase !== "waiting";
  const streak = erring ? Math.max(1, s0.errorStreak + (o.byHand ? 0 : 1)) : 0;
  // 先来的一条都不挤：新的只填空位（人多半正看着、Telegram 里的按钮也还挂着）。找的时候换了任务的，先按新任务归位
  const found = (s.taskId === s0.taskId ? (o.found ?? []) : rehome(s, o.found ?? [])).filter((c) => !s.pending.some((p) => p.code === c.code)).slice(0, Math.max(0, SUBSCRIBE.PENDING_KEEP - s.pending.length));
  // 首选那家的排在前面（Telegram、智能体只列前几条）；同一家的还是新找到的在前
  const pending = [...found, ...s.pending].sort(fallbackLast);
  // 有候选等着人点头的不停：找到了、只是人还没定，不是「没找到」。停了的话它就不在「等你处理」里了
  const timeout = !failed && s.enabled && pending.length === 0 && phase === "timeout";
  const missing = !failed && !timeout && s.enabled && !s.missingNotified && pending.length === 0 && missingDue(s, now);
  const text = o.error ? (o.more ? `${o.error}；${o.more}` : o.error) : (o.text ?? o.note);
  const run: SubscriptionRun | null = text ? { at: now, text, ...(failed ? { error: true } : {}) } : null;
  let next = o.again ? now : nextCheckAt(s, now, streak, deps.random);
  if (o.wakeAt !== undefined && o.wakeAt > now && o.wakeAt < next) next = o.wakeAt;
  updateSubscription(s.id, {
    status: erring ? "error" : "idle",
    lastError: erring ? o.error! : (o.note ?? ""),
    errorStreak: streak,
    lastCheckedAt: now,
    nextCheckAt: next,
    examined: mergeExamined(o.verdicts ?? [], s.examined),
    pending,
    ...(timeout ? { enabled: false } : {}),
    ...(missing ? { missingNotified: true } : {}),
    ...(run ? { recent: pushRecent(s.recent, run) } : {}),
  });
  const name = nameOf(s);
  for (const c of found) notifyCandidate(s, c);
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

/** 找到一条等人确认的：记日志、发通知（带「转存」「不是这个」两个按钮） */
function notifyCandidate(s: Subscription, c: SubscriptionCandidate): void {
  const name = nameOf(s);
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
      ...(c.fallback ? { fallback: { drive: driveLabel(c.fallback.kind), path: fallbackPathOf(s, c.fallback) } } : {}),
      ...(c.missing ? { missing: c.missing } : {}),
    })
    .catch(() => {});
}

/**
 * 剧集入库以后，等人确认的候选里哪些留着：一季的几集常常分在几条分享里（一集一条），入库了一条，别的里面还有追更没存过的集的
 * 不作废，记下是哪几集（missing），人点了照补。只凭候选上记着的文件名看，不打开分享：
 *   - 追更已经用过的链接、过了有效期的、和追更不在同一家网盘的（存不到一处）不留；
 *   - 记着的集追更都见过了的收起、记成「没有新的」；文件太多名字没记全的（超过 FILES_SHOWN 个）说不准，留着。
 * 电影、没有追更的（本地已经有了）一条都不留
 */
function leftoversOf(s: Subscription, followId: string | undefined, list: readonly SubscriptionCandidate[], now: number): { keep: SubscriptionCandidate[]; dropped: SubscriptionExamined[] } {
  const keep: SubscriptionCandidate[] = [];
  const dropped: SubscriptionExamined[] = [];
  const f = s.mediaType === "tv" && followId ? getShareFollow(followId) : null;
  if (!f) return { keep, dropped };
  let home: Place;
  try {
    home = { ...resolveTarget(f.taskId), subPath: "", fallback: false };
  } catch {
    return { keep, dropped };
  }
  const done = new Set([f.shareCode, ...f.links.map((l) => l.code)]);
  for (const c of list) {
    if (done.has(c.code)) continue;
    done.add(c.code);
    if (keep.length >= SUBSCRIBE.PENDING_KEEP) break;
    if (c.expiresAt !== undefined && c.expiresAt < now) {
      dropped.push({ code: c.code, verdict: "gone", at: now, note: "过了有效期" });
      continue;
    }
    if (!linkAt(home, c.url)) continue;
    const { missing, unknown } = supplementPreview(f, c.files.filter(isVideoName), s.season);
    if (missing.length === 0 && c.total <= c.files.length) {
      // 文件名里一个数字都没有的认不出是哪一集：没法知道存没存过，补不了，照实记
      dropped.push({ code: c.code, verdict: "nothing-new", at: now, note: unknown > 0 ? "认不出是哪几集，没法补" : `追更「${f.name}」已经有这几集了` });
      continue;
    }
    // 落点是追更的位置：找到时记的备用落点不再作数
    const { fallback: _fallback, ...rest } = c;
    keep.push({ ...rest, missing });
  }
  return { keep, dropped };
}

/** 文件名合到一起给人看：视频在前，最多 FILES_SHOWN 个 */
function mergeNames(old: readonly string[], more: readonly string[]): string[] {
  const names = [...old, ...more.filter((n) => !old.includes(n))];
  return [...names.filter(isVideoName), ...names.filter((n) => !isVideoName(n))].slice(0, SUBSCRIBE.FILES_SHOWN);
}

/**
 * 入库成了、还要接着从别的分享里补集的：先把「入库了」记下来、划掉「转存到一半」那一笔，再去补。
 * 补集是好几次转存，这期间进程没了（容器重启）的话，没划掉的那一笔会让启动时把追更收回、整条订阅重新找
 * （recoverInterruptedSubscriptions）——已经入库的那一批要是被整理挪走了，落点里看不到同名的，就会再存一遍（评审）。
 * 等确认的候选、动态、通知都留给补完以后的 finishDone
 */
function commitIngest(s: Subscription, result: SubscriptionResult, verdicts: SubscriptionExamined[]): void {
  const latest = getSubscription(s.id) ?? s;
  updateSubscription(s.id, {
    status: "done",
    result,
    lastError: "",
    errorStreak: 0,
    lastCheckedAt: deps.now(),
    examined: mergeExamined(verdicts, latest.examined),
    ...(result.followId ? { followId: result.followId } : {}),
  });
  setInflight(s.id, null);
}

/**
 * 入库了：电影到此结束；剧集记下建出来的 / 续上的追更。
 * found 是这一轮找到、还没问过人的候选：剧集的和原来等着的一起看，还有没存过的集的留着问（leftoversOf）
 */
function finishDone(s: Subscription, result: SubscriptionResult, verdicts: SubscriptionExamined[] = [], found: readonly SubscriptionCandidate[] = []): SubscriptionRun {
  const now = deps.now();
  const latest = getSubscription(s.id) ?? s;
  const left = leftoversOf(latest, result.followId, [...found, ...latest.pending], now);
  const follow = result.followMode === "created" ? `，转成追更「${result.followName}」` : result.followMode === "continued" ? `，续到追更「${result.followName}」` : "";
  const via = result.fallback ? `（备用的${driveLabel(result.fallback.kind)}）` : "";
  const more = result.supplements ? `（有从另外 ${result.supplements} 条分享里补的集）` : "";
  const waiting = left.keep.length > 0 ? `；还有 ${left.keep.length} 条候选里有没存过的集，等你确认` : "";
  const text = result.code
    ? `入库了${via}：${result.total} 个文件${more} → ${result.target}，生成 ${result.generated} 个 strm${follow}${waiting}`
    : (result.note ?? "本地已经有了，没有再转存");
  const run: SubscriptionRun = { at: now, text };
  updateSubscription(s.id, {
    status: "done",
    result,
    pending: left.keep,
    lastError: "",
    errorStreak: 0,
    lastCheckedAt: now,
    examined: mergeExamined([...verdicts, ...left.dropped], latest.examined),
    ...(result.followId ? { followId: result.followId } : {}),
    recent: pushRecent(latest.recent, run),
  });
  setInflight(s.id, null);
  // 订的是一季、挑中的可能只是最新发的那一集：前面还缺的，转成的追更早点去找（同一个分享者刚发的另外几条）
  if (result.followId && hurryFollowForGaps(result.followId, SUBSCRIBE.GAP_HURRY_MS)) {
    log.info(`订阅「${nameOf(s)}」这一季前面还缺集，追更「${result.followName}」${SUBSCRIBE.GAP_HURRY_MS / 60_000} 分钟后先找一次`);
  }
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
      ...(result.fallback ? { fallback: driveLabel(result.fallback.kind) } : {}),
      ...(result.supplements ? { supplements: result.supplements } : {}),
      ...(left.keep.length > 0 ? { leftover: left.keep.length } : {}),
    })
    .catch(() => {});
  // 这一轮才找到、还没问过人的：照等确认的通知发（带按钮）；原来就等着的当时已经发过
  for (const c of left.keep) if (!latest.pending.some((p) => p.code === c.code)) notifyCandidate(latest, c);
  return run;
}

/** 备用那家找到的候选会存到哪（完整的网盘路径）：按候选记的落点；任务删了说一声 */
function fallbackPathOf(s: Subscription, fb: NonNullable<SubscriptionCandidate["fallback"]>): string {
  const task = getTask(fb.taskId);
  return `${task?.originPath ?? "（备用任务已删除）"}/${landingOf({ ...s, subPath: fb.subPath })}`;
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
  /** 没存成。issue：是账号的问题（登录过期、被风控），这一家剩下的也都存不了 */
  | { kind: "error"; error: string; issue?: "auth" | "blocked" };

/** 文件名，视频在前 */
function namesOf(files: ListedEntry[]): string[] {
  const names = files.map((e) => baseName(e.path));
  return [...names.filter(isVideoName), ...names.filter((n) => !isVideoName(n))].slice(0, SUBSCRIBE.FILES_SHOWN);
}

/** 转存来的视频交给整理时带的提示：订的是哪一部（剧集给季兜底），整理直接按它认。path 相对任务目录 */
function hintFor(s: Subscription, path: string): OrganizeHint {
  return {
    path,
    mediaType: s.mediaType,
    tmdbId: s.tmdbId,
    season: null,
    episodeOffset: 0,
    seasonFallback: s.mediaType === "tv" ? s.season : null,
    titles: [],
    label: s.title,
    origin: "subscribe",
  };
}

/** 一组里的视频，和各自带着的附属文件（字幕这些归名字对得上的那个视频，和入库时一个口径） */
function supplementItems(group: EvalGroup): SupplementItem[] {
  const videos = group.files.filter((e) => isVideoName(baseName(e.path)));
  const names = videos.map((e) => baseName(e.path));
  return videos.map((video) => ({
    video,
    attachments: group.files.filter((e) => {
      const name = baseName(e.path);
      return isAttachmentName(name) && ownerOf(name, names) === baseName(video.path);
    }),
  }));
}

/** 从一条认过的分享里给追更补它没见过的集（存进追更的位置、记进它的快照）。quiet：不另发追更的「新增」通知 */
function supplementFrom(s: Subscription, followId: string, o: Opened, quiet: boolean): Promise<FollowSupplementResult> {
  return supplementFollow(followId, {
    ref: o.ref,
    meta: o.meta,
    dirId: o.group.dirId,
    season: s.season,
    items: supplementItems(o.group),
    hint: (path) => hintFor(s, path),
    quiet,
  });
}

/**
 * 剧集挑中的那条入库以后：这一轮剩下的强证据候选（已经打开、认过）按分从高到低挨个看，追更没见过的集也存下来。
 * 一季的几集常常一集一条分享，几条的分一样，只存头一条的话入库的就只有最新发的那一集（2026-12-28 用户：哈利·波特只入库了第 2 集）。
 * 补进来的并进同一次入库的结果里；没存成的留成等确认的候选（found），人可以再点。停服务时不再往下补：追更之后会接着找
 */
async function supplementRest(
  s: Subscription,
  place: Place,
  result: SubscriptionResult,
  rest: readonly Opened[],
  found: SubscriptionCandidate[],
  cap: number,
  signal?: AbortSignal,
): Promise<SubscriptionResult> {
  const followId = result.followId;
  if (s.mediaType !== "tv" || !followId) return result;
  let out = result;
  for (const o of rest) {
    if (signal?.aborted) break;
    if (deps.gapMs > 0) await sleep(deps.gapMs, undefined, { signal }).catch(() => {});
    if (signal?.aborted) break;
    let r: FollowSupplementResult;
    try {
      r = await supplementFrom(s, followId, o, true);
    } catch (err) {
      r = { added: [], generated: 0, seen: 0, target: result.target, error: errMsg(err) };
    }
    if (r.added.length > 0) {
      out = {
        ...out,
        files: mergeNames(out.files, r.added.map(baseName)),
        total: out.total + r.added.length,
        generated: out.generated + r.generated,
        supplements: (out.supplements ?? 0) + 1,
      };
    }
    if (r.error) {
      log.warn(`订阅「${nameOf(s)}」从 ${o.ref.code} 补集没存成：${r.error}`);
      if (found.length < cap && !found.some((c) => c.code === o.ref.code)) {
        const c = candidateOf(o, deps.now(), place);
        found.push({ ...c, evidence: `${c.evidence}；自动补的时候没存成：${r.error}` });
      }
    }
  }
  return out;
}

/**
 * 入库一条：本地已经有了的不存；选了续到已有 115 追更的走它的换链接；其余存进落点的「片名 (年份)」（剧集再下一层 Season N），
 * 剧集先建追更再转存。转存带整理提示（订的这一部的 tmdbId），整理时直接按它认。
 * place 是这条分享那一家的落点：首选，或者备用（任务、子目录都是备用的，追更也建在备用任务上）
 */
async function ingest(s: Subscription, place: Place, o: Opened, settings: AppSettings, opts: { confirmed?: boolean } = {}): Promise<IngestOutcome> {
  const { task, provider, share } = place;
  const tv = s.mediaType === "tv";
  const now = deps.now();
  const { group, ref, meta, cand } = o;
  const linkTitle = cand.title || meta.title || ref.code;

  // 本地已经有了：电影就是有了，不存；剧集只知道有这一季、不知道有几集（可能是人手动存了前几集、订阅是为了要后面的），
  // 不自动存也不就此结束，拿去问人。人点了「转存」（confirmed）就照存
  if (!opts.confirmed && !continuesFollow(s)) {
    const owned = ownedOfWork(s.mediaType, s.tmdbId, await deps.owned(SUBSCRIBE.OWNED_WAIT_MS));
    const have = tv ? owned.filter((x) => x.seasons.includes(s.season)) : owned;
    if (have.length > 0) {
      const where = have.map((x) => `${x.taskLabel} · ${x.path}`).join("、");
      if (tv) return { kind: "ask", note: `本地已经有第 ${s.season} 季（${where}），存的话按这条链接再存一份、转成追更` };
      return { kind: "done", result: { at: now, code: "", url: "", title: "", files: [], total: 0, target: "", generated: 0, note: `本地已经有了（${where}），没有再转存` } };
    }
  }

  // 续到追更只在首选那家：续追更的订阅本来就不换网盘（fallbackPlanOf），这里是防万一
  if (tv && s.followId && !place.fallback) {
    const f = getShareFollow(s.followId);
    if (f) {
      // 订阅上明说了整不整理：续上的这条追更也照这个来（这次续进来的和以后的新集都走追更）。没说的不动它
      if (s.organize !== null && f.organize !== s.organize) updateFollow(f.id, { organize: s.organize });
      // 订的这一季从第 1 集起都要：挑中的可能只是这一季最新发的那一集，更早的几集不能被追更当成「订阅之前」
      if (f.fromSeason !== s.season) updateFollow(f.id, { fromSeason: s.season });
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

  const landing = landingOf({ ...s, subPath: place.subPath });
  const base = `${task.originPath}/${landing}`;
  /** 存进了备用那家：结果里记下来，动态和通知说一声 */
  const via = place.fallback ? { fallback: { taskId: task.id, kind: provider.kind } } : {};

  // 落点里已经有同名的了（删了订阅又订一次、早先手动存过；没整理过的本地目录认不出是哪一部）：已有的不再存，
  // 网盘会照样再复制一份。视频已有的，它的字幕这些也不带
  const there = await fileNamesAt(provider, base);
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
      result: { at: now, code: "", url: "", title: "", files: [], total: 0, target: base, generated: 0, note: `网盘上「${base}」里已经有这些视频了，没有再转存`, ...via },
    };
  }

  /**
   * 没存成：哪一步、为什么；备用那家的写明是哪家（订阅上写的是首选那个任务，不写的话像是首选那家出了问题）。
   * 是账号的问题就记进账号状态——列分享不看登录态，cookie 过期要到建目录、转存这里才撞上（2026-12-21 真机）
   */
  const failed = (what: string, err: unknown): IngestOutcome => {
    const cause = err instanceof HttpError && err.cause !== undefined ? err.cause : err;
    const issue = accountIssueOf(provider, cause);
    recordAccountIssue(task.account, issue, "subscribe", { message: errMsg(err), source: nameOf(s), step: "receive" });
    return {
      kind: "error",
      error: `${place.fallback ? `备用的${driveLabel(provider.kind)}：` : ""}${what}：${errMsg(err)}`,
      ...(issue === "auth" || issue === "blocked" ? { issue } : {}),
    };
  };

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
        // 订的是这一季：更早的几集后来才搜到的（同一个人发的），追更照要
        fromSeason: s.season,
      });
    } catch (err) {
      return failed("建追更没成", err);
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
          ...via,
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
    return failed("建保存目录没成", err);
  }
  const hints: OrganizeHint[] = files.filter((e) => isVideoName(baseName(e.path))).map((e) => hintFor(s, `${landing}/${baseName(e.path)}`));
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
    if (!received) {
      dropFollow();
      return failed("转存没成", err);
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
      ...via,
    },
  };
}

/**
 * 一家的强证据候选挨个试着入库：done 存成了；end 这一轮到此为止（人改了主意、转存没成）；none 一条都没存成；
 * stuck 找到了，这家的账号却存不进去（登录过期、被风控），error 是原因
 */
type Tried = { kind: "done"; run: SubscriptionRun } | { kind: "end"; opts: SettleOpts } | { kind: "stuck"; error: string } | { kind: "none" };

/**
 * 这一轮开始以后人可能改了存到哪，存之前按现在的来：首选按库里现在的子目录；备用按现在的设置（子目录跟着变，备用任务换了、
 * 用不了的是 null：别存进老的那个）。原来入库就是拿库里最新的那一行算落点，落点在一轮开始时定死的话，中途改的子目录这一轮不算数（评审）
 */
function freshPlace(cur: Subscription, place: Place): Place | null {
  if (!place.fallback) return { ...place, subPath: cur.subPath };
  const cfg = fallbackConfigOf(cur.mediaType, readAppSettings());
  if (!cfg?.place || cfg.place.task.id !== place.task.id) return null;
  return { ...place, subPath: cfg.subPath };
}

/**
 * 一家找到的强证据候选，挑分最高的入库（同分的挑新发的），存不成的换下一条。
 * 搜加上一个个打开看要一两分钟，人可能改了主意：删了、暂停了就不存（不记成看过，继续以后还会找到）；换了任务的别存进老地方；
 * 改成先问的拿去问；备用那家的，人关了换网盘、改成续追更、换了备用任务的就不存，马上按新的再来；改了子目录的存进新的
 */
async function tryAccepted(
  s0: Subscription,
  s: Subscription,
  place: Place,
  accepted: Opened[],
  settings: AppSettings,
  verdicts: SubscriptionExamined[],
  found: SubscriptionCandidate[],
  /** found 最多放到几条：待确认的空位，备用那家还有自己的上限。放不下的不算看过，腾出地方还会再找到 */
  cap: number,
  signal?: AbortSignal,
): Promise<Tried> {
  const ask = (c: SubscriptionCandidate) => {
    if (found.length < cap) found.push(c);
  };
  accepted.sort((a, b) => b.group.score - a.group.score || (b.cand.publishedAt ?? "").localeCompare(a.cand.publishedAt ?? ""));
  for (const o of accepted) {
    signal?.throwIfAborted();
    const cur = getSubscription(s.id);
    if (!cur || (s0.enabled && !cur.enabled)) return { kind: "end", opts: { verdicts } };
    if (cur.taskId !== s.taskId) return { kind: "end", opts: { text: "找的时候换了任务，这一轮没存，马上按新的重新找", verdicts, found, again: true } };
    const here = place.fallback && (!cur.fallback || continuesFollow(cur)) ? null : freshPlace(cur, place);
    if (!here) {
      return { kind: "end", opts: { text: "找的时候改了换不换网盘、备用存到哪，这一轮没存，马上按新的重新找", verdicts, found: found.filter((c) => !c.fallback), again: true } };
    }
    if (cur.mode === "ask") {
      ask(candidateOf(o, deps.now(), here));
      continue;
    }
    const out = await ingest(cur, here, o, settings);
    if (out.kind === "done") {
      const rest = accepted.slice(accepted.indexOf(o) + 1);
      let result = out.result;
      if (cur.mediaType === "tv" && result.followId && rest.length > 0) {
        commitIngest(s, result, verdicts);
        try {
          result = await supplementRest(cur, here, result, rest, found, cap, signal);
        } catch (err) {
          // 补集出了意料之外的错：入库的那一批照算，别把整轮当成没找成
          log.warn({ err, id: s.id }, `订阅「${nameOf(s)}」入库以后补集时意外出错`);
        }
      }
      return { kind: "done", run: finishDone(s, result, verdicts, found) };
    }
    if (out.kind === "skip") {
      verdicts.push({ code: o.ref.code, verdict: out.verdict, at: deps.now(), note: out.note });
      continue;
    }
    if (out.kind === "ask") {
      const c = candidateOf(o, deps.now(), here);
      ask({ ...c, evidence: `${c.evidence}；${out.note}` });
      continue;
    }
    if (out.issue) {
      alertAccount(s, here.task.account, out.issue, out.error);
      return { kind: "stuck", error: out.error };
    }
    // 转存没成：这一条不记成看过，下一轮还能再试；整轮按出错退避
    return { kind: "end", opts: { error: out.error, verdicts, found } };
  }
  return { kind: "none" };
}

async function runCheck(s0: Subscription, byHand: boolean, signal?: AbortSignal): Promise<SubscriptionRun | null> {
  const end = (s: Subscription, o: SettleOpts) => settle(s, { ...o, byHand });
  let primary: Place;
  try {
    primary = primaryOf(s0);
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
  const plan = fallbackPlanOf(s, primary.provider.kind, fallbackConfigOf(s.mediaType, settings));
  const fb = "place" in plan ? plan : null;
  const keyword = (s.keyword || s.title).trim();
  let hits: ResourceHit[];
  try {
    hits = await deps.search(keyword, signal);
    // 中文名搜不到首选那家的分享、原名又是拉丁字母的（外国片的资源常用原名发）：再拿原名搜一次。备用那家用同一份结果
    const alt = s.originalTitle.trim();
    if (!s.keyword && !hits.some((h) => h.kind === primary.provider.kind) && alt && alt !== keyword && /[A-Za-z]/.test(alt)) {
      hits = [...hits, ...(await deps.search(alt, signal))];
    }
  } catch (err) {
    signal?.throwIfAborted();
    return end(s, { error: `资源搜索出错：${errMsg(err)}` });
  }

  const open = fb !== null && deps.now() >= fb.opensAt;
  let wakeAt = fb && !open ? fb.opensAt : undefined;

  // 先看首选那家，和只有一家时一样
  const verdicts: SubscriptionExamined[] = [];
  const found: SubscriptionCandidate[] = [];
  const room = SUBSCRIBE.PENDING_KEEP - s.pending.length;
  const exP = await examine(s, primary, hits, prefs, { auto: s.mode === "auto", room }, signal);
  verdicts.push(...exP.verdicts);
  found.push(...exP.found);
  /** 首选那家的问题：分享都打不开（被风控），或者找到了存不进去（stuck：登录过期、连着几次没转存成） */
  let failure = exP.failure ?? "";
  let stuck = false;
  if (!failure) {
    const t = await tryAccepted(s0, s, primary, exP.accepted, settings, verdicts, found, room, signal);
    if (t.kind === "done") return t.run;
    // 没转存成、又不是账号的事：头几次只当抖了一下，过一会儿再试首选，不趁机换网盘。连着不成的（空间满了、任务目录没了）
    // 和登录过期一样看备用、拿来问，不然备用永远轮不到（评审）
    const lasting = t.kind === "end" && t.opts.error !== undefined && open && s0.errorStreak >= SUBSCRIBE.STUCK_STREAK;
    if (t.kind === "end" && !lasting) return end(s, { ...t.opts, wakeAt });
    if (t.kind !== "none") {
      failure = (t.kind === "stuck" ? t.error : t.opts.error) ?? "";
      stuck = true;
    }
  }
  const primaryText = roundText(primary.provider.kind, { ...exP, found });

  // 首选那家没存成、备用轮到了：接着看备用那家（同一份搜索结果，另算一份每轮打开的条数：两家的接口各自限流）。
  // 备用自动存的前提是首选这一轮看全了、确实没有：
  //   - 有把握大的在等人点头（一律先问的订阅）：就是有能存的，不去看备用；找到了存不进去的（stuck）不算
  //   - 还有没打开的（每轮有上限）：先不看备用，过半小时接着看首选。这一轮一条都没打开成的不干等，不然开头几条一直连不上就永远轮不到
  //   - 存不进去、被风控、有没连上的、有拿不准的在等人：看备用，找到的只拿来问。剧集一换，之后的集全跟着备用那家走，不替人定
  //   - 这部剧在备用那家已经在追：也只拿来问，那条追更自己会更新、会找新链接，再存一份就重了（评审）
  const primaryReady = !stuck && [...found, ...s.pending].some((p) => p.strong && !p.fallback);
  const offered = s.pending.filter((p) => p.fallback).length;
  let fallbackText = "";
  let fallbackFailure = "";
  if (fb && open && primaryReady) {
    // 什么都不用说：上面那段已经说了找到几条、等人确认
  } else if (fb && open && offered >= SUBSCRIBE.FALLBACK_PENDING_KEEP) {
    fallbackText = `备用：等你确认的已有 ${offered} 条，先不找新的`;
  } else if (fb && open && !failure && exP.left > 0 && exP.opened > 0) {
    fallbackText = `首选还有 ${exP.left} 条没打开，看完再找${driveLabel(fb.place.provider.kind)}`;
    wakeAt = deps.now() + SUBSCRIBE.CATCH_UP_MS;
  } else if (fb && open) {
    const followed = s.mediaType === "tv" ? followsOfWork(s.tmdbId).filter((f) => f.taskId === fb.place.task.id) : [];
    const unsure = failure !== "" || exP.missed > 0 || found.length > 0 || followed.length > 0 || s.pending.some((p) => !p.fallback);
    const before = found.length;
    const slots = Math.min(SUBSCRIBE.FALLBACK_PENDING_KEEP - offered, room - before);
    const exF = await examine(s, fb.place, hits, prefs, { auto: s.mode === "auto" && !unsure, room: slots }, signal);
    verdicts.push(...exF.verdicts);
    const twice = followed.length > 0 ? `；${fallbackFollowedText(followed.map((f) => f.name), fb.place.provider.kind)}` : "";
    found.push(...exF.found.map((c) => (twice ? { ...c, evidence: `${c.evidence}${twice}` } : c)));
    if (exF.failure) fallbackFailure = exF.failure;
    else {
      const t = await tryAccepted(s0, s, fb.place, exF.accepted, settings, verdicts, found, before + slots, signal);
      if (t.kind === "done") return t.run;
      const error = t.kind === "stuck" ? t.error : t.kind === "end" ? t.opts.error : undefined;
      // 备用那家找到了、没存成：算出错，过一会儿再试。首选那家的账号也有问题的，先说首选的
      if (error) return end(s, { verdicts, found, ...(failure ? { error: failure, more: error } : { error }) });
      if (t.kind === "end") return end(s, t.opts);
    }
    fallbackText = `备用：${roundText(fb.place.provider.kind, { ...exF, found: found.slice(before) })}`;
  } else if (fb && found.length === 0 && s.pending.length === 0) {
    fallbackText = `${clockText(fb.opensAt)} 起也找${driveLabel(fb.place.provider.kind)}`;
  }
  // 首选那家账号出了问题：备用找过、也没存成的，照原来的出错收尾（退避、通知）
  if (failure) return end(s, { error: failure, verdicts, found, ...(fallbackText ? { more: fallbackText } : {}), wakeAt });
  // 备用那家的分享都打不开（被风控）：账号状态和告警在 examine 里记了、发了；首选是正常找过的，这条订阅不算出错，只说一句
  const note = fb && fallbackFailure ? `备用的${driveLabel(fb.place.provider.kind)}没找成：${fallbackFailure}` : undefined;
  return end(s, { text: [primaryText, fallbackText].filter(Boolean).join("；"), verdicts, found, ...(note ? { note } : {}), wakeAt });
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

/** 这条链接是不是这一家的：是就回认出来的分享 */
function linkAt(place: Place, url: string): ShareRef | null {
  const ref = place.share.parseLink(url) ?? parseShareRef(url);
  return ref?.kind === place.provider.kind ? ref : null;
}

/**
 * 订阅换了任务以后，等人点头的候选重新归位（评审：不归位的话，老网盘那家的一直算「首选有」，备用从此没人看，点了又说认不出）：
 * 和新任务同一家的就是首选的；另一家的，备用配的正好是那家就存备用；哪家都不是的没有地方可存，收起（不记成看过，换回来还会找到）
 */
function rehome(s: Subscription, list: SubscriptionCandidate[]): SubscriptionCandidate[] {
  if (list.length === 0) return list;
  const primary = primaryOf(s);
  const plan = fallbackPlanOf(s, primary.provider.kind, fallbackConfigOf(s.mediaType, readAppSettings()));
  const fb = "place" in plan ? plan.place : null;
  return list
    .flatMap((c): SubscriptionCandidate[] => {
      const { fallback, ...rest } = c;
      if (linkAt(primary, c.url)) return [rest];
      if (fallback) return [c];
      return fb && linkAt(fb, c.url) ? [{ ...rest, fallback: { taskId: fb.task.id, subPath: fb.subPath, kind: fb.provider.kind } }] : [];
    })
    .sort(fallbackLast);
}

/**
 * 接受一条候选时存到哪：按链接是哪家定。和首选同一家的存首选（人后来把订阅换到了那一家也一样）；不是的按候选记的备用落点。
 * 首选的任务不在了照原来的报错；备用落点的任务用不了了说清楚、候选留着（不要了可以点「不是这个」）
 */
function placeOfCandidate(s: Subscription, c: SubscriptionCandidate): { place: Place; parsed: ShareRef } {
  const places: Place[] = [];
  let primaryErr: unknown = null;
  try {
    places.push(primaryOf(s));
  } catch (err) {
    primaryErr = err;
  }
  let fallbackErr: unknown = null;
  if (c.fallback) {
    try {
      places.push({ ...resolveTarget(c.fallback.taskId), subPath: c.fallback.subPath, fallback: true });
    } catch (err) {
      fallbackErr = err;
    }
  }
  for (const place of places) {
    const parsed = linkAt(place, c.url);
    if (parsed) return { place, parsed };
  }
  if (c.fallback && fallbackErr) {
    throw new HttpError(400, `这条是在备用的${driveLabel(c.fallback.kind)}上找到的，要存进的任务用不了了：${errMsg(fallbackErr)}。不要了就点「不是这个」`);
  }
  if (primaryErr) throw primaryErr;
  dropCandidate(s, c.code, "unrelated", "认不出链接");
  throw new HttpError(400, "认不出这条链接，已经收起");
}

/**
 * 接受一条候选之前：重新打开、整棵列出来、重新认一遍（拿新的 id / token；强弱不再看，人看过了）。
 * 不合格了（过期、没了、东西换了）收起并说原因
 */
async function reopen(s: Subscription, place: Place, parsed: ShareRef, c: SubscriptionCandidate): Promise<Opened> {
  const ref = withPassword(parsed, c.password);
  let listed: { meta: ShareMeta; entries: ListedEntry[] };
  try {
    listed = await openAndList(place.share, ref);
    if (listed.meta.forbidden) throw new ShareGoneError(listed.meta.forbidden);
  } catch (err) {
    if (err instanceof ShareGoneError || accountIssueOf(place.provider, err) === "gone") {
      dropCandidate(s, c.code, "gone", errMsg(err));
      throw new HttpError(400, `分享不可用：${errMsg(err)}`, { code: "SHARE_GONE" }, { cause: err });
    }
    throw driveErrorToHttp(err, "打开分享失败");
  }
  const ev = evaluateShare({ spec: specOf(s), prefs: prefsOf(readAppSettings()), entries: listed.entries, shareTitle: listed.meta.title ?? "", postTitle: c.title });
  if (!ev.ok) {
    dropCandidate(s, c.code, ev.verdict, ev.note);
    throw new HttpError(400, `这条分享现在不合格了：${ev.note || VERDICT_LABEL[ev.verdict]}，已经收起`);
  }
  const cand: PickCandidate = { code: c.code, password: c.password, url: c.url, title: c.title, ...(c.publishedAt ? { publishedAt: c.publishedAt } : {}), ...(c.source ? { source: c.source } : {}) };
  return { cand, ref, meta: listed.meta, group: ev.group };
}

/**
 * 剧集入库以后留下的候选点了「转存」：重新打开、认一遍，把追更没存过的集补进它的位置（追更的快照、用过的链接里都记上）。
 * 订阅还是「已入库」，结果里的个数往上加；剩下的候选重新看一遍还有没有没存过的集。
 * 一集都不用补的（别处已经补上了）收起；补的时候没存成的这条留着，还能再点
 */
async function supplementCandidate(s: Subscription, c: SubscriptionCandidate): Promise<{ subscription: SubscriptionSummary; run?: SubscriptionRun }> {
  const followId = s.result?.followId ?? "";
  const f = s.mediaType === "tv" && followId ? getShareFollow(followId) : null;
  if (!f) {
    dropCandidate(s, c.code, "nothing-new", "订阅已经入库了");
    throw new HttpError(400, s.mediaType === "tv" && followId ? "这条订阅转成的追更已经不在了，这条候选用不上，已经收起" : "这条订阅已经入库了，这条候选用不上，已经收起");
  }
  const home: Place = { ...resolveTarget(f.taskId), subPath: "", fallback: false };
  const parsed = linkAt(home, c.url);
  if (!parsed) {
    dropCandidate(s, c.code, "unrelated", "和追更不在同一家网盘");
    throw new HttpError(400, `这条分享和追更「${f.name}」不在同一家网盘，存不到一处，已经收起`);
  }
  const opened = await reopen(s, home, parsed, c);
  const r = await supplementFrom(s, f.id, opened, false);
  if (r.added.length === 0) {
    if (r.error) throw upstreamError(`补集没成：${r.error}`);
    dropCandidate(s, c.code, "nothing-new", `追更「${f.name}」已经有这几集了`);
    throw new HttpError(400, `这条里的集追更「${f.name}」都已经有了，没有再转存，已经收起`);
  }
  const now = deps.now();
  const latest = getSubscription(s.id) ?? s;
  const result: SubscriptionResult | null = latest.result && {
    ...latest.result,
    files: mergeNames(latest.result.files, r.added.map(baseName)),
    total: latest.result.total + r.added.length,
    generated: latest.result.generated + r.generated,
    supplements: (latest.result.supplements ?? 0) + 1,
  };
  // 有一部分没存成的：这条不算用过，和别的一起重新看还缺哪几集
  const left = leftoversOf(latest, f.id, r.error ? latest.pending : latest.pending.filter((p) => p.code !== c.code), now);
  // 说出补的是哪个文件：连着补两条时两句话不一样，动态里各占一条（一样的话后一条只会更新前一条的时间）
  const which = `${baseName(r.added[0])}${r.added.length > 1 ? " 等" : ""}`;
  const text = `补上了 ${r.added.length} 个文件（${which}）→ ${r.target}，生成 ${r.generated} 个 strm（追更「${f.name}」）${r.error ? `；有没存成的：${r.error}` : ""}`;
  const run: SubscriptionRun = { at: now, text, ...(r.error ? { error: true } : {}) };
  const updated = updateSubscription(s.id, {
    ...(result ? { result } : {}),
    pending: left.keep,
    examined: mergeExamined(left.dropped, latest.examined),
    recent: pushRecent(latest.recent, run),
  });
  log.info(`订阅「${nameOf(s)}」${text}`);
  return { subscription: present(updated ?? latest), run };
}

/**
 * 等人点头的候选：拒绝就记成看过、不再提；接受就重新打开、重新认一遍（拿新的 id / token；强弱不再看，人看过了），
 * 照它入库。不合格了（过期、没了、东西换了）收起并说原因。
 * 剧集入库以后留下的候选（里面还有没存过的集）接受就是补集，见 supplementCandidate
 */
export async function resolveCandidate(
  id: string,
  code: string,
  action: "accept" | "reject",
): Promise<{ subscription: SubscriptionSummary; run?: SubscriptionRun }> {
  const s0 = getSubscription(id);
  if (!s0) throw new HttpError(404, "订阅不存在");
  const c0 = s0.pending.find((p) => p.code === code);
  if (!c0) throw new HttpError(404, "这条候选已经处理过了");
  if (action === "reject") {
    // 入库以后留着的候选说了不是：转成的追更按片名找时也别再提这条分享
    if (s0.status === "done" && s0.result?.followId) dismissFollowLink(s0.result.followId, code);
    return { subscription: present(dropCandidate(s0, code, "rejected")) };
  }
  // 几条候选是一条条点的（Telegram 里四条提示、网页上一排按钮）：前一条还在转存就等它办完再办这一条，不让人回头重点
  for (const until = Date.now() + SUBSCRIBE.ACCEPT_WAIT_MS; checking.has(id) && Date.now() < until; ) await sleep(200);
  if (checking.has(id)) throw new HttpError(409, "正在找，稍后再试");
  checking.add(id);
  try {
    // 等的这段时间里前一条可能已经把它入库了、这条也可能被收起了：按库里现在的算
    const s = getSubscription(id);
    if (!s) throw new HttpError(404, "订阅不存在");
    const c = s.pending.find((p) => p.code === code);
    if (!c) throw new HttpError(404, "这条候选已经处理过了");
    if (s.status === "done") return await supplementCandidate(s, c);
    const { place, parsed } = placeOfCandidate(s, c);
    const out = await ingest(s, place, await reopen(s, place, parsed, c), readAppSettings(), { confirmed: true });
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
