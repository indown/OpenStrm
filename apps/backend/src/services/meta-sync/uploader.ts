/**
 * 元数据双向同步的后台上传（.claude/plans/meta-sync.md「网盘写入」）。
 *
 * 每个任务最多一个，只在内存里：同步算出上传清单交过来（同步的执行记录写完、任务锁放了之后），这里按目录分组往网盘传。
 * 不落待上传的表：清单每轮都从两边现状重新算，断了（重启、失败、取消）下一轮自然补上；重启后不干等定时，启动时给没传完的任务补跑一轮。
 *
 * 每个目录动手前：
 *   - 任务还在、还是双向同步档、账号和目录没改；任务上没有整理在预览 / 执行 / 撤销（有就停下，整理结束后自动补跑一轮同步）。
 *   - 绕开缓存列一次这个目录，重新核对：已经有同内容的不传；网盘那份和算清单时看到的不一样了，交给下一轮重新判。
 *     清单可能是几小时前算的，这一步防的是传出重复文件（115 同名会并存）。
 *   - 同一账号的同一个网盘目录同一时刻只有一个在动：两个任务的网盘目录重叠时，不会各查一遍「没有」再各传一份。
 * 替换是先删后传：旧版本先进回收站，再传新的。传失败了网盘上暂时没有这个文件，本地那份还在，下一轮它就是「本地有、网盘没有」，会再传；
 * 反过来先传后删，中途断掉会在 115 上留两个同名文件。删的那一刻监控不会删本地（双向同步档的规矩，life/handlers.ts）。
 * 结果写回交来清单的那次同步的执行记录：摘要里一组计数，日志里每个文件一行。
 */
import fsp from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { MetaUploadSummary, TaskDefinition } from "@openstrm/shared";
import { listAccounts } from "../../db/repositories/accounts.js";
import { upsertMetaSyncState } from "../../db/repositories/meta-sync.js";
import { listRunsByStatus } from "../../db/repositories/organize.js";
import { getTask } from "../../db/repositories/tasks.js";
import { mapLimit } from "../../lib/async.js";
import { isAbortError, networkErrorText } from "../../lib/errors.js";
import { extraFilesModeOf } from "../../lib/extra-files-mode.js";
import { moduleLogger } from "../../lib/logger.js";
import { createPollingLoop } from "../../lib/polling.js";
import { resolveInDataDir } from "../../paths.js";
import { providerFor } from "../drive/registry.js";
import { normalizePath, RemoteDirNotFoundError, type DriveEntry, type DriveProvider } from "../drive/types.js";
import { noteAccountOk, recordAccountIssue } from "../drive/account-health.js";
import { accountIssueOf } from "../drive/errors.js";
import { scheduleMountRefresh } from "../mount-cache/refresh.js";
import type { DownloadProgress } from "../task/registry.js";
import { addLogsToTaskExecution, getLatestExecutions, patchMetaUpload, queryTaskHistory } from "../task-history.js";
import { throttleSettings } from "../throttle.js";
import { RECENT_MS, type MetaUpload } from "./decide.js";
import { sha1OfFile } from "../../lib/fs.js";
import { supportsMetaSync } from "./plan.js";

const log = moduleLogger("meta-sync");

interface Job {
  taskId: string;
  /** 结果写进哪次执行记录；交来空清单、又没有记录的时候是 null */
  executionId: string | null;
  queue: MetaUpload[];
  stats: MetaUploadSummary;
  controller: AbortController;
  running: Promise<void> | null;
  /** 正在传的（本地相对路径） */
  current: Set<string>;
  /** 还没写进执行记录的日志行 */
  logs: string[];
  /** 上次把日志和计数写进执行记录的时间 */
  flushedAt: number;
  stopReason?: string;
  /** 停机时还没传完：记录里写「中断」，启动后补跑 */
  interrupted?: boolean;
}

/** resume：停下以后会自己补跑一轮（等整理结束）。执行记录记成「中断」，这段时间里重启了，启动时也认得出来要补跑 */
type Outcome = "ok" | { stop: string; resume?: boolean };

const jobs = new Map<string, Job>();
const dirLocks = new Map<string, Promise<void>>();
const pausedForOrganize = new Set<string>();
let accepting = true;

const freshStats = (planned: number): MetaUploadSummary => ({ planned, uploaded: 0, replaced: 0, failed: 0, skipped: 0, state: "running" });

