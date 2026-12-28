/**
 * 分享追更的编排层，路由只调这里。
 *
 *   - 建订阅：解析任务和账号，把范围内现有的条目列一遍当快照——当时没勾的东西以后也不会补转存。
 *   - 检查：重新列 → diff（diff.ts）→ 按落点分组转存并生成 strm（复用 share/receive.ts）
 *     → 更新快照、记动态、通知。
 *   - 一条循环每分钟挑到期的订阅顺序跑，条与条之间隔两秒（分享接口打得太密会被封 IP）；
 *     没有开着的订阅时循环自己停，建订阅 / 恢复时再起。
 *   - 状态全在 share_follows 表里，重启接着跑。
 *   - 整理结果（organized）：转存来的文件整理过之后，记下分享里每个目录整理成了什么（作品 / 季 / 集偏移），
 *     以后这个目录来的新文件交给整理时带上提示照着用；整理页又动了这批文件就跟着改，撤销那次整理就退回去。
 *
 *   - 分享建好后不再变的网盘（115，Provider 的 share.frozen）：定时重列同一个链接等不到新集，不列。新集靠新链接续：
 *     人给的链接（previewRelink / applyRelink），或者按片名找到的；一条新链接怎么判断、挑哪些、落到哪在 relink.ts。
 *
 * 网盘的差异全在 DriveProvider 里：订阅不存网盘类型，任务的账号是哪家就按哪家列分享和转存（建订阅时校验同类）。
 */
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type {
  AppSettings,
  FollowLinkRelation,
  FollowLinkVia,
  FollowRelinkPreview,
  OrganizeHint,
  ResourceHit,
  ShareFollow,
  ShareFollowExamined,
  ShareFollowFind,
  ShareFollowLink,
  ShareFollowOrganized,
  ShareFollowPending,
  ShareFollowRun,
  ShareFollowSummary,
  TaskDefinition,
} from "@openstrm/shared";
import { getTask } from "../../db/repositories/tasks.js";
import { readAppSettings } from "../../db/repositories/settings.js";
import {
  countEnabledShareFollows,
  deleteShareFollow,
  findShareFollow,
  getShareFollow,
  insertShareFollow,
  listDueShareFollows,
  listShareFollows,
  listShareFollowSummaries,
  replaceShareFollows,
  toSummary,
  updateShareFollow,
} from "../../db/repositories/share-follows.js";
import { listLeftoverCodes } from "../../db/repositories/subscriptions.js";
import { HttpError } from "../../lib/http-error.js";
import { moduleLogger } from "../../lib/logger.js";
import { createPollingLoop } from "../../lib/polling.js";
import { accountIssueOf, driveErrorToHttp, SHARE_PASSWORD_PROBLEM } from "../drive/errors.js";
import { noteAccountOk, recordAccountIssue } from "../drive/account-health.js";
import { assertSameKind, KIND_LABEL, parseShareRef, providerForTask, withPassword } from "../drive/registry.js";
import { ShareGoneError, type DriveProvider, type ShareEntry, type ShareListPage, type ShareProvider, type ShareRef, type ShareSession, type ShareUpdateSignal, type DriveKind } from "../drive/types.js";
import { ensureSaveDir, fileNamesAt, forcedOrganizeMode, saveSelectionToTask } from "../share/receive.js";
import { effectiveAutoMode } from "../organize/auto.js";
import { taskAutoMode } from "../organize/settings.js";
import { withAfterCopy, type CopyOutcome } from "../copy/service.js";
import { scheduleEmbyRefresh } from "../media-server.js";
import { normalizeSubPath } from "../strm/naming.js";
import { issueFromDrive, notify, type NotifyEvent } from "../notify.js";
import { baseName, diffShareListing, groupByParent, mergeKnown, parentOf, scopeIsWhole, type ListedEntry } from "./diff.js";
import { FollowTooLargeError, LISTING, listAll, toEntry, walk, walkEntries, type Budget, type ShareMeta } from "./listing.js";
import { episodeLabel, knownProgress, planRelink, planSupplement, quickPlan, quickRelation, videosFirst, type FollowTitleSources, type RelinkPlan, type SupplementItem } from "./relink.js";
import { pickCandidates } from "./discover.js";
import { isVideoName } from "../library/search-text.js";
import { keywordFromName } from "../pansou/normalize.js";
import { pansouConn, searchSettled } from "../pansou/search.js";
import type { OrganizedVideo } from "../organize/hints.js";
import { describeFileFailure } from "../download/failure.js";

const log = moduleLogger("follow");

export const FOLLOW = {
  MIN_INTERVAL_MIN: 30,
  DEFAULT_INTERVAL_MIN: 360,
  MAX_INTERVAL_MIN: 7 * 24 * 60,
  /** 递归列目录的上限：整站合集级的分享不该拿追更来盯 */
  MAX_DEPTH: LISTING.MAX_DEPTH,
  MAX_ENTRIES: LISTING.MAX_ENTRIES,
  MAX_REQUESTS: LISTING.MAX_REQUESTS,
  /** 分享接口连续这么多次说"不行"，就当分享没了 */
  EXPIRE_STREAK: 3,
  STALE_DAYS: 60,
  MAX_BACKOFF_MS: 24 * 3600_000,
  TICK_MS: 60_000,
  RECENT_KEEP: 20,
} as const;

const STALE_MS = FOLLOW.STALE_DAYS * 24 * 3600_000;

/* ------------------------------- 依赖注入 ------------------------------- */

/** 网盘那几步走 DriveProvider（测试用 setDriveProviderFactory 换假网盘）；这里只剩通知和时间 */
interface Deps {
  notify: (event: NotifyEvent) => Promise<unknown>;
  now: () => number;
  /** 下次检查时间的抖动，[0,1)；测试钉成 0.5 就没有抖动 */
  random: () => number;
  /** 一轮里两条订阅之间的间隔；按片名找新链接时，看两条候选之间也隔这么久 */
  gapMs: number;
  /** 按片名搜资源（找新链接用）：回归一化过的结果；没配、对面出错都抛 */
  search: (keyword: string, signal?: AbortSignal) => Promise<ResourceHit[]>;
}

const realDeps: Deps = { notify, now: () => Date.now(), random: Math.random, gapMs: 2_000, search: async (keyword, signal) => (await searchSettled(keyword, { signal })).items };

let deps: Deps = { ...realDeps };

/** 仅供测试：换掉通知和时间；传 null 恢复 */
export function setFollowServiceDeps(partial: Partial<Deps> | null): void {
  deps = partial ? { ...realDeps, ...partial } : { ...realDeps };
}

/* ------------------------------- 小工具 ------------------------------- */

const errMsg = (err: unknown): string => (err instanceof Error && err.message ? err.message : String(err));

export function clampInterval(minutes: number | undefined): number {
  const n = Number.isFinite(minutes) ? Math.round(minutes as number) : FOLLOW.DEFAULT_INTERVAL_MIN;
  return Math.min(FOLLOW.MAX_INTERVAL_MIN, Math.max(FOLLOW.MIN_INTERVAL_MIN, n));
}

function normalizeCid(cid: string | number | undefined): string {
  const s = cid == null ? "" : String(cid).trim();
  return s === "" ? "0" : s;
}

function normalizeScope(scope: string[] | undefined): string[] {
  if (!scope || scope.length === 0) return [""];
  const names = [...new Set(scope.map((s) => s.trim()))];
  return names.includes("") ? [""] : names.filter(Boolean);
}

/** 下次检查：间隔按连续失败次数翻倍（封顶一天），再加 ±10% 抖动，几条订阅不会总在同一秒挤到网盘 */
function nextCheckAt(f: Pick<ShareFollow, "intervalMinutes">, streak: number, now: number): number {
  const base = f.intervalMinutes * 60_000;
  const delay = streak > 0 ? Math.min(base * 2 ** Math.min(streak, 5), FOLLOW.MAX_BACKOFF_MS) : base;
  const jitter = 1 + (deps.random() - 0.5) * 0.2;
  return now + Math.round(delay * jitter);
}

/** 记一条动态；同一个错误连着来只更新时间，别把 20 条位置全占了 */
function pushRecent(recent: ShareFollowRun[], run: ShareFollowRun): ShareFollowRun[] {
  const head = recent[0];
  const quietError = run.added.length === 0 && run.skipped.length === 0 && Boolean(run.error);
  if (quietError && head && head.added.length === 0 && head.skipped.length === 0 && head.error === run.error) {
    return [run, ...recent.slice(1)];
  }
  return [run, ...recent].slice(0, FOLLOW.RECENT_KEEP);
}

interface Target {
  task: TaskDefinition;
  provider: DriveProvider;
  share: ShareProvider;
}

function resolveTask(taskId: string): Target {
  const task = getTask(taskId);
  if (!task) throw new HttpError(404, `Task not found: ${taskId}`);
  if (!task.targetPath || !task.strmPrefix) throw new HttpError(400, "所选任务缺少 targetPath 或 strmPrefix 配置");
  const provider = providerForTask(task, "share");
  return { task, provider, share: provider.share! };
}

/** 订阅只存分享码和提取码；网盘类型就是任务账号的类型（建订阅时校验过同类） */
function refOf(f: Pick<ShareFollow, "shareUrl" | "shareCode" | "receiveCode">, provider: DriveProvider): ShareRef {
  return { kind: provider.kind, code: f.shareCode, password: f.receiveCode, url: f.shareUrl };
}

/* ------------------------------- 列分享目录 ------------------------------- */

export interface ScopeListing {
  entries: ListedEntry[];
  /** 范围里已经不在分享里的目录名 */
  missingScopes: string[];
}

/** 把范围内的东西全列出来。范围是整个目录就从 watchCid 递归；否则先列一层找到范围目录再各自递归 */
async function listScope(
  share: ShareProvider,
  session: ShareSession,
  f: Pick<ShareFollow, "watchCid" | "scope">,
  meta?: ShareMeta,
): Promise<ScopeListing> {
  const budget: Budget = { requests: 0 };
  const entries: ListedEntry[] = [];
  if (scopeIsWhole(f.scope)) {
    await walk(share, session, f.watchCid, "", 0, budget, entries, meta);
    return { entries, missingScopes: [] };
  }
  const top = await listAll(share, session, f.watchCid, budget, meta);
  const missingScopes: string[] = [];
  for (const name of f.scope) {
    const hit = top.find((it) => it.isDir && it.name === name);
    if (!hit) {
      missingScopes.push(name);
      continue;
    }
    entries.push(toEntry(hit, ""));
    await walk(share, session, hit.id, name, 1, budget, entries);
  }
  return { entries, missingScopes };
}

/* ------------------------------- 增删改查 ------------------------------- */

export interface CreateFollowInput {
  shareUrl?: string;
  shareCode?: string;
  receiveCode?: string;
  watchCid?: string | number;
  watchPath?: string;
  scope?: string[];
  taskId: string;
  subPath?: string;
  intervalMinutes?: number;
  name?: string;
  libraryId?: string | null;
  /** 按片名找新链接的关键词（订阅转成追更时带过来）；不给是空串（自动取） */
  keyword?: string;
  /** 找新链接：不给按默认（分享不再变、又配了资源搜索的开成 auto）。分享会自己更新的网盘上给了也当 off */
  find?: ShareFollowFind;
  /** 新集整不整理（见 ShareFollow.organize）：转存时勾了「转存后整理」、订阅选了整理的带过来；不给是 null（跟任务） */
  organize?: boolean | null;
  /** 订阅转过来的：订的是哪一季，这一季从第 1 集起都要（见 ShareFollow.fromSeason）；不给是 null */
  fromSeason?: number | null;
}