/**
 * 同步交来这一轮的上传清单。这个任务已经有一个在跑：用新清单换掉还没做的（正在传的做完），旧那次记录写「交给下一轮」。
 * 空清单也要交：说明这一轮看下来已经一致了，上一轮剩下的不用再传
 */
export function submitMetaUploads(args: { task: TaskDefinition; executionId: string | null; uploads: MetaUpload[] }): void {
  if (!accepting) return;
  let prev = jobs.get(args.task.id);
  if (prev?.controller.signal.aborted) {
    // 已经被停掉（任务改了目录、切出了双向同步）还没退出的：不能接着用，它的循环一看到中止就会带着新清单一起退，
    // 新的执行记录还会记成它那条停下的原因。等它退了再交，那时它已经不在了，按新开一个算
    if (prev.running) {
      void prev.running.finally(() => submitMetaUploads(args));
      return;
    }
    jobs.delete(args.task.id);
    prev = undefined;
  }
  if (prev) {
    if (prev.executionId && prev.executionId !== args.executionId) closeRecord(prev, "handed-off", "下一轮同步交来了新清单，剩下的归它");
    prev.executionId = args.executionId;
    prev.queue = [...args.uploads];
    prev.stats = freshStats(args.uploads.length);
    if (!prev.running && prev.queue.length > 0) start(prev);
    return;
  }
  // 没有在跑的：之前的执行记录里还标着「上传中 / 中断」的（进程重启过）归这一轮——这一轮是从现状重新算的，
  // 不收掉的话历史上一直挂着「中断」，每次重启还会再补跑一轮
  closeStaleUploadRecords(args.task.id, args.executionId);
  if (args.uploads.length === 0) return;
  const job: Job = {
    taskId: args.task.id,
    executionId: args.executionId,
    queue: [...args.uploads],
    stats: freshStats(args.uploads.length),
    controller: new AbortController(),
    running: null,
    current: new Set(),
    logs: [],
    flushedAt: Date.now(),
  };
  jobs.set(job.taskId, job);
  start(job);
}

/** 这个任务最近几次执行记录里还标着「上传中 / 中断」的，记成交给了之后的同步 */
function closeStaleUploadRecords(taskId: string, exceptId: string | null): void {
  try {
    for (const row of queryTaskHistory({ taskId, limit: 10 }).rows) {
      if (row.id === exceptId) continue;
      const state = row.summary.meta?.upload?.state;
      if (state === "running" || state === "interrupted") patchMetaUpload(row.id, { state: "handed-off", reason: "之后的同步从现状重新算过，没传完的归那一轮" });
    }
  } catch (err) {
    log.warn({ err, taskId }, "收尾之前没传完的上传记录失败");
  }
}

/** 任务删了、切出双向同步档、改了账号或目录：停掉这个任务的后台上传，正在传的掐断 */
export function stopMetaUploads(taskId: string, reason: string): void {
  pausedForOrganize.delete(taskId);
  const job = jobs.get(taskId);
  if (!job) return;
  job.stopReason = reason;
  job.queue = [];
  job.controller.abort();
}

/** 任务列表、智能体看的：在跑就回进度，没在跑回 null */
export function metaUploadStatus(taskId: string): (MetaUploadSummary & { current: string[]; pending: number }) | null {
  const job = jobs.get(taskId);
  if (!job) return null;
  return { ...job.stats, state: "running", current: [...job.current], pending: job.queue.length };
}

/** 等这个任务的后台上传跑完（测试用） */
export async function waitMetaUploads(taskId: string): Promise<void> {
  for (;;) {
    const job = jobs.get(taskId);
    if (!job?.running) return;
    await job.running;
  }
}

function start(job: Job): void {
  job.running = run(job)
    .catch((err) => log.error({ err, taskId: job.taskId }, "元数据后台上传意外退出"))
    .finally(() => {
      job.running = null;
      // 跑的过程中又交来了新清单（而且是在最后一个目录做完之后）：接着跑
      if (jobs.get(job.taskId) === job && job.queue.length > 0 && accepting && !job.controller.signal.aborted) start(job);
      else if (jobs.get(job.taskId) === job) jobs.delete(job.taskId);
    });
}

async function run(job: Job): Promise<void> {
  let outcome: Outcome = "ok";
  while (job.queue.length > 0) {
    if (job.controller.signal.aborted) {
      outcome = { stop: job.stopReason ?? "停了" };
      break;
    }
    const dir = job.queue[0].dir;
    const batch = job.queue.filter((u) => u.dir === dir);
    job.queue = job.queue.filter((u) => u.dir !== dir);
    outcome = await processDir(job, dir, batch);
    flush(job);
    if (outcome !== "ok") break;
  }
  if (job.interrupted) closeRecord(job, "interrupted", "进程重启时还没传完，启动后会自动补跑一轮同步");
  else if (outcome === "ok") closeRecord(job, "done");
  else closeRecord(job, outcome.resume ? "interrupted" : "stopped", outcome.stop);
}