export async function createFollow(input: CreateFollowInput): Promise<ShareFollowSummary> {
  let shareCode = (input.shareCode ?? "").trim();
  let receiveCode = (input.receiveCode ?? "").trim();
  const parsed = input.shareUrl?.trim() ? parseShareRef(input.shareUrl) : null;
  if (!shareCode && input.shareUrl?.trim()) {
    if (!parsed) throw new HttpError(400, "Invalid share url");
    shareCode = parsed.code;
    if (!receiveCode) receiveCode = parsed.password;
  }
  if (!shareCode) throw new HttpError(400, "shareCode is required");

  const { task, provider, share } = resolveTask(input.taskId);
  // 链接认得出是哪家的就必须和任务账号同类：115 的分享追不进夸克
  if (parsed) assertSameKind(parsed, provider);
  const watchCid = normalizeCid(input.watchCid);
  const existing = findShareFollow(shareCode, watchCid);
  if (existing) throw new HttpError(409, "这个分享目录已经在追更", { data: toSummary(existing) });

  const now = deps.now();
  const sec = Math.floor(now / 1000);
  const scope = normalizeScope(input.scope);
  const watchPath = (input.watchPath ?? "").trim();
  const draft: ShareFollow = {
    id: randomUUID(),
    name: (input.name ?? "").trim() || watchPath || shareCode,
    libraryId: input.libraryId ?? null,
    shareUrl: (input.shareUrl ?? "").trim() || parsed?.url || "",
    shareCode,
    receiveCode,
    watchCid,
    watchPath,
    scope,
    taskId: task.id,
    subPath: normalizeSubPath(input.subPath),
    enabled: true,
    intervalMinutes: clampInterval(input.intervalMinutes),
    status: "idle",
    lastError: "",
    errorStreak: 0,
    lastCheckedAt: now,
    lastChangeAt: null,
    nextCheckAt: 0,
    known: [],
    recent: [],
    organized: [],
    organize: input.organize ?? null,
    sharerId: "",
    keyword: (input.keyword ?? "").trim(),
    // 分享不再变的网盘靠新链接续：配了资源搜索的，新建的订阅默认按片名找（老订阅升级后是关的，见迁移 0031）
    find: !share.frozen ? "off" : (input.find ?? (pansouConn() ? "auto" : "off")),
    links: [],
    examined: [],
    pending: [],
    fromSeason: input.fromSeason ?? null,
    createdAt: sec,
    updatedAt: sec,
  };

  let listing: ScopeListing;
  const meta: ShareMeta = {};
  const ref = refOf(draft, provider);
  try {
    const session = await share.open(ref);
    listing = await listScope(share, session, draft, meta);
  } catch (err) {
    throw driveErrorToHttp(err, "列分享目录失败");
  }
  if (!scopeIsWhole(scope) && listing.missingScopes.length === scope.length) {
    throw new HttpError(400, `在分享里没找到目录：${listing.missingScopes.join("、")}`);
  }
  draft.known = mergeKnown([], listing.entries);
  draft.sharerId = meta.ownerId ?? "";
  draft.links = [{ code: shareCode, password: receiveCode, url: draft.shareUrl || ref.url, title: meta.title ?? "", ownerId: meta.ownerId ?? "", relation: "origin", via: "origin", at: now, added: 0 }];
  draft.nextCheckAt = nextCheckAt(draft, 0, now);
  insertShareFollow(draft);
  log.info(`新建追更「${draft.name}」：${draft.known.length} 项已记为现有，→ ${task.originPath}${draft.subPath ? `/${draft.subPath}` : ""}`);
  startFollowWatcher();
  return present(toSummary(draft));
}

/** 两个转存接口用：转存成功后顺手建订阅，建不成只把原因带回去，不影响这次转存 */
export async function createFollowAfterSave(input: CreateFollowInput): Promise<{ follow?: ShareFollowSummary; followError?: string }> {
  try {
    return { follow: await createFollow(input) };
  } catch (err) {
    log.warn({ err }, "转存后建追更订阅失败");
    return { followError: errMsg(err) };
  }
}

export interface UpdateFollowInput {
  name?: string;
  enabled?: boolean;
  intervalMinutes?: number;
  taskId?: string;
  subPath?: string;
  receiveCode?: string;
  /** 不再沿用整理结果：新文件交给整理时重新识别 */
  clearOrganized?: boolean;
  /** 按片名找新链接的关键词（空串 = 自动取） */
  keyword?: string;
  /** 找新链接：off / auto / ask（只对分享不再变的网盘有意义） */
  find?: ShareFollowFind;
  /** 新集整不整理：null 跟任务、true 整理、false 不整理 */
  organize?: boolean | null;
  /** 订阅续到这条追更时带过来：订的是哪一季（见 ShareFollow.fromSeason）。接口不收，只有订阅那边给 */
  fromSeason?: number | null;
}

export function updateFollow(id: string, input: UpdateFollowInput): ShareFollowSummary {
  const f = getShareFollow(id);
  if (!f) throw new HttpError(404, "追更订阅不存在");
  const now = deps.now();
  const patch: Partial<ShareFollow> = {};
  if (input.name !== undefined) patch.name = input.name.trim() || f.name;
  if (input.taskId !== undefined && input.taskId !== f.taskId) {
    const target = resolveTask(input.taskId);
    // 分享的网盘得和新任务的账号同类：115 的分享码在夸克账号上打不开，换过去只会一路失败到 expired。
    // 旧任务可能已经删了（换任务正是为了这个），类型从分享链接或旧任务记录里拿，两样都没有就不拦
    const oldTask = getTask(f.taskId);
    const kind = parseShareRef(f.shareUrl)?.kind ?? (oldTask?.accountType as DriveKind | undefined);
    if (kind && target.provider.kind !== kind) {
      throw new HttpError(400, `这个订阅盯的是 ${KIND_LABEL[kind]} 的分享，不能换到 ${KIND_LABEL[target.provider.kind]} 账号的任务`);
    }
    patch.taskId = target.task.id;
    // 整理结果里的目录是按旧任务记的
    patch.organized = [];
  }
  if (input.clearOrganized) patch.organized = [];
  // 换任务也留着：这是人对这部剧的意思，和存在哪个任务里无关
  if (input.organize !== undefined) patch.organize = input.organize;
  if (input.fromSeason !== undefined) patch.fromSeason = input.fromSeason;
  if (input.keyword !== undefined) patch.keyword = input.keyword.trim().slice(0, 100);
  // 片名的来源变了（关键词、订阅的名字）：之前因为片名对不上记成「无关」的结论作废，下一轮重看
  if ((patch.keyword !== undefined && patch.keyword !== f.keyword) || (patch.name !== undefined && patch.name !== f.name)) {
    patch.examined = f.examined.filter((x) => x.verdict !== "unrelated");
  }
  const findChanged = input.find !== undefined && input.find !== f.find;
  if (findChanged) {
    // 会自己更新的分享（夸克）用不着找新链接，订阅自己会发现新增：开了也不会找，不能让人（智能体）以为开上了
    if (input.find !== "off") {
      const { provider, share } = resolveTask(patch.taskId ?? f.taskId);
      if (!share.frozen) {
        throw new HttpError(400, `${KIND_LABEL[provider.kind]}的分享会跟着文件夹更新，订阅会自己发现新增，不用找新链接`, { code: "FOLLOW_NOT_FROZEN" });
      }
    }
    patch.find = input.find;
    // 关掉：等着点头的候选不留
    if (input.find === "off") patch.pending = [];
  }
  if (input.subPath !== undefined) patch.subPath = normalizeSubPath(input.subPath);
  if (input.receiveCode !== undefined) patch.receiveCode = input.receiveCode.trim();
  if (input.intervalMinutes !== undefined) {
    patch.intervalMinutes = clampInterval(input.intervalMinutes);
    // 从上次检查算起：把 6 小时改成 1 小时，不该还要等满原来的 6 小时
    patch.nextCheckAt = Math.max(now, (f.lastCheckedAt ?? now) + patch.intervalMinutes * 60_000);
  }
  // 打开「找新链接」：别等满一个间隔，尽快找一次（放在间隔后面：编辑弹框保存时总带着间隔，不能被它盖回去）
  if (findChanged && input.find !== "off" && f.enabled) patch.nextCheckAt = now;
  if (input.enabled !== undefined) {
    patch.enabled = input.enabled;
    // 重新打开：失效 / 停更 / 出错的状态都清掉，尽快检查一次
    if (input.enabled && (!f.enabled || f.status !== "idle")) {
      patch.status = "idle";
      patch.errorStreak = 0;
      patch.lastError = "";
      patch.nextCheckAt = now;
    }
  }
  const updated = updateShareFollow(id, patch);
  if (!updated) throw new HttpError(404, "追更订阅不存在");
  if (updated.enabled) startFollowWatcher();
  return present(toSummary(updated));
}

export function deleteFollow(id: string): void {
  if (checking.has(id)) throw new HttpError(409, "正在检查中，稍后再删");
  if (!deleteShareFollow(id)) throw new HttpError(404, "追更订阅不存在");
}

export interface FollowWatcherStatus {
  running: boolean;
  lastTickAt: number | null;
  lastError: string | null;
  /** 正在检查的订阅 id */
  checking: string[];
}

type Presented = Pick<ShareFollowSummary, "frozen" | "taskOrganize">;

/**
 * 给界面和智能体的订阅带上按任务现算、不落库的两样：
 *   frozen        这条订阅的分享建好后不再变（靠新链接续），按任务的账号算；任务被删了、账号没了的算不出来，当 false；
 *   taskOrganize  任务现在的自动整理（任务没设就是全局的）：organize 是 null（跟任务）时新集照它来。任务没了不带
 */
function present(f: ShareFollowSummary, cache?: Map<string, Presented>, settings?: AppSettings): ShareFollowSummary {
  let extra = cache?.get(f.taskId);
  if (!extra) {
    const task = getTask(f.taskId);
    let frozen: boolean;
    try {
      frozen = task ? providerForTask(task, "share").share?.frozen === true : false;
    } catch {
      frozen = false;
    }
    extra = { frozen, ...(task ? { taskOrganize: taskAutoMode(task, settings ?? readAppSettings()) } : {}) };
    cache?.set(f.taskId, extra);
  }
  return { ...f, ...extra };
}

/** searchConfigured：配了资源搜索（按片名找新链接要它） */
export function listFollows(): { follows: ShareFollowSummary[]; watcher: FollowWatcherStatus; searchConfigured: boolean } {
  const cache = new Map<string, Presented>();
  const settings = readAppSettings();
  return { follows: listShareFollowSummaries().map((f) => present(f, cache, settings)), watcher: getFollowWatcherStatus(), searchConfigured: pansouConn() !== null };
}

/**
 * 这条追更的新集会不会交给整理、按哪种（不看某一组带没带沿用提示：设了「整理」、带着提示的那组会直接执行）。
 * 智能体检查完说「交没交给整理」用
 */
export function followOrganizeMode(f: Pick<ShareFollow, "organize">, task: TaskDefinition, settings: AppSettings = readAppSettings()): "off" | "review" | "auto" {
  if (f.organize === false) return "off";
  return effectiveAutoMode(task, f.organize ? forcedOrganizeMode(task, true, settings) : undefined, settings);
}

/**
 * 这一组新文件交给整理时按什么来（saveSelectionToTask 的 organize）：跟任务的不给；不整理的 false；
 * 整理的这一组全是带着整理沿用提示的文件就直接执行（上次怎么整理人已经确认过），不然至少出待确认清单
 */
function groupOrganize(f: Pick<ShareFollow, "organize">, covered: boolean): boolean | "auto" | undefined {
  if (f.organize === null) return undefined;
  if (!f.organize) return false;
  return covered ? "auto" : true;
}

/* ------------------------------- 检查 ------------------------------- */

const checking = new Set<string>();

/**
 * 正在检查的订阅这一轮已经转存、还没写进快照的条目（相对被盯目录）：一轮好几组时，前一组交给整理的那次可能在这一轮写快照之前
 * 就执行完了，记整理结果（learnFollowOrganized）时要认得出它们。检查结束就清掉
 */
const inFlight = new Map<string, Set<string>>();

export interface CheckResult {
  follow: ShareFollowSummary;
  /** 这次有动静才有；什么都没发生是 null */
  run: ShareFollowRun | null;
  /** 这次的新增交没交给复制队列（任务没开复制、没有新增就不带）：智能体的结果里照实说 */
  copy?: CopyOutcome;
}

/** 检查一条。界面的「立即检查」和循环都走这里；同一条不会并发。signal 是停服务：放手、不算出错，重启后照样到期 */
export async function checkFollow(id: string, signal?: AbortSignal): Promise<CheckResult> {
  const f = getShareFollow(id);
  if (!f) throw new HttpError(404, "追更订阅不存在");
  if (checking.has(id)) throw new HttpError(409, "正在检查中");
  checking.add(id);
  updateShareFollow(id, { status: "checking" });
  try {
    const sink: CheckSink = {};
    const run = await runCheck(f, sink, signal);
    const latest = getShareFollow(id) ?? f;
    return { follow: present(toSummary(latest)), run, ...(sink.copy ? { copy: sink.copy } : {}) };
  } catch (err) {
    if (signal?.aborted && getShareFollow(id)?.status === "checking") updateShareFollow(id, { status: f.status === "checking" ? "idle" : f.status });
    throw err;
  } finally {
    checking.delete(id);
    inFlight.delete(id);
  }
}

type FailKind = "error" | "share";

/** 这轮没能走到对照：记错误、退避；分享接口连续说不行就判失效停掉 */
function settleFailure(f: ShareFollow, error: string, kind: FailKind): ShareFollowRun {
  const now = deps.now();
  const streak = f.errorStreak + 1;
  const run: ShareFollowRun = { at: now, added: [], skipped: [], generated: 0, error };
  const recent = pushRecent(f.recent, run);
  if (kind === "share" && streak >= FOLLOW.EXPIRE_STREAK) {
    updateShareFollow(f.id, { status: "expired", enabled: false, lastError: error, errorStreak: streak, lastCheckedAt: now, recent });
    log.warn(`追更「${f.name}」的分享已失效，停止：${error}`);
    void deps.notify({ type: "follow-expired", id: f.id, name: f.name, reason: error }).catch(() => {});
    return run;
  }
  updateShareFollow(f.id, {
    status: "error",
    lastError: error,
    errorStreak: streak,
    lastCheckedAt: now,
    nextCheckAt: nextCheckAt(f, streak, now),
    recent,
  });
  log.warn(`追更「${f.name}」检查失败（第 ${streak} 次）：${error}`);
  if (streak >= FOLLOW.EXPIRE_STREAK) void deps.notify({ type: "follow-failed", id: f.id, name: f.name, detail: error }).catch(() => {});
  return run;
}

/** 服务端「没更新」信号连续信几次；有更新时的返回还没在真机验证过，信过头就照常列一遍兜底，最坏也就晚这几轮发现 */
const UPDATE_SIGNAL_TRUST = 3;
/** 每个订阅连续凭信号跳过了几轮 */
const signalSkips = new Map<string, number>();

/**
 * 有服务端信号的分享（夸克 inc_update_list）先问一句相对上次转存有没有新增：明确说没有就跳过整棵列目录。
 * 上一轮有转存失败的不问（失败的条目要靠列目录再试）；信号打不通就当不知道，让后面的列目录去报错。
 */
async function serverSaysUnchanged(f: ShareFollow, share: ShareProvider, session: ShareSession, account: string): Promise<boolean> {
  const updates = share.updates;
  if (!updates || f.errorStreak > 0) return false;
  // 信号是「这个账号相对上次转存」的：同一分享在这个账号上还有别的订阅时，上次转存可能是它做的，不信
  if (listShareFollowSummaries().some((o) => o.id !== f.id && o.shareCode === f.shareCode && getTask(o.taskId)?.account === account)) return false;
  const skips = signalSkips.get(f.id) ?? 0;
  if (skips >= UPDATE_SIGNAL_TRUST) return false;
  let signal: ShareUpdateSignal;
  try {
    signal = await updates.check(session);
  } catch {
    return false;
  }
  if (signal !== "none") return false;
  signalSkips.set(f.id, skips + 1);
  return true;
}

/** 这轮没列目录也没变化：只推进时间 */
function settleUnchanged(f: ShareFollow): null {
  const now = deps.now();
  updateShareFollow(f.id, { status: "idle", lastError: "", errorStreak: 0, lastCheckedAt: now, nextCheckAt: nextCheckAt(f, 0, now) });
  log.debug(`追更「${f.name}」服务端说分享没有更新，这轮不列目录`);
  return null;
}

interface TransferOutcome {
  /** 转存成功 / 失败的条目（落到订阅里的路径） */
  received: string[];
  failed: string[];
  errors: string[];
  /** 每组转存完各自登记的复制（在 saveSelectionToTask 里、生成 strm 之前登记，来源写成「追更」） */
  copies: CopyOutcome[];
  generated: number;
}

interface TransferOpts {
  /** 这批条目所在的目录在分享里的 id（都在同一个目录里时给）：夸克转存按它换新的 token */
  parentId?: string;
  /** 这个落点追更自己还没记下整理成什么时，视频带的整理提示（订阅补集：订的是哪一部）。按落点路径（相对任务目录）给 */
  hint?: (path: string) => OrganizeHint;
  /** 复制队列、整理记录里记成哪种来源；不给是追更 */
  trigger?: "follow" | "subscribe";
}

/**
 * 把挑出来的条目按落点分组转存、生成 strm、交给整理和复制：定时检查、换链接、订阅补集共用。
 * added 的路径是落到订阅里的位置（相对被盯目录），id / token 是 ref 那个分享里的；
 * under 是同一口径路径的全部条目：目录项下面有哪些文件靠它知道
 */
async function transferAdded(
  f: ShareFollow,
  target: Target,
  ref: ShareRef,
  added: ListedEntry[],
  under: ListedEntry[],
  settings: AppSettings,
  opts: TransferOpts = {},
): Promise<TransferOutcome> {
  const { task, provider } = target;
  const out: TransferOutcome = { received: [], failed: [], errors: [], copies: [], generated: 0 };
  /** 这一轮为转存建出来的目录：后面的组落在它里面的，交给整理时也交它（前面那组的整理可能已经跑完，留下它这个空壳） */
  const createdInRound: string[] = [];
  for (const group of groupByParent(added)) {
    const subPath = normalizeSubPath(group.parent ? `${f.subPath}/${group.parent}` : f.subPath);
    try {
      // 落点不在了（整理把它挪空删了、被人删了）就一级级建出来：建出来的只装这次的条目，整个交给整理，挪空了跟着删
      const made = await ensureSaveDir(provider, task.originPath, subPath);
      if (made) {
        createdInRound.push(made);
        log.info(`追更「${f.name}」的落点不在了，建了 ${task.originPath}/${made}`);
      }
      const createdDir = createdInRound.find((d) => subPath === d || subPath.startsWith(`${d}/`));
      // 这个目录上次整理成了什么：新文件（不含目录）带着交给整理，照着认、季和集偏移照着套
      const done = f.organized.find((o) => o.dir === group.parent);
      const landed = (i: ListedEntry) => (subPath ? `${subPath}/${baseName(i.path)}` : baseName(i.path));
      // 还没记下的（订阅刚入库、第一批还没整理完就来补集）：用调用方给的提示，只给视频（和订阅入库时一样）
      const organizeHints = done
        ? group.items.filter((i) => !i.isDir).map((i) => hintOf(done, landed(i), f.name))
        : opts.hint
          ? group.items.filter((i) => !i.isDir && isVideoName(baseName(i.path))).map((i) => opts.hint!(landed(i)))
          : [];
      // 这条追更自己的「新集整理」：组里混着新目录的（新一季之类）没有提示，整组按待确认来。
      // 直接执行只给照着上次整理结果来的：调用方给的提示没人确认过，至少出待确认清单
      const organize = groupOrganize(f, Boolean(done) && organizeHints.length > 0 && group.items.every((i) => !i.isDir));
      const r = await saveSelectionToTask({
        task,
        provider,
        ref,
        items: group.items.map((i) => ({ id: i.id, name: baseName(i.path), isDir: i.isDir, token: i.token, ...(opts.parentId ? { parentId: opts.parentId } : {}) })),
        subPath,
        mode: "sync",
        // 复制按任务上的开关，转存完马上登记：网盘监控随后按文件报上来的，被整条目包着就不再单独登记
        copyTrigger: opts.trigger ?? "follow",
        // 交给整理也在这里（每组转存完、strm 生成好就交），整理记录里记成「追更」
        organizeTrigger: opts.trigger ?? "follow",
        ...(createdDir ? { createdDir } : {}),
        ...(organizeHints.length ? { organizeHints } : {}),
        ...(organize !== undefined ? { organize } : {}),
        settings,
      });
      if (r.copy) out.copies.push(r.copy);
      if ("generatedCount" in r) out.generated += r.generatedCount;
      out.received.push(...group.items.map((i) => i.path));
      // 转存一定要登录态：转成了，追更这一处不论哪一步记的都清（列分享不一定要登录态，成了只清列分享那一步记的）
      noteAccountOk(task.account, "follow");
      // 交给整理的那次可能比这一轮写快照还早办完：先记下这一组转存了哪些文件（目录连同里面的）
      const flying = inFlight.get(f.id) ?? new Set<string>();
      for (const i of group.items) {
        if (!i.isDir) flying.add(i.path);
        else for (const e of under) if (!e.isDir && e.path.startsWith(`${i.path}/`)) flying.add(e.path);
      }
      inFlight.set(f.id, flying);
    } catch (err) {
      // 转存成了、strm 没生成好：复制已经登记了，照样算进去
      const copy = err instanceof HttpError ? (err.extra as { copy?: CopyOutcome } | undefined)?.copy : undefined;
      if (copy) out.copies.push(copy);
      out.failed.push(...group.items.map((i) => i.path));
      // 转存本身的错误是网盘那边的原文；落盘（写 strm / 下载附件）的错误给人话和建议
      out.errors.push(`${group.parent || "."}：${describeFileFailure(err, { relPath: group.parent || "", kind: "strm", provider })}`);
      // 转存撞上登录失效 / 风控：记进账号状态（路由那层包成 HttpError 时网盘的原错误在 cause 上）
      const cause = err instanceof HttpError && err.cause !== undefined ? err.cause : err;
      recordAccountIssue(task.account, accountIssueOf(provider, cause), "follow", { message: errMsg(err), source: f.name, step: "receive" });
    }
  }
  return out;
}

/**
 * 分享不再变的订阅到期了：旧链接不列（列了也是原样）。
 *   - 老订阅补上分享者是谁（认「同一个人发的新一期」要它）；
 *   - 开了「找新链接」、又配了资源搜索的：按片名搜一次，挑几条没看过的去看（examineCandidates）；
 *   - 很久没有新增的照旧自动停下。
 */