interface DirCtx {
  task: TaskDefinition;
  provider: DriveProvider;
  saveDir: string;
  cloudDir: string;
}

async function processDir(job: Job, dir: string, batch: MetaUpload[]): Promise<Outcome> {
  const task = getTask(job.taskId);
  if (!task || extraFilesModeOf(task) !== "sync") return { stop: "任务删了，或者不再是双向同步档" };
  if (organizeBusy(task.id)) {
    pauseForOrganize(task.id);
    job.queue = [];
    return { stop: "任务上有整理在进行，等整理结束后自动补跑一轮同步", resume: true };
  }
  const account = listAccounts().find((a) => a.name === task.account);
  if (!account) return { stop: `账号不存在：${task.account}` };
  const provider = providerFor(account);
  if (!supportsMetaSync(provider)) return { stop: "这种网盘还不支持双向同步" };
  const saveDir = resolveInDataDir(task.targetPath);
  if (!saveDir) return { stop: `本地目录越出了数据目录：${task.targetPath}` };
  const cloudDir = normalizePath(`${task.originPath}/${dir}`);
  return withDirLock(`${account.name}\0${cloudDir}`, () => uploadDir(job, { task, provider, saveDir, cloudDir }, dir, batch));
}

async function uploadDir(job: Job, ctx: DirCtx, dir: string, batch: MetaUpload[]): Promise<Outcome> {
  const signal = job.controller.signal;
  let parent: { id: string; path: string } | null;
  let entries: DriveEntry[];
  try {
    parent = await ensureDir(ctx.provider, ctx.task.originPath, dir, batch[0].mkdirs, signal);
    if (!parent) return skipGoneDir(job, batch);
    // 新建了附属目录：挂载层（OpenList / CD2）的缓存里它的父目录也旧了
    if (batch[0].mkdirs.length > 0) scheduleMountRefresh(ctx.task.account, batch[0].mkdirs.map((rel) => normalizePath(`${ctx.task.originPath}/${rel}`)));
    // 绕开缓存列一次：清单可能是几小时前算的
    entries = (await ctx.provider.listDir(parent.id, signal, { fresh: true })).filter((e) => !e.isDir);
  } catch (err) {
    // 按路径找到的 id 可能是几分钟前的，列的时候才知道目录已经没了
    if (err instanceof RemoteDirNotFoundError) return skipGoneDir(job, batch);
    return failBatch(job, ctx.provider, batch, err);
  }
  const target = parent;
  const concurrency = Math.max(1, throttleSettings().requestConcurrency);
  let stopped: Outcome = "ok";
  await mapLimit(batch, concurrency, async (item) => {
    if (stopped !== "ok" || signal.aborted) return;
    const r = await uploadOne(job, ctx, target, entries, item);
    if (r !== "ok" && stopped === "ok") {
      stopped = r;
      job.stopReason = r.stop;
      job.queue = [];
      job.controller.abort();
    }
  });
  if (stopped === "ok" && signal.aborted) return { stop: job.stopReason ?? "停了" };
  return stopped;
}

function skipGoneDir(job: Job, batch: MetaUpload[]): Outcome {
  for (const item of batch) skip(job, item, "网盘上没有这个目录了，下一轮重新判");
  return "ok";
}