async function runFrozenCheck(f0: ShareFollow, target: Target, sink: CheckSink, signal?: AbortSignal): Promise<ShareFollowRun | null> {
  let f = dropExpiredPending(await ensureSharer(f0, target), deps.now());
  let run: ShareFollowRun | null = null;
  /** 不算出错、但要人知道的事（拿不出片名）：写在 lastError 里，状态还是正常 */
  let note = "";
  /** 续的时候没转存成的（每条候选一句） */
  let errors: string[] = [];
  if (f.find !== "off" && pansouConn()) {
    const keyword = searchKeywordOf(f);
    if (!keyword) note = "找新链接要一个片名：这条订阅的名字里拿不出来，到追更页给它填上搜索关键词";
    // 先问的：等人点头的攒满了就先不找（不搜、不打开分享）。再找只能把没人看过的候选挤掉，挤掉的下一轮又被找到、又通知一遍
    else if (f.find === "ask" && f.pending.length >= DISCOVER.PENDING_KEEP) note = `等你确认的链接已有 ${DISCOVER.PENDING_KEEP} 条，先不找新的：处理掉几条再接着找`;
    else {
      let hits: ResourceHit[];
      try {
        hits = await deps.search(keyword, signal);
      } catch (err) {
        signal?.throwIfAborted();
        return settleFailure(f, `按片名找新链接时资源搜索出错：${errMsg(err)}`, "error");
      }
      const outcome = await examineCandidates(f, target, hits, sink, signal);
      f = getShareFollow(f.id) ?? f;
      // 连续失败从这一轮开始前的数往上加：前面的候选续的时候已经动过订阅上的计数
      if (outcome.failure) return settleFailure({ ...f, errorStreak: f0.errorStreak }, outcome.failure, "error");
      run = outcome.run;
      errors = outcome.errors;
    }
  }
  const now = deps.now();
  const failed = errors.length > 0;
  // 续的时候有条目没转存成：这一轮算出错，和会自己更新的订阅一个口径（连续失败加一、退避、到第三次通知）。
  // 一轮可能续好几条，settleRelink 是按单条记的——后一条成了会把前一条的错误清掉，两条都不成又各加一次，所以这一轮的结论在这里统一记
  const streak = failed ? f0.errorStreak + 1 : 0;
  const detail = [...new Set(errors)].join("；");
  const lastChange = f.lastChangeAt ?? f.createdAt * 1000;
  const stale = !failed && now - lastChange > STALE_MS;
  updateShareFollow(f.id, {
    ...(failed ? { status: "error", lastError: detail, errorStreak: streak } : { status: stale ? "stale" : "idle", lastError: note, errorStreak: 0 }),
    ...(stale ? { enabled: false } : {}),
    lastCheckedAt: now,
    nextCheckAt: nextCheckAt(f, streak, now),
  });
  if (failed && streak >= FOLLOW.EXPIRE_STREAK) void deps.notify({ type: "follow-failed", id: f.id, name: f.name, detail }).catch(() => {});
  if (stale) {
    log.info(`追更「${f.name}」${FOLLOW.STALE_DAYS} 天没有更新，自动暂停`);
    void deps.notify({ type: "follow-stale", id: f.id, name: f.name, days: FOLLOW.STALE_DAYS }).catch(() => {});
  }
  return run;
}

/* ---- 按片名找新链接 ---- */

const DISCOVER = {
  /** 每轮最多看几条候选：打开一个分享至少一次请求，分享接口打得太密会被封 IP */
  MAX_PER_ROUND: 5,
  /** 看过没用上的分享码留多少条 */
  EXAMINED_KEEP: 500,
  /** 等人点头的候选最多攒几条：攒满了先不找新的，人处理掉几条再接着找（候选不挤、不丢） */
  PENDING_KEEP: 10,
  PENDING_FILES: 20,
} as const;

/** 把这几条等人点头的候选收起、记成失效（分享没了、过了有效期：再点也存不了）。按库里现在的算，回最新的订阅 */
function retirePending(id: string, codes: string[], now: number): ShareFollow | null {
  const latest = getShareFollow(id);
  if (!latest) return null;
  const gone = latest.pending.filter((p) => codes.includes(p.code));
  if (gone.length === 0) return latest;
  return updateShareFollow(id, {
    pending: latest.pending.filter((p) => !codes.includes(p.code)),
    examined: [...gone.map((p) => ({ code: p.code, verdict: "gone" as const, at: now })), ...latest.examined.filter((x) => !codes.includes(x.code))].slice(0, DISCOVER.EXAMINED_KEEP),
  });
}

/**
 * 等人点头的候选里过了有效期的：收起。靠找到时记下的到期时间，不用再打开它。
 * 资源频道常发 15 天有效期的分享（2026-11-29 真机）；不收的话存不了的候选会一直占着位置，攒满了订阅就不找新的了
 */
function dropExpiredPending(f: ShareFollow, now: number): ShareFollow {
  const expired = f.pending.filter((p) => p.expiresAt !== undefined && p.expiresAt <= now).map((p) => p.code);
  if (expired.length === 0) return f;
  log.info(`追更「${f.name}」有 ${expired.length} 条等确认的链接过了有效期，收起了`);
  return retirePending(f.id, expired, now) ?? f;
}

/** 搜什么：订阅上填的；没填从订阅名取（分享码、链接当名字的取不出）；再没有用整理记录里的作品名 */
function searchKeywordOf(f: ShareFollow): string {
  return f.keyword.trim() || keywordFromName(f.name).trim() || f.organized.find((o) => o.title)?.title || "";
}

interface ExamineOutcome {
  /** 这一轮最后一次续上的结果；什么都没续上是 null */
  run: ShareFollowRun | null;
  /** 续的时候有条目没转存成的候选，各自的错误 */
  errors: string[];
  /** 账号的问题（cookie 失效、被风控）：这一轮到此为止，整轮按失败退避 */
  failure?: string;
}

/**
 * 从搜索结果里挑几条没看过的，逐条：打开（一次请求）→ 只凭根目录看一眼关系，别的来源和无关的到此为止 →
 * 像是这部剧的才整棵列出来、做计划 → 有没见过的集就续上（find 是 ask 的记成待确认、发通知）。
 * 看过的连同结论记在订阅上：分享不再变，同一个码不看第二次（结论依据的东西变了才作废：分享者换了见 examinedForSharer，
 * 关键词、订阅名改了见 updateFollow）。一时没连上的不记，下一轮再来。
 * 先问的：等人点头的最多攒 PENDING_KEEP 条，补满就停——候选不挤、不丢，也就不会被重复找到、重复通知
 */
async function examineCandidates(f0: ShareFollow, target: Target, hits: ResourceHit[], sink: CheckSink, signal?: AbortSignal): Promise<ExamineOutcome> {
  const { share, provider } = target;
  let f = f0;
  // 订阅入库以后留着问人的那几条分享（里面有没存过的集）：这条追更也是「找到先问」的就不再提——同一条分享不问两遍，
  // 人在订阅那边点了「转存」就是补到这条追更上。「找到就续上」的照续：续上以后订阅那边的候选自己收起（subscribe 的 leftoversOf）
  const asked = f.find === "ask" ? listLeftoverCodes(f.id) : [];
  const seen = new Set([f.shareCode, ...f.links.map((l) => l.code), ...f.examined.map((x) => x.code), ...f.pending.map((x) => x.code), ...asked]);
  const candidates = pickCandidates({
    hits,
    kind: provider.kind,
    seen,
    lastCode: f.links[0]?.code ?? f.shareCode,
    ...knownProgress(f.known, titleSourcesOf(f), f.fromSeason),
    limit: DISCOVER.MAX_PER_ROUND,
  });
  const out: ExamineOutcome = { run: null, errors: [] };
  const verdicts: ShareFollowExamined[] = [];
  const found: ShareFollowPending[] = [];
  const copies: CopyOutcome[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    // 先问的：补满就停，剩下的下一轮再说
    if (f.find === "ask" && f0.pending.length + found.length >= DISCOVER.PENDING_KEEP) break;
    signal?.throwIfAborted();
    if (i > 0 && deps.gapMs > 0) await sleep(deps.gapMs, undefined, { signal });
    const now = deps.now();
    // 别的来源的记下是谁发的：订阅的分享者后来换成这个人，结论作废（examinedForSharer）
    const verdict = (v: ShareFollowExamined["verdict"], ownerId?: string) =>
      verdicts.push({ code: c.code, verdict: v, at: now, ...(v === "other-source" && ownerId ? { ownerId } : {}) });
    const parsed = share.parseLink(c.url) ?? parseShareRef(c.url);
    if (!parsed || parsed.kind !== provider.kind) {
      verdict("unrelated");
      continue;
    }
    const ref = withPassword(parsed, c.password);
    let ins: Inspected;
    try {
      const opened = await openLink(share, ref);
      // 真列过分享根目录了：之前列分享撞上的登录失效清掉（转存那一步撞上的不清）
      noteAccountOk(provider.account.name, "follow", { step: "list" });
      // 过了有效期的分享还列得出来，但已经存不了了：和打不开的一样记成失效，不往下看
      if (opened.meta.forbidden) throw new ShareGoneError(opened.meta.forbidden);
      const quick = quickRelation({
        known: f.known,
        sharerId: f.sharerId,
        sources: titleSourcesOf(f),
        link: { ownerId: opened.meta.ownerId, title: opened.meta.title ?? "", hintTitle: c.title },
        rootEntries: opened.root.filter((e) => !e.name.includes("/")).map((e) => toEntry(e, "")),
        watchId: watchIdOf(f),
      });
      if (quick === "other-source" || quick === "unrelated") {
        verdict(quick, opened.meta.ownerId);
        continue;
      }
      // 按片名找到的链接不回头补：没人看过预览，订阅开始之前的集不要（订在单集分享上的订阅，分享者以前发的整包不能整个搬进来）
      ins = await inspectLink(f, target, ref, { hintTitle: c.title, opened, noBackfill: true });
    } catch (err) {
      if (err instanceof FollowTooLargeError) {
        verdict("too-large");
        continue;
      }
      // 和失败分类器同一份判断（结构化的登录码、接口文案兜底都算上）
      const issue = accountIssueOf(provider, err);
      if (issue === "auth" || issue === "blocked") {
        void deps
          .notify({ type: "account-alert", account: provider.account.name, reason: errMsg(err), source: `追更 ${f.name}`, issue: issueFromDrive(issue) })
          .catch(() => {});
        recordAccountIssue(provider.account.name, issue, "follow", { message: errMsg(err), source: f.name, step: "list" });
        out.failure = errMsg(err);
        break;
      }
      if (issue === "gone") verdict(SHARE_PASSWORD_PROBLEM.test(errMsg(err)) ? "locked" : "gone");
      else log.debug({ err, code: c.code }, `追更「${f.name}」看候选链接时没连上，这一轮先不看它`);
      continue;
    }
    const { plan } = ins;
    if (plan.relation === "other-source" || plan.relation === "unrelated") {
      verdict(plan.relation, ins.meta.ownerId);
      continue;
    }
    // 要有新的视频才算新一期：只多了几张图、几个 nfo 的（真机：同一个文件夹更早的快照里比现在多两张图）不转存，也不拿去问人
    if (![...plan.added, ...plan.covered].some((e) => !e.isDir && isVideoName(baseName(e.path)))) {
      verdict(plan.skipped.older ? "older" : "nothing-new");
      continue;
    }
    if (f.find === "ask") {
      found.push({
        code: c.code,
        password: ref.password,
        url: ref.url,
        title: c.title || ins.meta.title || "",
        relation: plan.relation,
        ownerId: ins.meta.ownerId ?? "",
        ...(c.publishedAt ? { publishedAt: c.publishedAt } : {}),
        ...(c.source ? { source: c.source } : {}),
        files: videosFirst(plan.added, (e) => e.path)
          .slice(0, DISCOVER.PENDING_FILES)
          .map((e) => baseName(e.path)),
        total: plan.added.length,
        at: now,
        ...(ins.meta.expiresAt ? { expiresAt: ins.meta.expiresAt } : {}),
      });
      continue;
    }
    const settled = await settleRelink(f, target, ins, "search");
    if (settled.run) out.run = mergeRuns(out.run, settled.run);
    if (settled.run?.error) out.errors.push(settled.run.error);
    if (settled.copy) copies.push(settled.copy);
    // 续上之后订阅见过的东西变了：后面的候选照新的算
    f = getShareFollow(f.id) ?? f;
  }
  if (verdicts.length || found.length) {
    const latest = getShareFollow(f.id) ?? f;
    updateShareFollow(f.id, {
      examined: [...verdicts, ...latest.examined].slice(0, DISCOVER.EXAMINED_KEEP),
      pending: [...found, ...latest.pending],
    });
  }
  for (const p of found) {
    log.info(`追更「${f.name}」找到一条像是新一期的链接 ${p.code}（${p.total} 个没见过的），等人确认`);
    void deps
      .notify({ type: "follow-candidate", id: f.id, name: f.name, code: p.code, title: p.title, relation: p.relation, total: p.total, files: p.files.slice(0, 8), ...(p.source ? { source: p.source } : {}) })
      .catch(() => {});
  }
  const copy = mergeCopyOutcomes(copies);
  if (copy) sink.copy = copy;
  return out;
}

/** runCheck 顺带交回的、不进订阅记录的东西 */
interface CheckSink {
  copy?: CopyOutcome;
}

/**
 * 一轮里续了好几条链接：回给调用方（「立即找一次」的提示、智能体）的是这一轮合起来的。
 * 只回最后一条的话，续了 5 集会说成「新增 1 个」，前一条没转存成的也会被后一条盖掉。
 * 订阅的动态里还是一条链接一条（settleRelink 各记各的），这里不动它
 */
function mergeRuns(sum: ShareFollowRun | null, run: ShareFollowRun): ShareFollowRun {
  if (!sum) return run;
  const error = [...new Set([sum.error, run.error].filter((e): e is string => Boolean(e)))].join("；");
  return {
    at: run.at,
    added: [...sum.added, ...run.added],
    skipped: [...sum.skipped, ...run.skipped],
    generated: sum.generated + run.generated,
    ...(error ? { error } : {}),
  };
}

async function runCheck(f: ShareFollow, sink: CheckSink, signal?: AbortSignal): Promise<ShareFollowRun | null> {
  let target: Target;
  try {
    target = resolveTask(f.taskId);
  } catch (err) {
    return settleFailure(f, err instanceof HttpError && err.status === 404 ? `同步任务 ${f.taskId} 已不存在` : errMsg(err), "error");
  }
  const { task, provider, share } = target;
  // 分享建好后不再变（115）：重列同一个链接等不到新集。新集靠新链接续（人给的、按片名找到的）
  if (share.frozen) return runFrozenCheck(f, target, sink, signal);
  const ref = refOf(f, provider);

  let listing: ScopeListing;
  try {
    const session = await share.open(ref);
    if (await serverSaysUnchanged(f, share, session, task.account)) return settleUnchanged(f);
    listing = await listScope(share, session, f);
    // 列到分享了：之前列分享撞上的登录失效清掉。出过错之后 serverSaysUnchanged 一律回 false，下一轮一定走到这里
    noteAccountOk(task.account, "follow", { step: "list" });
    signalSkips.delete(f.id);
  } catch (err) {
    const msg = errMsg(err);
    const issue = accountIssueOf(provider, err);
    // cookie 失效 / 被风控是账号的问题，不该把订阅停掉：走账号告警，普通退避
    if (issue === "auth" || issue === "blocked") {
      void deps
        .notify({ type: "account-alert", account: provider.account.name, reason: msg, source: `追更 ${f.name}`, issue: issueFromDrive(issue) })
        .catch(() => {});
      recordAccountIssue(provider.account.name, issue, "follow", { message: msg, source: f.name, step: "list" });
      return settleFailure(f, msg, "error");
    }
    if (issue === "gone") return settleFailure(f, `分享不可用：${msg}`, "share");
    return settleFailure(f, msg, "error");
  }

  const now = deps.now();
  const diff = diffShareListing(f.known, listing.entries);
  const { received, failed, errors, copies, generated } = await transferAdded(f, target, ref, diff.added, listing.entries, readAppSettings());

  const skipped = [
    ...diff.replaced.map((e) => `${e.path}：分享里的文件被替换了，网盘里的那份没动`),
    ...diff.moved.map((e) => `${e.path}：改名或搬家，同样的文件已经有了，没有重复转存`),
    ...listing.missingScopes.map((n) => `${n}：范围目录已不在分享里`),
  ];
  const streak = errors.length ? f.errorStreak + 1 : 0;
  const patch: Partial<ShareFollow> = {
    known: mergeKnown(f.known, listing.entries, failed),
    status: errors.length ? "error" : "idle",
    lastError: errors.join("；"),
    errorStreak: streak,
    lastCheckedAt: now,
    nextCheckAt: nextCheckAt(f, streak, now),
  };
  const run: ShareFollowRun | null =
    received.length || skipped.length || errors.length
      ? { at: now, added: received, skipped, generated, ...(errors.length ? { error: errors.join("；") } : {}) }
      : null;
  if (run) patch.recent = pushRecent(f.recent, run);
  if (received.length) patch.lastChangeAt = now;

  // 很久没新东西：自动停下，省得一直打接口；通知一次，用户想继续再手动开
  const lastChange = received.length ? now : (f.lastChangeAt ?? f.createdAt * 1000);
  const stale = !received.length && !errors.length && now - lastChange > STALE_MS;
  if (stale) {
    patch.status = "stale";
    patch.enabled = false;
  }
  updateShareFollow(f.id, patch);

  const target2 = `${task.originPath}${f.subPath ? `/${f.subPath}` : ""}`;
  if (received.length) {
    log.info(`追更「${f.name}」新增 ${received.length} 项 → ${target2}，生成 ${generated} 个 strm`);
    if (generated > 0) scheduleEmbyRefresh();
    void deps.notify({ type: "follow-added", name: f.name, added: received.map(baseName), generated, target: target2 }).catch(() => {});
  }
  const copy = mergeCopyOutcomes(copies);
  if (copy) sink.copy = copy;
  if (errors.length) {
    log.warn(`追更「${f.name}」有条目转存失败：${errors.join("；")}`);
    if (streak >= FOLLOW.EXPIRE_STREAK) void deps.notify({ type: "follow-failed", id: f.id, name: f.name, detail: errors.join("；") }).catch(() => {});
  }
  if (stale) {
    log.info(`追更「${f.name}」${FOLLOW.STALE_DAYS} 天没有更新，自动暂停`);
    void deps.notify({ type: "follow-stale", id: f.id, name: f.name, days: FOLLOW.STALE_DAYS }).catch(() => {});
  }
  return run;
}

/** 追更一轮按目录分组转存、各组各自登记复制：合成一份回给调用方（条数相加，去向取第一组不是「不动」的——同一个任务本来就一样） */
function mergeCopyOutcomes(list: CopyOutcome[]): CopyOutcome | undefined {
  if (list.length === 0) return undefined;
  const queued = list.reduce((n, c) => n + c.queued, 0);
  const reason = queued === 0 ? list.find((c) => c.reason)?.reason : undefined;
  return {
    queued,
    dstDir: list.find((c) => c.dstDir)?.dstDir ?? null,
    ...withAfterCopy(list.find((c) => c.afterCopy !== "keep")?.afterCopy ?? "keep"),
    ...(reason ? { reason } : {}),
  };
}

/* ------------------------------- 换链接（分享不再变的网盘） ------------------------------- */

/** 订阅上留几条用过的链接 */
const LINKS_KEEP = 30;
/** 预览 / 结果里最多回几条 */
const RELINK_ITEMS = 200;

const sharerKnown = (id: string): boolean => id !== "" && id !== "-";
const linkUsed = (f: ShareFollow, code: string): boolean => f.shareCode === code || f.links.some((l) => l.code === code);
/** 订阅盯的那个目录自己的 id；盯分享根的没有 */
const watchIdOf = (f: Pick<ShareFollow, "watchCid">): string | undefined => (f.watchCid !== "0" ? f.watchCid : undefined);

/**
 * 订阅的分享者定下来 / 换了之后（人手动续了别人的链接、老订阅补上了分享者），看过的结论里哪些还作数：
 * 这个人之前被记成「别的来源」的链接现在是「同一个分享者」了，结论作废、下一轮重看；别人的不动
 */
function examinedForSharer(examined: ShareFollowExamined[], sharerId: string): ShareFollowExamined[] {
  return sharerKnown(sharerId) ? examined.filter((x) => !(x.verdict === "other-source" && x.ownerId === sharerId)) : examined;
}

/** 订阅的片名从哪来：关键词、整理记录里的作品名是干净的片名；订阅名、被盯目录、用过的链接的标题要解析 */
function titleSourcesOf(f: ShareFollow): FollowTitleSources {
  return {
    titles: [f.keyword, ...f.organized.flatMap((o) => [o.title, ...o.titles])].filter(Boolean),
    names: [keywordFromName(f.name), baseName(f.watchPath), ...f.links.map((l) => l.title)].filter(Boolean),
  };
}

/**
 * 老订阅（迁移 0031 之前建的）不知道分享者是谁：对原链接打一次请求补上。原链接已经没了的记成 `-`，不再问；
 * 一时没连上的留着空，下次再试
 */
async function ensureSharer(f: ShareFollow, target: Target): Promise<ShareFollow> {
  if (f.sharerId !== "") return f;
  let sharerId: string;
  try {
    const session = await target.share.open(refOf(f, target.provider));
    sharerId = (await target.share.list(session, "0")).ownerId ?? "-";
  } catch (err) {
    if (target.provider.classifyError(err) !== "gone") return f;
    sharerId = "-";
  }
  // 看过的结论按库里现在的算：问原链接的这段时间里订阅可能被别处动过
  const latest = getShareFollow(f.id) ?? f;
  return updateShareFollow(f.id, { sharerId, examined: examinedForSharer(latest.examined, sharerId) }) ?? f;
}

interface Inspected {
  ref: ShareRef;
  meta: ShareMeta;
  plan: RelinkPlan;
}

/** 打开了、根目录列出来了的一条链接 */
interface Opened {
  session: ShareSession;
  budget: Budget;
  meta: ShareMeta;
  root: ShareEntry[];
}

async function openLink(share: ShareProvider, ref: ShareRef): Promise<Opened> {
  const session = await share.open(ref);
  const budget: Budget = { requests: 0 };
  const meta: ShareMeta = {};
  return { session, budget, meta, root: await listAll(share, session, "0", budget, meta) };
}

/**
 * 把一条新链接看一遍、对这条订阅做计划。从哪里往下列：
 *   - 调用方已经进到某个目录里了（分享弹框里点的）：就从那里；
 *   - 根下有订阅见过的条目（或者就是被盯的那个目录）：从根；
 *   - 都没有、根下又有目录（被盯的目录可能在更里面）：拿被盯目录的 id 去新链接里列一次，列得出来就是同一个文件夹，从它开始；
 *   - 再不行从根（只装新一集的分享、换了文件夹重发的）。
 */
async function inspectLink(
  f: ShareFollow,
  target: Target,
  ref: ShareRef,
  opts: { dirId?: string; hintTitle?: string; opened?: Opened; /** 不回头补订阅之前的集（按片名找到的链接）：见 RelinkInput.noBackfill */ noBackfill?: boolean },
): Promise<Inspected> {
  const { share } = target;
  const entries: ListedEntry[] = [];
  let rootIsWatched: boolean;
  let meta: ShareMeta;
  const start = normalizeCid(opts.dirId);
  if (start !== "0") {
    const session = await share.open(ref);
    rootIsWatched = start === f.watchCid;
    meta = {};
    await walk(share, session, start, "", 0, { requests: 0 }, entries, meta);
  } else {
    // 根目录已经列过的（按片名找时先看了一眼）不再列一次
    const { session, budget, root, meta: rootMeta } = opts.opened ?? (await openLink(share, ref));
    meta = rootMeta;
    const seen = new Set([f.watchCid, ...f.known.map((e) => e.id)].filter((id) => id && id !== "0"));
    const mayNest = f.watchCid !== "0" && root.some((e) => e.isDir) && !root.some((e) => seen.has(String(e.id)));
    const probe = mayNest ? await listAll(share, session, f.watchCid, budget, meta) : [];
    rootIsWatched = probe.length > 0;
    await walkEntries(share, session, rootIsWatched ? probe : root, "", 0, budget, entries, meta);
  }
  // 列得出来、但已经存不了了（过了有效期）：别给人一份存不进去的预览，照分享没了报
  if (meta.forbidden) throw new ShareGoneError(meta.forbidden);
  const plan = planRelink({
    known: f.known,
    scope: f.scope,
    sharerId: f.sharerId,
    sources: titleSourcesOf(f),
    link: { ownerId: meta.ownerId, title: meta.title ?? "", hintTitle: opts.hintTitle },
    entries,
    rootIsWatched,
    watchId: watchIdOf(f),
    ...(opts.noBackfill ? { noBackfill: true, fromSeason: f.fromSeason } : {}),
  });
  return { ref, meta, plan };
}