async function uploadOne(job: Job, ctx: DirCtx, parent: { id: string; path: string }, entries: DriveEntry[], item: MetaUpload): Promise<Outcome> {
  const signal = job.controller.signal;
  const abs = path.join(ctx.saveDir, item.local);
  let st: { size: number; mtimeMs: number; isFile(): boolean };
  try {
    st = await fsp.stat(abs);
  } catch {
    skip(job, item, "本地文件已经没了");
    return "ok";
  }
  if (!st.isFile() || st.size === 0) {
    skip(job, item, "本地文件是空的");
    return "ok";
  }
  if (Date.now() - st.mtimeMs < RECENT_MS) {
    skip(job, item, "本地刚改过，下一轮再传");
    return "ok";
  }
  job.current.add(item.local);
  try {
    const same = entries.filter((e) => e.name.toLowerCase() === item.name.toLowerCase());
    if (same.length > 0) {
      // 已经有同内容的：不传，记一笔一致
      const sizeMatch = same.filter((e) => e.size === st.size);
      if (sizeMatch.length > 0) {
        const sha = sizeMatch.some((e) => e.hash) ? await sha1OfFile(abs) : "";
        const equal = sizeMatch.find((e) => !e.hash || e.hash.toUpperCase() === sha);
        if (equal) {
          record(job, item, st, sha || equal.hash?.toUpperCase() || "", equal.id);
          skip(job, item, "网盘上已经有同内容的");
          return "ok";
        }
      }
      // 网盘那份和算清单时看到的不一样了：交给下一轮重新判，别凭旧清单删
      const planned = new Set(item.replace.map((r) => r.id));
      if (same.length !== planned.size || same.some((e) => !planned.has(e.id))) {
        skip(job, item, "网盘那边变了，下一轮重新判");
        return "ok";
      }
    }
    // 先删后传
    for (const e of same) await ctx.provider.write!.remove({ id: e.id, path: normalizePath(`${parent.path}/${e.name}`), isDir: false }, signal);
    const uploaded = await withRetry(() => ctx.provider.write!.upload!(parent, item.name, { path: abs, size: st.size }, signal), signal);
    record(job, item, st, uploaded.hash?.toUpperCase() ?? "", uploaded.id);
    noteAccountOk(ctx.task.account, "upload");
    // 挂载层（OpenList / CD2）的目录缓存跟着刷，同整理（攒批，不等结果）
    scheduleMountRefresh(ctx.task.account, [normalizePath(`${parent.path}/${uploaded.name}`)]);
    job.stats.uploaded++;
    if (same.length > 0) job.stats.replaced++;
    logLine(job, { filePath: item.local, kind: "upload", uploadAction: same.length > 0 ? "replace" : "upload" });
    return "ok";
  } catch (err) {
    if (isAbortError(err) || signal.aborted) return { stop: job.stopReason ?? "停了" };
    const msg = err instanceof Error ? err.message : String(err);
    job.stats.failed++;
    logLine(job, { filePath: item.local, kind: "upload", error: msg, message: msg });
    // 和失败分类器同一份判断（结构化的登录码、接口文案兜底都算上）
    const issue = accountIssueOf(ctx.provider, err);
    recordAccountIssue(ctx.task.account, issue, "upload", { message: msg, source: `${ctx.task.originPath} → ${ctx.task.targetPath}` });
    if (issue === "auth") return { stop: `网盘登录失效：${msg}` };
    if (issue === "blocked") return { stop: `网盘账号被限制：${msg}` };
    log.warn({ taskId: job.taskId, file: item.local, err: msg }, "元数据上传失败");
    return "ok";
  } finally {
    job.current.delete(item.local);
  }
}

/** 列目录、建目录这一步就失败了：这一批都记失败；账号问题整个停 */
function failBatch(job: Job, provider: DriveProvider, batch: MetaUpload[], err: unknown): Outcome {
  if (isAbortError(err) || job.controller.signal.aborted) return { stop: job.stopReason ?? "停了" };
  const msg = err instanceof Error ? err.message : String(err);
  for (const item of batch) {
    job.stats.failed++;
    logLine(job, { filePath: item.local, kind: "upload", error: msg, message: msg });
  }
  const issue = accountIssueOf(provider, err);
  recordAccountIssue(provider.account.name, issue, "upload", { message: msg });
  if (issue === "auth") return { stop: `网盘登录失效：${msg}` };
  if (issue === "blocked") return { stop: `网盘账号被限制：${msg}` };
  return "ok";
}

/**
 * 上传的目标目录。要建的附属目录从上往下建（照复制归档的写法：按父目录 id 绕开缓存列，没有再建，用 mkdir 回的 id——
 * 115 新建的目录要过几分钟 files/getid 才认）。不用建的按路径找；网盘上没有回 null
 */