/** inspectLink + 把网盘的错误翻成 HTTP 的；分享太大的给一条能照着做的出路 */
async function inspect(f: ShareFollow, target: Target, ref: ShareRef, opts: { dirId?: string; hintTitle?: string; noBackfill?: boolean }): Promise<Inspected> {
  try {
    return await inspectLink(f, target, ref, opts);
  } catch (err) {
    if (err instanceof FollowTooLargeError) {
      throw new HttpError(400, `${err.message}。打开这个分享，进到这部剧的目录里，再从那里续到这条追更`, { code: "LINK_TOO_LARGE" }, { cause: err });
    }
    throw driveErrorToHttp(err, "读取新链接失败");
  }
}

function relinkTarget(id: string, link: string): { f: ShareFollow; target: Target; ref: ShareRef } {
  const f = getShareFollow(id);
  if (!f) throw new HttpError(404, "追更订阅不存在");
  const target = resolveTask(f.taskId);
  if (!target.share.frozen) {
    throw new HttpError(400, `${KIND_LABEL[target.provider.kind]}的分享会跟着文件夹更新，订阅会自己发现新增，不用换链接`, { code: "FOLLOW_NOT_FROZEN" });
  }
  const text = link.trim();
  const parsed = parseShareRef(text);
  if (parsed) assertSameKind(parsed, target.provider);
  const ref = target.share.parseLink(text) ?? parsed;
  if (!ref) throw new HttpError(400, `认不出这个链接：要一个${KIND_LABEL[target.provider.kind]}的分享链接`, { code: "INVALID_SHARE_LINK" });
  // 链接没带提取码、而这个分享码订阅上记着（等人点头的候选、用过的链接）：用记着的。给智能体看的链接是去掉提取码的
  const remembered = ref.password ? undefined : (f.pending.find((x) => x.code === ref.code) ?? f.links.find((l) => l.code === ref.code));
  return { f, target, ref: remembered?.password ? withPassword(ref, remembered.password) : ref };
}

function toPreview(f: ShareFollow, task: TaskDefinition, ins: Inspected, used: boolean): FollowRelinkPreview {
  const { plan, ref, meta } = ins;
  const base = `${task.originPath}${f.subPath ? `/${f.subPath}` : ""}`;
  return {
    url: ref.url,
    code: ref.code,
    title: meta.title ?? "",
    base,
    relation: plan.relation,
    evidence: plan.evidence,
    items: plan.added.slice(0, RELINK_ITEMS).map((e) => {
      const ep = plan.episodes.get(e.path);
      return { path: e.path, isDir: e.isDir, ...(e.size != null ? { size: e.size } : {}), ...(ep ? { episode: episodeLabel(ep) } : {}) };
    }),
    total: plan.added.length,
    targets: [...new Set(plan.added.map((e) => (parentOf(e.path) ? `${base}/${parentOf(e.path)}` : base)))],
    skipped: plan.skipped,
    ...(used ? { used: true } : {}),
  };
}

export interface RelinkOptions {
  /** 从新链接里的哪个目录看起；不给从根 */
  dirId?: string;
  /** 搜到这条链接的帖子标题：文件名和分享标题里都没有片名时靠它 */
  hintTitle?: string;
}

/** 一条新链接对这条订阅意味着什么：是什么关系、会转存哪些、存到哪、跳过了什么。只读 */
export async function previewRelink(id: string, link: string, opts: RelinkOptions = {}): Promise<FollowRelinkPreview> {
  const { f: f0, target, ref } = relinkTarget(id, link);
  const f = await ensureSharer(f0, target);
  return toPreview(f, target.task, await inspect(f, target, ref, opts), linkUsed(f, ref.code));
}

export interface RelinkResult {
  follow: ShareFollowSummary;
  preview: FollowRelinkPreview;
  copy?: CopyOutcome;
}

/**
 * 把一条新链接续到订阅上：只转存没见过的，落到原来的位置；之后生成 strm、交给整理、复制、通知和定时检查一样。
 * allow：只在这几种关系下才做（令牌只许证据确定的；人在界面上确认过的不限）。片名对不上的谁都不做
 */
export async function applyRelink(id: string, link: string, opts: RelinkOptions & { via: FollowLinkVia; allow?: FollowLinkRelation[] }): Promise<RelinkResult> {
  const { f: f0, target, ref } = relinkTarget(id, link);
  if (checking.has(id)) throw new HttpError(409, "这条订阅正在检查，稍后再试");
  checking.add(id);
  try {
    const f = await ensureSharer(f0, target);
    if (linkUsed(f, ref.code)) throw new HttpError(409, "这条链接已经续过这条订阅了", { code: "LINK_USED" });
    // 搜到的候选点了接受：和提出来时一个口径，不回头补
    const ins = await inspect(f, target, ref, { dirId: opts.dirId, hintTitle: opts.hintTitle, noBackfill: opts.via === "search" });
    const preview = toPreview(f, target.task, ins, false);
    if (ins.plan.relation === "unrelated") throw new HttpError(400, `${ins.plan.evidence}，没有转存`, { code: "LINK_UNRELATED" });
    if (opts.allow && !opts.allow.includes(ins.plan.relation)) {
      throw new HttpError(403, `${ins.plan.evidence}。这种情况要人在追更页上看过预览再确认`, { code: "LINK_NEEDS_CONFIRM", relation: ins.plan.relation });
    }
    const { run, copy } = await settleRelink(f, target, ins, opts.via);
    return { follow: present(toSummary(getShareFollow(id) ?? f)), preview: { ...preview, ...(run ? { run } : {}) }, ...(copy ? { copy } : {}) };
  } finally {
    checking.delete(id);
    inFlight.delete(id);
  }
}

/** 转存计划里的条目，然后记账：快照、链接历史、分享者、动态、通知 */
async function settleRelink(f: ShareFollow, target: Target, ins: Inspected, via: FollowLinkVia): Promise<{ run: ShareFollowRun | null; copy?: CopyOutcome }> {
  const { plan, ref, meta } = ins;
  const { task } = target;
  const now = deps.now();
  const all = [...plan.added, ...plan.covered];
  const out: TransferOutcome = plan.added.length
    ? await transferAdded(f, target, ref, plan.added, all, readAppSettings())
    : { received: [], failed: [], errors: [], copies: [], generated: 0 };
  const { received, failed, errors, generated } = out;
  // 动态和通知里先说视频：前几个名字就看得出续上了哪几集
  const shown = videosFirst(received, (p) => p);
  const skipped = [
    ...(plan.skipped.versions ? [`${plan.skipped.versions} 个见过的集换了版本，没有再转存`] : []),
    ...plan.skipped.unknown.map((n) => `${n}：认不出是哪一集，没有转存`),
    ...(plan.skipped.otherTitles ? [`${plan.skipped.otherTitles} 个文件写着别的片名，没有转存`] : []),
    ...(plan.skipped.older ? [`${plan.skipped.older} 个订阅开始之前的集没有转存（要补的话用「换链接」贴这条链接）`] : []),
  ];
  const run: ShareFollowRun | null =
    received.length || errors.length || skipped.length ? { at: now, added: shown, skipped, generated, ...(errors.length ? { error: errors.join("；") } : {}) } : null;
  // 有没转存成的就不算用过：这条链接还能再续一次（分享不变，成了的已经在快照里，下次只剩没成的）
  const used: ShareFollowLink[] =
    failed.length === 0
      ? [{ code: ref.code, password: ref.password, url: ref.url, title: meta.title ?? "", ownerId: meta.ownerId ?? "", relation: plan.relation, via, at: now, added: received.length }]
      : [];
  // 因为分享失效、很久没更新停掉的订阅，续上了新集就接着追；人手动暂停的不动
  const revive = !f.enabled && (f.status === "stale" || f.status === "expired") && received.length > 0;
  // 分享者跟着链接走：续上了东西的换成这条链接的；原来不知道是谁的，认上了也记下
  const sharerId = meta.ownerId && (received.length > 0 || !sharerKnown(f.sharerId)) ? meta.ownerId : f.sharerId;
  // 转存的这段时间里订阅可能被别处动过（人在界面上拒了另一条候选）：这几样列表按库里现在的算，别拿转存前读的盖回去
  const latest = getShareFollow(f.id) ?? f;
  const patch: Partial<ShareFollow> = {
    known: mergeKnown(f.known, all, failed),
    links: [...used, ...latest.links.filter((l) => l.code !== ref.code)].slice(0, LINKS_KEEP),
    examined: examinedForSharer(latest.examined.filter((x) => x.code !== ref.code), sharerId),
    pending: latest.pending.filter((x) => x.code !== ref.code),
    sharerId,
    status: errors.length ? "error" : revive || f.status === "error" ? "idle" : f.status,
    lastError: errors.join("；"),
    errorStreak: errors.length ? f.errorStreak + 1 : 0,
    ...(run ? { recent: pushRecent(latest.recent, run) } : {}),
    ...(received.length ? { lastChangeAt: now } : {}),
    ...(revive ? { enabled: true, nextCheckAt: nextCheckAt(f, 0, now) } : {}),
  };
  updateShareFollow(f.id, patch);
  if (revive) startFollowWatcher();

  const where = `${task.originPath}${f.subPath ? `/${f.subPath}` : ""}`;
  if (received.length) {
    log.info(`追更「${f.name}」从新链接 ${ref.code} 续上 ${received.length} 项 → ${where}，生成 ${generated} 个 strm`);
    if (generated > 0) scheduleEmbyRefresh();
    void deps.notify({ type: "follow-added", name: f.name, added: shown.map(baseName), generated, target: where, link: meta.title || ref.code }).catch(() => {});
  }
  if (errors.length) log.warn(`追更「${f.name}」从新链接 ${ref.code} 续的时候有条目转存失败：${errors.join("；")}`);
  const copy = mergeCopyOutcomes(out.copies);
  return { run, ...(copy ? { copy } : {}) };
}

/**
 * 找到了、等人点头的候选：接受就照它续上（和人给链接一样，只是来路记成「搜到的」），拒绝就记成看过、不再提。
 * allow 同 applyRelink
 */
export async function resolvePending(
  id: string,
  code: string,
  action: "accept" | "reject",
  opts: { allow?: FollowLinkRelation[] } = {},
): Promise<{ follow: ShareFollowSummary; preview?: FollowRelinkPreview; copy?: CopyOutcome }> {
  const f = getShareFollow(id);
  if (!f) throw new HttpError(404, "追更订阅不存在");
  const hit = f.pending.find((x) => x.code === code);
  if (!hit) throw new HttpError(404, "这个候选已经不在了（已经处理过）", { code: "PENDING_NOT_FOUND" });
  if (action === "accept") {
    try {
      return await applyRelink(id, hit.url, { via: "search", hintTitle: hit.title, ...(opts.allow ? { allow: opts.allow } : {}) });
    } catch (err) {
      // 等着点头的这段时间里分享没了（取消了、过了有效期）：再点也存不了，收起、记成失效。提取码的问题不算，那种分享还在
      const extra = err instanceof HttpError ? (err.extra as { code?: string; reason?: string } | undefined) : undefined;
      if (extra?.code === "SHARE_GONE" && extra.reason !== "password") retirePending(id, [code], deps.now());
      throw err;
    }
  }
  const updated = updateShareFollow(id, {
    pending: f.pending.filter((x) => x.code !== code),
    examined: [{ code, verdict: "rejected" as const, at: deps.now() }, ...f.examined.filter((x) => x.code !== code)].slice(0, DISCOVER.EXAMINED_KEEP),
  });
  return { follow: present(toSummary(updated ?? f)) };
}

/* ------------------------------- 订阅补集 ------------------------------- */

export interface FollowSupplement {
  ref: ShareRef;
  /** 那条分享的标题、分享者（列目录时顺路拿到的） */
  meta: ShareMeta;
  /** 这组文件所在的目录在那条分享里的 id：夸克转存按它换新的 token */
  dirId: string;
  /** 订阅订的那一季：文件名没写季的当成它 */
  season: number;
  /** 订阅认过的文件：是这部剧、这一季，版本挑好了 */
  items: SupplementItem[];
  /** 交给整理时带的提示（订的是哪一部）：这条追更自己还没记下整理结果时用 */
  hint?: (path: string) => OrganizeHint;
  /** 不发追更的「新增」通知：订阅入库的那条通知里一起说了 */
  quiet?: boolean;
}

export interface FollowSupplementResult {
  /** 转存成了的（落到订阅里的路径，视频在前）；没有没见过的集是空的 */
  added: string[];
  generated: number;
  /** 这条追更见过、没再存的集数 */
  seen: number;
  /** 存到哪（完整的网盘路径） */
  target: string;
  /** 有没转存成的：原因 */
  error?: string;
  copy?: CopyOutcome;
}

/** 补集时这条追更正在检查（按片名找一轮要搜、要开几条分享）：最多等这么久，等不到再说忙 */
const SUPPLEMENT_WAIT_MS = 120_000;

/** 等这条追更手上的检查办完；到点还没完就不等了 */
async function whenFree(id: string, maxMs: number): Promise<void> {
  for (const until = Date.now() + maxMs; checking.has(id) && Date.now() < until; ) await sleep(200);
}

/**
 * 订阅那边人说了「不是这个」的分享：这条追更按片名找时也别再提它（不然订阅刚拒掉，追更下一轮又拿来问一遍）。
 * 已经续过的、追更不在了的不管
 */
export function dismissFollowLink(id: string, code: string): void {
  const f = getShareFollow(id);
  if (!f || linkUsed(f, code)) return;
  updateShareFollow(id, {
    pending: f.pending.filter((x) => x.code !== code),
    examined: [{ code, verdict: "rejected" as const, at: deps.now() }, ...f.examined.filter((x) => x.code !== code)].slice(0, DISCOVER.EXAMINED_KEEP),
  });
}

/**
 * 订阅入库时从别的分享里补集（方案 .claude/plans/subscribe.md「一季的几集分在几条分享里」）：一季的几集常常一集一条分享，
 * 订阅挑中一条入库、转成追更以后，别的几条里这条追更没见过的集存进同一个位置。
 * 和换链接不一样的地方：文件是订阅那边认过的（是这部剧、这一季），不看是不是同一个来源，也不受「不回头补」的限；
 * 这条追更的分享者不跟着换（之后找新链接还是认订阅时那条链接的人），没存成也不把这条追更记成出错（回给订阅去说）
 */
export async function supplementFollow(id: string, input: FollowSupplement): Promise<FollowSupplementResult> {
  // 这条追更正在检查的话等它办完再补：人是一条条点「转存」的，正撞上它自己那一轮就让人重点一次不合适
  await whenFree(id, SUPPLEMENT_WAIT_MS);
  // 等的这段时间里它可能续上了别的链接：按现在的快照算
  const f = getShareFollow(id);
  if (!f) throw new HttpError(404, "追更订阅不存在");
  const target = resolveTask(f.taskId);
  assertSameKind(input.ref, target.provider);
  if (checking.has(id)) throw new HttpError(409, "这条追更正在检查，稍后再试");
  checking.add(id);
  try {
    const { ref, meta } = input;
    const where = `${target.task.originPath}${f.subPath ? `/${f.subPath}` : ""}`;
    const plan = planSupplement({ known: f.known, sources: titleSourcesOf(f), season: input.season, items: input.items });
    if (plan.added.length === 0) return { added: [], generated: 0, seen: plan.seen, target: where };
    // 落点里已经有同名的（上次补到一半进程就没了、人手动存过）：不再存一份——网盘会照样再复制一份出来——只记进快照
    const there = new Map<string, Set<string>>();
    const fresh: ListedEntry[] = [];
    for (const e of plan.added) {
      const dir = parentOf(e.path);
      let names = there.get(dir);
      if (!names) there.set(dir, (names = await fileNamesAt(target.provider, dir ? `${where}/${dir}` : where)));
      if (!names.has(baseName(e.path))) fresh.push(e);
    }
    const out: TransferOutcome = fresh.length
      ? await transferAdded(f, target, ref, fresh, fresh, readAppSettings(), { parentId: input.dirId, trigger: "subscribe", ...(input.hint ? { hint: input.hint } : {}) })
      : { received: [], failed: [], errors: [], copies: [], generated: 0 };
    const { received, failed, errors, generated } = out;
    const had = plan.added.length - fresh.length;
    const now = deps.now();
    const shown = videosFirst(received, (p) => p);
    const error = errors.join("；");
    const skipped = had > 0 ? [`${had} 个文件落点里已经有同名的，没有再转存`] : [];
    const run: ShareFollowRun | null = received.length || errors.length ? { at: now, added: shown, skipped, generated, ...(error ? { error } : {}) } : null;
    // 转存的这段时间里订阅可能被别处动过：列表按库里现在的算。有没转存成的不算用过，还能再补一次
    const latest = getShareFollow(f.id) ?? f;
    const firstUse = failed.length === 0 && !linkUsed(latest, ref.code);
    const used: ShareFollowLink = {
      code: ref.code,
      password: ref.password,
      url: ref.url,
      title: meta.title ?? "",
      ownerId: meta.ownerId ?? "",
      relation: sharerKnown(f.sharerId) && meta.ownerId === f.sharerId ? "same-sharer" : "other-source",
      via: "subscribe",
      at: now,
      added: received.length,
    };
    updateShareFollow(f.id, {
      known: mergeKnown(latest.known, plan.added, failed),
      ...(firstUse ? { links: [used, ...latest.links].slice(0, LINKS_KEEP) } : {}),
      examined: latest.examined.filter((x) => x.code !== ref.code),
      pending: latest.pending.filter((x) => x.code !== ref.code),
      ...(run ? { recent: pushRecent(latest.recent, run) } : {}),
      ...(received.length ? { lastChangeAt: now } : {}),
    });
    if (received.length) {
      log.info(`追更「${f.name}」从订阅找到的另一条分享 ${ref.code} 补上 ${received.length} 项 → ${where}，生成 ${generated} 个 strm`);
      if (generated > 0) scheduleEmbyRefresh();
      if (!input.quiet) {
        void deps.notify({ type: "follow-added", name: f.name, added: shown.map(baseName), generated, target: where, link: meta.title || ref.code }).catch(() => {});
      }
    }
    if (error) log.warn(`追更「${f.name}」从分享 ${ref.code} 补集的时候有条目转存失败：${error}`);
    const copy = mergeCopyOutcomes(out.copies);
    // 落点里本来就有的那几个算见过的（视频才数）
    const hadVideos = plan.added.filter((e) => !fresh.includes(e) && isVideoName(baseName(e.path))).length;
    return { added: shown, generated, seen: plan.seen + hadVideos, target: where, ...(error ? { error } : {}), ...(copy ? { copy } : {}) };
  } finally {
    checking.delete(id);
    inFlight.delete(id);
  }
}

/**
 * 只凭文件名看：这几个视频里这条追更还没见过哪几集（S01E01 …），认不出是哪一集的有几个。
 * 订阅入库后留着的候选靠它决定还留不留、给人看缺的是哪几集，不打开分享
 */
export function supplementPreview(f: ShareFollow, videoNames: readonly string[], season: number): { missing: string[]; unknown: number } {
  const plan = planSupplement({
    known: f.known,
    sources: titleSourcesOf(f),
    season,
    items: videoNames.map((name) => ({ video: { path: name, isDir: false, id: "" }, attachments: [] })),
  });
  return { missing: [...plan.episodes.values()].map(episodeLabel), unknown: plan.unknown.length };
}

/**
 * 订阅入库以后：这一季前面还缺集的，头一次检查提前到 withinMs 以后（默认要等满一个间隔）。
 * 缺的那几集多半就在同一个分享者刚发的另外几条里，这一轮没轮到打开而已。没开「找新链接」、没有缺的不动
 */
export function hurryFollowForGaps(id: string, withinMs: number): boolean {
  const f = getShareFollow(id);
  if (!f || !f.enabled || f.find === "off") return false;
  if (knownProgress(f.known, titleSourcesOf(f), f.fromSeason).firstGap === null) return false;
  const at = deps.now() + withinMs;
  if (f.nextCheckAt > at) updateShareFollow(id, { nextCheckAt: at });
  startFollowWatcher();
  return true;
}

export interface ContinuedFollow {
  id: string;
  name: string;
  relation: FollowLinkRelation;
  /** 这条订阅存到哪（完整的网盘路径）：同一部剧订了两条（存到不同目录）时名字一样，靠它分清 */
  target: string;
}

/**
 * 打开一个分享时顺手看：它是不是哪条订阅的新一期。只凭已经列出来的根目录那一页判断，不多打请求；
 * 只有分享不再变的网盘才看（夸克的订阅自己会发现新增）。只回证据够的三种关系，别的来源不提
 */
export function continuedFollows(provider: DriveProvider, ref: ShareRef, page: ShareListPage): ContinuedFollow[] {
  if (!provider.share?.frozen) return [];
  // 列得出来、但已经存不了了（过了有效期）：续不上，不提
  if (page.forbidden) return [];
  const rootEntries = page.entries.filter((e) => !e.name.includes("/")).map((e) => toEntry(e, ""));
  const rootIds = new Set(rootEntries.map((e) => e.id));
  const rootDirIds = new Set(rootEntries.flatMap((e) => (e.isDir ? [e.id] : [])));
  const rootShas = new Set(rootEntries.flatMap((e) => (!e.isDir && e.sha1 ? [e.sha1] : [])));
  const out: ContinuedFollow[] = [];
  for (const f of listShareFollows()) {
    if (linkUsed(f, ref.code)) continue;
    const task = getTask(f.taskId);
    // 订阅的任务得是同一家网盘的：分享转不进别家
    if (!task || task.accountType !== provider.kind) continue;
    // 先粗筛：要回的三种关系，前提分别是根下有条目的 id 订阅见过（或者就是被盯的那个目录）、有文件的 sha1 订阅见过、分享者是同一个人。
    // 一样都不占的不用往下算——替一条订阅认片名和季集是这里最贵的一步，而打开一个不相干的分享时每条订阅都是这种
    const watchId = watchIdOf(f);
    const sameSharer = sharerKnown(f.sharerId) && page.ownerId === f.sharerId;
    const sameFolder = watchId !== undefined && rootDirIds.has(watchId);
    if (!sameSharer && !sameFolder && !f.known.some((k) => (k.id && rootIds.has(k.id)) || (!k.isDir && k.sha1 && rootShas.has(k.sha1)))) continue;
    const plan = quickPlan({ known: f.known, sharerId: f.sharerId, sources: titleSourcesOf(f), link: { ownerId: page.ownerId, title: page.title ?? "" }, rootEntries, watchId });
    const { relation } = plan;
    if (relation !== "same-folder" && relation !== "same-files" && relation !== "same-sharer") continue;
    // 根下只有文件、又一个新的都没有（那一集已经从别的链接续上了）：不是「新一期」，不提。根下有目录的往下列才知道，照提
    if (rootEntries.length > 0 && rootEntries.every((e) => !e.isDir) && plan.added.length === 0) continue;
    out.push({ id: f.id, name: f.name, relation, target: `${task.originPath}${f.subPath ? `/${f.subPath}` : ""}` });
  }
  return out;
}