async function ensureDir(provider: DriveProvider, originPath: string, dir: string, mkdirs: string[], signal: AbortSignal): Promise<{ id: string; path: string } | null> {
  const abs = normalizePath(`${originPath}/${dir}`);
  if (mkdirs.length === 0) {
    const node = await provider.resolvePath(abs, signal);
    return node?.isDir ? { id: node.id, path: abs } : null;
  }
  const firstParent = mkdirs[0].includes("/") ? mkdirs[0].slice(0, mkdirs[0].lastIndexOf("/")) : "";
  const startAbs = normalizePath(`${originPath}/${firstParent}`);
  const startNode = await provider.resolvePath(startAbs, signal);
  if (!startNode?.isDir) return null;
  let cur = { id: startNode.id, path: startAbs };
  for (const rel of mkdirs) {
    const name = rel.slice(rel.lastIndexOf("/") + 1);
    const hit = (await provider.listDir(cur.id, signal, { fresh: true })).find((e) => e.name === name);
    if (hit && !hit.isDir) throw new Error(`${normalizePath(`${originPath}/${rel}`)} 在网盘上是个文件，建不了目录`);
    const node = hit ?? (await provider.write!.mkdir(cur, name, signal));
    cur = { id: node.id, path: normalizePath(`${cur.path}/${name}`) };
  }
  return cur;
}

/** 网络抖动就地隔几秒重试两次；别的错（账号问题、凭证不对）直接抛 */
async function withRetry<T>(fn: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= 2 || signal.aborted || !retryable(err)) throw err;
      await sleep(3000 * (attempt + 1), undefined, { signal });
    }
  }
}

function retryable(err: unknown): boolean {
  if (isAbortError(err)) return false;
  if (networkErrorText(err)) return true;
  if (err instanceof Error && (err.name === "TimeoutError" || (err.name === "TypeError" && /fetch failed/i.test(err.message)))) return true;
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === "number" && status >= 500;
}

function record(job: Job, item: MetaUpload, st: { size: number; mtimeMs: number }, sha1: string, remoteId: string): void {
  try {
    upsertMetaSyncState(job.taskId, [{ relPath: item.local, localSize: st.size, localMtime: Math.round(st.mtimeMs), localSha1: sha1, remoteId }]);
  } catch (err) {
    log.warn({ err, taskId: job.taskId, file: item.local }, "双向同步的记录没写进去");
  }
}

function skip(job: Job, item: MetaUpload, reason: string): void {
  job.stats.skipped++;
  logLine(job, { filePath: item.local, kind: "upload", uploadAction: "skip", message: reason });
}

/**
 * 一个目录里文件多时不等整个目录做完：攒够这么多行、或者离上次写过了这么久，就先把日志和计数写进执行记录。
 * 只在目录做完时写的话，进程被硬杀（docker kill、断电）时这个目录的进度和逐个文件的日志全丢，历史上停在 0
 * （2026-12-14 真机：一个目录 26 张图传到一半 kill -9，记录是「上传 0/15」）
 */
const FLUSH_EVERY_LINES = 20;
const FLUSH_EVERY_MS = 10_000;

function logLine(job: Job, line: DownloadProgress): void {
  job.logs.push(JSON.stringify({ ...line, at: Date.now() }));
  if (job.logs.length >= FLUSH_EVERY_LINES || Date.now() - job.flushedAt >= FLUSH_EVERY_MS) flush(job);
}

/** 攒下的日志和当前计数写进执行记录（目录做完、攒够一批或隔一会儿写一次，别一行一写） */
function flush(job: Job, state: MetaUploadSummary["state"] = "running", reason?: string): void {
  job.flushedAt = Date.now();
  const logs = job.logs;
  job.logs = [];
  if (!job.executionId) return;
  try {
    if (logs.length > 0) addLogsToTaskExecution(job.executionId, logs);
    patchMetaUpload(job.executionId, { ...job.stats, state, ...(reason ? { reason } : {}) });
  } catch (err) {
    log.warn({ err, taskId: job.taskId }, "元数据上传的进度没写进执行记录");
  }
}

function closeRecord(job: Job, state: MetaUploadSummary["state"], reason?: string): void {
  flush(job, state, reason);
}

/** 同一账号的同一个网盘目录，同一时刻只有一个后台上传在动 */
async function withDirLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = dirLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => (release = r));
  const chained = prev.then(() => mine);
  dirLocks.set(key, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (dirLocks.get(key) === chained) dirLocks.delete(key);
  }
}

/* ------------------------------- 整理挡住了：结束后补跑 ------------------------------- */

const BUSY_ORGANIZE = ["planning", "applying", "reverting"] as const;
const organizeBusy = (taskId: string): boolean => listRunsByStatus([...BUSY_ORGANIZE]).some((r) => r.taskId === taskId);

/**
 * 整理挪过的路径让旧清单本来就不能用了：等整理离开这三个状态，给任务起一轮同步重新算。
 * 只在有任务等着时转（整理那边没有结束事件，仓库层又不该反过来依赖服务层发事件）
 */