/* ------------------------------- 循环 ------------------------------- */

let lastTickAt: number | null = null;

const loop = createPollingLoop({
  name: "追更循环",
  log,
  intervalMs: FOLLOW.TICK_MS,
  tick: tickFollows,
  // 订阅全关了就收工；再开一条时 startFollowWatcher 会重新起
  shouldContinue: () => countEnabledShareFollows() > 0,
  doneMessage: "没有开着的追更订阅，循环停止",
});

export function getFollowWatcherStatus(): FollowWatcherStatus {
  return { running: loop.running, lastTickAt, lastError: loop.lastError, checking: [...checking] };
}

/** 有开着的订阅就起循环；已在跑或一条都没开都不动 */
export function startFollowWatcher(): void {
  if (loop.running || countEnabledShareFollows() === 0) return;
  log.info("追更循环启动");
  loop.start();
}

export async function stopFollowWatcher(): Promise<void> {
  await loop.stop();
}

/**
 * 跑一轮：到期的订阅顺序检查。导出为函数是为了测试能直接触发，不用等一分钟。
 * 单条失败不影响其余；正在被手动检查的跳过。停服务时（signal）手上这条放手，后面的不再检查
 */
export async function tickFollows(signal?: AbortSignal): Promise<void> {
  const due = listDueShareFollows(deps.now()).map((f) => f.id);
  for (let i = 0; i < due.length; i++) {
    if (signal?.aborted) return;
    // 轮到它的时候再看一眼：115 的要按片名搜，前面几条可能查了好几分钟，这期间被暂停、删掉的不查了
    const f = getShareFollow(due[i]);
    if (!f || !f.enabled || f.nextCheckAt > deps.now() || checking.has(f.id)) continue;
    try {
      await checkFollow(f.id, signal);
    } catch (err) {
      if (signal?.aborted) return;
      log.warn({ err, id: f.id }, "追更检查抛错");
    }
    if (i < due.length - 1 && deps.gapMs > 0) await sleep(deps.gapMs, undefined, { signal }).catch(() => {});
  }
  lastTickAt = deps.now();
}

type DirMapping = { from: string; to: string };

/** 路径按目录映射改写：等于或位于某个 from 之下的换成 to（映射按 from 从长到短排好），没命中是 null */
function mapPath(p: string, mappings: DirMapping[]): string | null {
  const m = mappings.find((x) => p === x.from || p.startsWith(`${x.from}/`));
  return m ? (p === m.from ? m.to : `${m.to}${p.slice(m.from.length)}`) : null;
}

/**
 * 整理把任务下的目录挪走后，订阅的落点跟着改：sub_path 等于或位于 from 之下的改成 to；整理结果里记的作品目录 / 视频所在目录也一样（只改当前版，见 mapOrganized）。
 * dryRun 只返回会受影响的 subPath（预览里显示「被 N 条追更引用」）。返回改过（或会改）的 subPath 列表
 */
export function rewriteFollowSubPaths(taskId: string, mappings: DirMapping[], dryRun = false): string[] {
  const hit: string[] = [];
  for (const f of listShareFollows()) {
    if (f.taskId !== taskId) continue;
    if (dryRun) {
      if (f.subPath) hit.push(f.subPath);
      continue;
    }
    const patch: Partial<ShareFollow> = {};
    const sub = f.subPath ? mapPath(f.subPath, mappings) : null;
    if (sub !== null) {
      patch.subPath = normalizeSubPath(sub);
      hit.push(f.subPath);
    }
    const organized = f.organized.map((o) => mapOrganized(o, mappings));
    if (organized.some((o, i) => o !== f.organized[i])) patch.organized = organized;
    if (Object.keys(patch).length > 0) updateShareFollow(f.id, patch);
  }
  return hit;
}

/* ------------------------------- 整理结果 ------------------------------- */

const ORGANIZED_TITLES_KEEP = 20;
/** 撤销能往回退几版 */
const ORGANIZED_HISTORY_KEEP = 5;

/** 上一版的链只留这么多层 */
function trimHistory(o: ShareFollowOrganized, depth = 1): ShareFollowOrganized {
  if (!o.prev) return o;
  return { ...o, prev: depth >= ORGANIZED_HISTORY_KEEP ? null : trimHistory(o.prev, depth + 1) };
}

/**
 * 一条记录的目录按映射改写；没变就原样返回。只改当前这一版：上一版是那次整理之前的样子，撤销那次整理时原样退回去——
 * 这次整理自己的目录映射（`Season 02` → `Season 03`）套到上一版上，撤销后就指着已经不在的目录了。
 * 上一版不会被后来的整理挪走：动过这批文件的整理得先撤销，才能撤销更早的那次
 */
function mapOrganized(o: ShareFollowOrganized, mappings: DirMapping[]): ShareFollowOrganized {
  const workDir = mapPath(o.workDir, mappings);
  const filesDir = mapPath(o.filesDir, mappings);
  return workDir === null && filesDir === null ? o : { ...o, workDir: workDir ?? o.workDir, filesDir: filesDir ?? o.filesDir };
}

function hintOf(o: ShareFollowOrganized, path: string, label: string): OrganizeHint {
  return { path, mediaType: o.mediaType, tmdbId: o.tmdbId, season: o.season, episodeOffset: o.episodeOffset, seasonFallback: o.seasonFallback, titles: o.titles, label };
}

/** 都一样才算数，有一个不一样或者一个都没有是 null */
function uniform<T>(values: T[]): T | null {
  return values.length > 0 && values.every((v) => v === values[0]) ? values[0] : null;
}

const dirOf = (p: string): string => parentOf(p);

type OrganizedValues = Omit<ShareFollowOrganized, "dir" | "titles" | "runId" | "prev" | "at">;

const sameValues = (a: OrganizedValues, b: OrganizedValues): boolean =>
  a.tmdbId === b.tmdbId &&
  a.season === b.season &&
  a.seasonFallback === b.seasonFallback &&
  a.episodeOffset === b.episodeOffset &&
  a.workDir === b.workDir &&
  a.filesDir === b.filesDir;

/**
 * 记下 / 改一条：值没变只补片名，不动 runId / prev（追更每来一集就整理一次，不能把「最后一次真改了它的整理」刷掉）；
 * 变了记下这次的 runId，原来那条放进 prev，撤销这次整理就退回去
 */
function upsert(list: ShareFollowOrganized[], dir: string, values: OrganizedValues, titles: string[], runId: string, now: number): boolean {
  const idx = list.findIndex((o) => o.dir === dir);
  const cur = idx === -1 ? null : list[idx];
  const mergedTitles = [...new Set([...(cur?.titles ?? []), ...titles])].slice(0, ORGANIZED_TITLES_KEEP);
  if (cur && sameValues(cur, values)) {
    if (mergedTitles.length === cur.titles.length) return false;
    list[idx] = { ...cur, titles: mergedTitles };
    return true;
  }
  const next = trimHistory({ dir, ...values, titles: mergedTitles, runId, prev: cur, at: now });
  if (idx === -1) list.push(next);
  else list[idx] = next;
  return true;
}

/**
 * 整理执行完：这次挪过 / 改过名的视频里，有追更转存来的，就记下分享里那个目录整理成了什么（只记剧集）。
 *   1. 源路径去掉订阅的 subPath 后在快照里：是这条追更转存来的原样文件，按它在分享里的目录记。同一个目录的进了不同作品就不猜。
 *   2. 动了某条记录里那批视频（filesDir：整理页换匹配、改季、改模板重整）：跟着改——人定了季就换季，集偏移累加（新偏移是在上次结果上再偏的）。
 * 要在改写追更落点之前调：按整理前的路径对快照（这一轮刚转存、还没写进快照的也算）。返回改了几条订阅
 */
export function learnFollowOrganized(taskId: string, runId: string, videos: OrganizedVideo[]): number {
  if (videos.length === 0) return 0;
  const now = deps.now();
  let touched = 0;
  for (const f of listShareFollows()) {
    if (f.taskId !== taskId) continue;
    const base = f.subPath ? `${f.subPath}/` : "";
    const known = new Set([...f.known.filter((e) => !e.isDir).map((e) => e.path), ...(inFlight.get(f.id) ?? [])]);
    const byDir = new Map<string, OrganizedVideo[]>();
    const raw = new Set<OrganizedVideo>();
    for (const v of videos) {
      if (!v.src.startsWith(base)) continue;
      const rel = v.src.slice(base.length);
      if (!known.has(rel)) continue;
      const dir = parentOf(rel);
      byDir.set(dir, [...(byDir.get(dir) ?? []), v]);
      raw.add(v);
    }
    const list = [...f.organized];
    let changed = false;
    for (const [dir, vs] of byDir) {
      const u = vs[0].unit;
      if (u.mediaType !== "tv" || vs.some((v) => v.unit.tmdbId !== u.tmdbId || v.unit.mediaType !== u.mediaType)) continue;
      const values: OrganizedValues = {
        mediaType: "tv",
        tmdbId: u.tmdbId,
        title: u.title,
        year: u.year,
        season: u.seasonOverride,
        seasonFallback: u.seasonOverride === null ? uniform(vs.map((v) => v.season)) : null,
        episodeOffset: u.episodeOffset,
        workDir: u.dstRoot,
        filesDir: uniform(vs.map((v) => dirOf(v.dst))) ?? u.dstRoot,
      };
      changed = upsert(list, dir, values, vs.flatMap((v) => v.titles), runId, now) || changed;
    }
    for (const cur of [...list]) {
      if (byDir.has(cur.dir)) continue;
      // 这条追更这次刚送来的原样文件不算（上面按分享里的目录记过了），只看原来就整理好、这次又被挪的
      const vs = videos.filter((v) => !raw.has(v) && dirOf(v.src) === cur.filesDir);
      if (vs.length === 0) continue;
      const u = vs[0].unit;
      if (u.mediaType !== "tv" || vs.some((v) => v.unit.tmdbId !== u.tmdbId || v.unit.mediaType !== u.mediaType)) continue;
      const values: OrganizedValues = {
        mediaType: "tv",
        tmdbId: u.tmdbId,
        title: u.title,
        year: u.year,
        season: u.seasonOverride ?? cur.season,
        seasonFallback: u.seasonOverride !== null ? null : (uniform(vs.map((v) => v.season)) ?? cur.seasonFallback),
        episodeOffset: cur.episodeOffset + u.episodeOffset,
        workDir: u.dstRoot,
        filesDir: uniform(vs.map((v) => dirOf(v.dst))) ?? u.dstRoot,
      };
      changed = upsert(list, cur.dir, values, [], runId, now) || changed;
    }
    if (changed) {
      updateShareFollow(f.id, { organized: list });
      touched++;
    }
  }
  if (touched > 0) log.info({ taskId, runId, follows: touched }, "追更记下了整理结果");
  return touched;
}

/** 撤销一次整理：这次记下 / 改过的整理结果退回上一版（没有上一版就删掉） */
export function revertFollowOrganized(taskId: string, runId: string): number {
  let touched = 0;
  for (const f of listShareFollows()) {
    if (f.taskId !== taskId || !f.organized.some((o) => o.runId === runId)) continue;
    const list = f.organized.flatMap((o) => (o.runId !== runId ? [o] : o.prev ? [o.prev] : []));
    updateShareFollow(f.id, { organized: list });
    touched++;
  }
  return touched;
}

/** 仅供测试：清掉所有订阅并停循环 */
export async function __test_resetFollows(): Promise<void> {
  await stopFollowWatcher();
  replaceShareFollows([]);
  checking.clear();
  inFlight.clear();
  signalSkips.clear();
  lastTickAt = null;
  loop.noteError(null);
}