const organizeWatch = createPollingLoop({
  name: "元数据上传等整理结束",
  log,
  intervalMs: 30_000,
  firstDelayMs: 30_000,
  tick: async () => {
    await checkOrganizeWaits();
  },
  shouldContinue: () => pausedForOrganize.size > 0,
  doneMessage: "等整理结束的任务都补跑过了，循环停止",
});

/** 等着的任务里整理已经结束的，各自补跑一轮同步 */
async function checkOrganizeWaits(): Promise<void> {
  const ready = [...pausedForOrganize].filter((taskId) => !organizeBusy(taskId));
  for (const taskId of ready) pausedForOrganize.delete(taskId);
  await Promise.all(ready.map((taskId) => startResume(taskId, "整理结束")));
}

/** 测试用：不等 30 秒一轮，马上查一次 */
export const __test_checkOrganizeWaits = checkOrganizeWaits;
export const __test_pausedForOrganize = (): string[] => [...pausedForOrganize];

function pauseForOrganize(taskId: string): void {
  pausedForOrganize.add(taskId);
  if (!organizeWatch.running) organizeWatch.start();
}

/** 补跑一轮同步。runner 反过来依赖这里（交清单），这里用动态 import 拿 startTask，免得两个模块互相 import */
async function startResume(taskId: string, why: string): Promise<void> {
  try {
    const task = getTask(taskId);
    if (!task || extraFilesModeOf(task) !== "sync") return;
    const { startTask } = await import("../task/runner.js");
    const r = await startTask(taskId, { trigger: "resume" });
    log.info({ taskId, why, status: r.status }, "元数据上传没传完，补跑一轮同步");
  } catch (err) {
    log.warn({ err, taskId, why }, "补跑同步没起来");
  }
}

/* ------------------------------- 启动 / 停机 ------------------------------- */

/**
 * 启动时：最近一次执行记录里上传还标着「上传中 / 中断」的双向同步任务，过一会儿各自补跑一轮同步，剩下要传的从现状重新算。
 * 不等定时同步：没设定时的任务会一直停着；仓库里的后台功能（复制队列、云下载回执）重启后也都是自己接着做的
 */
export function resumeInterruptedMetaUploads(delayMs = 90_000): string[] {
  const due: string[] = [];
  for (const [taskId, exec] of getLatestExecutions()) {
    const up = exec.summary.meta?.upload;
    if (!up || (up.state !== "running" && up.state !== "interrupted")) continue;
    if (up.state === "running") patchMetaUpload(exec.id, { state: "interrupted", reason: "进程重启时还没传完，启动后会自动补跑一轮同步" });
    const task = getTask(taskId);
    if (task && extraFilesModeOf(task) === "sync") due.push(taskId);
  }
  if (due.length > 0) {
    log.info({ tasks: due.length }, "有元数据上传没传完，稍后补跑同步");
    setTimeout(() => {
      // 等的这一会儿里手动 / 定时同步过了的，那条记录已经交给了它，不用再补
      const latest = getLatestExecutions();
      for (const id of due) if (latest.get(id)?.summary.meta?.upload?.state === "interrupted") void startResume(id, "进程重启");
    }, delayMs).unref();
  }
  return due;
}

/**
 * 停机：不再接新清单、不再开始新的文件；正在传的给 graceMs 传完（替换就不会停在「旧的删了、新的还没传」的中间），
 * 超时才掐断。没传完的记成「中断」，启动后补跑
 */
export async function shutdownMetaUploads(graceMs = 3000): Promise<void> {
  accepting = false;
  const live = [...jobs.values()];
  for (const job of live) {
    if (job.queue.length > 0) job.interrupted = true;
    job.queue = [];
  }
  const running = live.map((j) => j.running).filter((p): p is Promise<void> => p !== null);
  await Promise.race([Promise.allSettled(running), sleep(graceMs)]);
  for (const job of live) {
    if (job.running) {
      job.interrupted = true;
      job.stopReason = "进程退出";
      job.controller.abort();
    }
  }
  await Promise.race([Promise.allSettled(running), sleep(1000)]);
  await organizeWatch.stop();
}

/** 测试用：清空内存里的状态，重新接活 */
export async function resetMetaUploads(): Promise<void> {
  for (const job of jobs.values()) {
    job.queue = [];
    job.controller.abort();
  }
  await Promise.allSettled([...jobs.values()].map((j) => j.running));
  jobs.clear();
  dirLocks.clear();
  pausedForOrganize.clear();
  await organizeWatch.stop();
  accepting = true;
}
