/**
 * 全量同步任务的执行引擎。
 *
 * 路由、cron、Telegram 按钮、影库转存的 async 模式都直接调这里，
 * 不再经由 app.inject 自签 JWT 绕一圈 HTTP 鉴权。返回值就是 HTTP 语义的
 * `{ status, body }`，路由原样透传，其它调用方按 status 判断成败。
 */
import type { Dirent } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { catchError, defer, EMPTY, finalize, from, merge, mergeMap, retry, Subject, Subscription, takeUntil, tap, throwError, timer } from "rxjs";
import type { FailedFileBrief, FileFailureKind, MetaSyncSummary, TaskDefinition, TaskStopInfo } from "@openstrm/shared";
import { listAccounts } from "../../db/repositories/accounts.js";
import { listRunsByStatus } from "../../db/repositories/organize.js";
import { getTask, listTasks } from "../../db/repositories/tasks.js";
import { readAppSettings } from "../../db/repositories/settings.js";
import { resolveInDataDir } from "../../paths.js";
import { moduleLogger } from "../../lib/logger.js";
import { mapLimit } from "../../lib/async.js";
import { extraFilesModeOf } from "../../lib/extra-files-mode.js";
import { isDirectoryEntry, listDirents, readTextCapped, removeEmptyParents } from "../../lib/fs.js";
import { KIND_LABEL, providerFor } from "../drive/registry.js";
import { RemoteDirNotFoundError, splitPath, type AccountIssue, type DriveProvider } from "../drive/types.js";
import { noteAccountOk, recordAccountIssue } from "../drive/account-health.js";
import { accountIssueOf } from "../drive/errors.js";
import {
  downloadOrCreateStrm,
  downloadOrCreateStrmLimited,
  resolveDownload,
} from "../download/rate-limited.js";
import {
  addLogsToTaskExecution,
  completeTaskExecution,
  createTaskExecution,
  updateTaskExecution,
} from "../task-history.js";
import { accountStopInfo, classifyFileFailure, summarizeFailures, type FileFailure } from "../download/failure.js";
import { throttleSettings } from "../throttle.js";
import { refreshEmbyNow } from "../media-server.js";
import { extOf, extSet, localNameFor, strmContent, toStrmPath } from "../strm/naming.js";
import { notify, type TaskTrigger, issueFromDrive } from "../notify.js";
import {
  getRunningTask,
  registerRunningTask,
  releaseTaskStart,
  reserveTaskStart,
  unregisterRunningTask,
  type DownloadProgress,
  type RunningTask,
  type StartOutcome,
} from "./registry.js";
import { LogBatcher } from "./log-batch.js";
import { isForeignStrm } from "../strm/inspect.js";
import { hasTwoSpellings, matchLocalNames, nameRules } from "../strm/local-names.js";
import { sameRootSiblings } from "../strm/manage.js";
import { isStagingDir } from "../strm/staging.js";
import { planSync } from "./plan.js";
import { planMetaSync, recordMetaDownload, supportsMetaSync, type MetaPlan } from "../meta-sync/plan.js";
import { submitMetaUploads } from "../meta-sync/uploader.js";
import { goneStillNeeded, MASS_DELETE_CONFIRM_MS } from "../meta-sync/decide.js";
import { clearMassDeletePending, readGoneStrm, readMassDeletePending, writeGoneStrm, writeMassDeletePending } from "../../db/repositories/meta-sync.js";
import { allPaths, collectFilesAndTopEmptyDirs, type TreeNode } from "./tree.js";

export interface StartTaskResult {
  /** HTTP 语义的状态码：200 已受理（可能是"无事可做"），其余为失败 */
  status: number;
  body: Record<string, unknown>;
}

const log = moduleLogger("task");

/** 最后失败的文件留几个（运行中的状态和执行记录的摘要里） */
const RECENT_FAILURES_KEPT = 20;

/** 账号状态里记的「哪个任务」：和 Telegram 通知里的写法一样 */
const taskLabel = (task: Pick<TaskDefinition, "originPath" | "targetPath">) => `${task.originPath} → ${task.targetPath}`;

const fail = (status: number, message: string, detail?: string, issue?: AccountIssue | null): StartTaskResult => ({
  status,
  body: { message, ...(detail ? { details: detail } : {}), ...(issue ? { issue } : {}) },
});

/* ------------------------------- 本地目录 ------------------------------- */

/**
 * 本地已有的目录树。一个库几万个文件，同步版会把 API 进程的事件循环卡住几秒到几分钟
 * （SSE、健康检查、cron 全停），所以整条链路都走异步 fs。
 * @param unreadable 上一层刚列出来、自己却列不了的目录（相对路径）记在这里：树里它们是空的，其实不是
 */
async function getLocalTree(dirPath: string, unreadable: string[], rel = "", parentKey = 0, depth = 0, keySeed = { value: 1 }): Promise<TreeNode[]> {
  let entries: Dirent[];
  try {
    entries = await listDirents(dirPath);
  } catch {
    if (rel) unreadable.push(rel);
    return []; // 最外层的：第一次同步，目录还不存在
  }
  const nodes: TreeNode[] = [];
  for (const entry of entries) {
    const node: TreeNode = { key: keySeed.value++, name: entry.name, parent_key: parentKey, depth, children: [] };
    if (await isDirectoryEntry(dirPath, entry)) {
      node.children = await getLocalTree(path.join(dirPath, entry.name), unreadable, rel ? `${rel}/${entry.name}` : entry.name, node.key, depth + 1, keySeed);
    }
    nodes.push(node);
  }
  return nodes;
}

async function removeExtraFiles(extraLocally: string[], saveDir: string): Promise<void> {
  await mapLimit(extraLocally, 8, async (rel) => {
    const fp = path.join(saveDir, rel);
    try {
      // 文件、目录都行；已经不存在也不报错
      await fsp.rm(fp, { recursive: true, force: true });
      await removeEmptyParents(path.dirname(fp), saveDir);
    } catch { /* 单个失败不影响其余 */ }
  });
}

/**
 * 盘不分写法时（strm/local-names.ts），名字对上了不等于内容对得上：本地的名字留着先建的那种，网盘那边改过写法的，
 * 内容里的路径不跟着改就播不了。看认成同一个的，还有名字带两种 Unicode 写法的——它现在和网盘一样，内容可能还是改之前的。
 * 回要重写的那些（网盘相对路径）
 * 共用这个本地目录的别的任务写的不动，不然两个任务每轮互相改。
 * @param aliases 认成同一个的：网盘的写法 → 本地的名字
 * @param listed 本地清单
 */
async function outdatedStrm(task: TaskDefinition, remoteEntries: string[], aliases: ReadonlyMap<string, string>, listed: ReadonlySet<string>, saveDir: string, strmExts: Set<string>): Promise<string[]> {
  const locals = new Set(aliases.values());
  /** 本地的 strm → 网盘上落到它头上的文件。两个看着一样的并存时不止一个，内容是哪个的都行，别每轮换来换去 */
  const sources = new Map<string, string[]>();
  for (const p of remoteEntries) {
    if (!strmExts.has(extOf(p))) continue;
    const name = toStrmPath(p);
    const local = aliases.get(name) ?? (locals.has(name) || (listed.has(name) && hasTwoSpellings(name)) ? name : undefined);
    if (local !== undefined) sources.set(local, [...(sources.get(local) ?? []), p]);
  }
  const siblings = sameRootSiblings(task, listTasks());
  const checked = await mapLimit([...sources], 16, async ([local, files]) => {
    const content = await readTextCapped(path.join(saveDir, local), 64 * 1024).catch(() => null);
    if (files.some((p) => content === strmContent(task.strmPrefix, `${task.originPath}/${p}`, !!task.enablePathEncoding))) return null;
    return content !== null && isForeignStrm(content, task, siblings) ? null : files[0];
  });
  return checked.filter((p): p is string => p !== null);
}

interface LocalCompare {
  /** 本地清单（文件 + 顶层空目录，已去掉暂存区） */
  entries: string[];
  /** 本地没有、或者内容旧了要重写的（网盘相对路径） */
  missing: string[];
  /** 本地多出来的 */
  extra: string[];
  /** 本地的名字 → 网盘的写法，和反过来。entries、extra 都是本地的名字，开文件、删文件用它；拿去和网盘比的先 respell */
  respell: (local: string) => string;
  locate: (remote: string) => string;
  /** 这块盘不分 Unicode 写法 */
  anySpelling: boolean;
}

/** 对照两边的清单。规则在 plan.ts，有单测钉着；这里负责把清单喂进去，和名字的两种写法（strm/local-names.ts） */
async function compareLocal(task: TaskDefinition, remoteEntries: string[], saveDir: string, strmExts: Set<string>, dlExts: Set<string>): Promise<LocalCompare> {
  const unreadable: string[] = [];
  const tree = await getLocalTree(saveDir, unreadable);
  // 本地这边同样跳过暂存区：升级前就叫「归档」的目录里可能早有 strm，远端那边不列了，不能因此把它们当多余删掉
  const entries = collectFilesAndTopEmptyDirs(tree).filter((p) => !isStagingDir(p));
  const names = await matchLocalNames(saveDir, () => ({ remote: remoteEntries.map((p) => localNameFor(p, strmExts)), local: allPaths(tree) }));
  const respell = names?.respell ?? ((p: string) => p);
  const locate = names?.locate ?? ((p: string) => p);

  const { anySpelling } = await nameRules(saveDir);
  const plan = planSync(remoteEntries, entries.map(respell), strmExts, dlExts);
  const absent = names ? plan.missing.filter((p) => names.isNew(localNameFor(p, strmExts))) : plan.missing;
  const outdated = names || anySpelling ? await outdatedStrm(task, remoteEntries, names?.aliases ?? new Map(), new Set(entries), saveDir, strmExts) : [];

  // 列不出来的目录（没权限、盘出错）看着像空的，不能当多余的删掉
  if (unreadable.length > 0) log.warn({ taskId: task.id, dirs: unreadable.slice(0, 5) }, `本地有 ${unreadable.length} 个目录列不出来，这一轮不清理它们`);
  const extra = plan.extra.map(locate).filter((p) => !unreadable.some((dir) => dir === p || dir.startsWith(`${p}/`)));
  // 用 concat 不用 push(...)：十几万个展开成参数会爆栈
  return { entries, missing: absent.concat(outdated), extra, respell, locate, anySpelling };
}

/* ------------------------------- 远端目录 ------------------------------- */

/**
 * 远端目录的同步视图（文件 + 顶层空目录，相对 originPath）。三家网盘都走 provider.listSubtree，
 * 这里只负责把失败翻译成任务启动结果：被封控 403，源目录不存在 / 其它 500 带原因。
 */
async function loadRemoteEntries(
  task: TaskDefinition,
  provider: DriveProvider,
): Promise<{ entries: string[] } | { fail: StartTaskResult }> {
  const { originPath } = task;
  if (splitPath(originPath).length === 0) return { fail: fail(400, "远程路径不能是根目录，请填一个具体目录") };
  const label = KIND_LABEL[provider.kind];
  try {
    // 整理挪进「重复文件」、复制后归档进「归档」的东西只在网盘上留着，不进媒体库：不给它生成 strm，也别当本地多余的删（本来就没生成过）
    const entries = (await provider.listSubtree(originPath)).filter((p) => !isStagingDir(p));
    // 拉到了目录树：这个账号在同步任务这边是好的，之前记的登录失效清掉
    noteAccountOk(task.account, "task");
    return { entries };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    // 和失败分类器同一份判断：结构化的登录码、接口文案兜底都算上（provider.classifyError 只是其中一步）
    const issue = accountIssueOf(provider, error);
    if (issue === "blocked") {
      return { fail: fail(403, `${label}账号被封控`, "账号访问被阻断，请检查账号状态或稍后重试", issue) };
    }
    // 找不到源目录就中止：接着按"远端为空"跑会把本地库整个当多余删掉
    if (error instanceof RemoteDirNotFoundError) {
      return { fail: fail(500, "远端目录树里找不到源目录", `${originPath} 不存在或已改名，已中止，避免把本地文件当多余删掉`) };
    }
    // ensureOk 的 message 自带"115："前缀，这里外面还有一层"读取目录失败"，别叠成"…失败：115：…"；
    // 网盘自己认出的账号问题（夸克的 require login）一起带给通知，别指望它从文案里猜
    return { fail: fail(500, `读取${label}目录失败`, msg.replace(/^115：/, ""), issue) };
  }
}

/* --------------------------------- 入口 --------------------------------- */

export interface StartTaskOptions {
  /** 谁触发的：只影响通知文案 */
  trigger?: TaskTrigger;
}

export async function startTask(taskId: string, opts: StartTaskOptions = {}): Promise<StartTaskResult> {
  const task = getTask(taskId);
  if (!task) return fail(404, "Task not found");
  // 这个任务上有整理在预览 / 执行 / 撤销：这一轮同步跳过。两边改的是同一棵树——同步会把整理改过名的 strm 当多余删掉、再按旧位置生成一份
  const organizing = listRunsByStatus(["planning", "applying", "reverting"]).find((r) => r.taskId === taskId);
  if (organizing) return fail(409, "任务有整理在进行中，这次同步跳过", `等整理 ${organizing.id} 结束再同步`);
  // 第一个 await 之前就占住：拉远端目录树可能要几分钟，只查 running 表挡不住这期间的第二次启动
  if (!reserveTaskStart(taskId)) return fail(409, "Task is already running");
  let outcome: StartOutcome = { status: 500, message: "启动失败" };
  try {
    const result = await launch(task, opts.trigger);
    if (result.status !== 200) recordFailedStart(task, result.body, opts.trigger);
    const details = typeof result.body.details === "string" ? result.body.details : undefined;
    const warning = typeof result.body.warning === "string" ? result.body.warning : undefined;
    outcome = {
      status: result.status,
      message: typeof result.body.message === "string" ? result.body.message : outcome.message,
      ...(details ? { details } : {}),
      ...(result.status === 200 && !result.body.executionId ? { idle: true } : {}),
      ...(warning ? { warning } : {}),
    };
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    recordFailedStart(task, { message }, opts.trigger);
    outcome = { status: 500, message };
    throw err;
  } finally {
    // 到这里要么已经注册进 running，要么是提前失败返回；占位都可以放掉了。
    // 结果一并交给 registry：启动期间就连上日志流的人靠它知道任务是起来了还是没起来
    releaseTaskStart(taskId, outcome);
  }
}

/**
 * 起不来也要进历史。cookie 失效、封控、目录不存在这些最常见的失败都发生在拉目录树阶段，
 * 以前只在响应里说一句，历史页看不到"为什么没跑"——定时触发的更是无人知晓。
 * "无事可做"的 200 不算失败，照旧不留记录，不然每 30 分钟一条空记录。
 */
function recordFailedStart(task: TaskDefinition, body: Record<string, unknown>, trigger?: TaskTrigger): void {
  const message = typeof body.message === "string" && body.message ? body.message : "启动失败";
  const details = typeof body.details === "string" && body.details ? `：${body.details}` : "";
  const issue = body.issue === "auth" || body.issue === "blocked" || body.issue === "gone" ? body.issue : undefined;
  const reason = `${message}${details}`;
  void notify({ type: "task-start-failed", task, reason, trigger, issue: issueFromDrive(issue) });
  // 账号问题记进账号状态：账户页、侧栏角标、任务页的账号徽标看得见；执行记录里按整轮停记，日志页给建议和去账户页的链接
  const accountIssue = issue === "auth" || issue === "blocked" ? issue : null;
  if (accountIssue) recordAccountIssue(task.account, accountIssue, "task", { message: reason, source: taskLabel(task) });
  try {
    const execution = createTaskExecution(task.id, {
      account: task.account,
      originPath: task.originPath,
      targetPath: task.targetPath,
      removeExtraFiles: task.removeExtraFiles,
      extraFilesMode: extraFilesModeOf(task),
    });
    completeTaskExecution(execution.id, "failed", { errorMessage: reason, ...(accountIssue ? { stopped: accountStopInfo(accountIssue, reason) } : {}) });
  } catch (err) {
    log.warn({ err, taskId: task.id }, "写入失败的执行记录失败");
  }
}

async function launch(task: TaskDefinition, trigger?: TaskTrigger): Promise<StartTaskResult> {
  const { id, account, originPath, targetPath, strmPrefix } = task;
  const accounts = listAccounts();
  const accountInfo = accounts.find((a) => a.name === account);
  if (!accountInfo) return fail(500, `账号不存在：${account}`);
  const provider = providerFor(accountInfo);

  const saveDir = resolveInDataDir(targetPath);
  if (!saveDir) return fail(400, `targetPath 越出了数据目录: ${targetPath}`);

  const loaded = await loadRemoteEntries(task, provider);
  if ("fail" in loaded) return loaded.fail;

  await fsp.mkdir(saveDir, { recursive: true });

  const settings = readAppSettings();
  const strmExts = extSet(settings.strmExtensions);
  const dlExts = extSet(settings.downloadExtensions);
  const mode = extraFilesModeOf(task);

  const remoteEntries = loaded.entries;
  const local = await compareLocal(task, remoteEntries, saveDir, strmExts, dlExts);
  const localEntries = local.entries;
  let missingLocally = local.missing;
  let extraLocally = local.extra;

  // 双向同步档（.claude/plans/meta-sync.md）：白名单内的文件不走 planSync——它按原名逐字对照，115 把上传的 X.JPG 存成 X.jpg 之后
  // 两边会被当成两个文件，一边下载一边上传。白名单内的全由 meta-sync 的判定定；那一步失败了，这一轮白名单文件一个都不动，strm 照常
  let meta: MetaPlan | null = null;
  let metaError: string | undefined;
  if (mode === "sync") {
    const isMeta = (p: string) => dlExts.has(extOf(p));
    missingLocally = missingLocally.filter((p) => !isMeta(p));
    extraLocally = extraLocally.filter((p) => !isMeta(p));
    if (!supportsMetaSync(provider)) {
      metaError = `${KIND_LABEL[provider.kind]}还不支持双向同步，元数据这一轮没动`;
    } else {
      try {
        meta = await planMetaSync({ task, provider, saveDir, remoteEntries, localEntries, respell: local.respell, anySpelling: local.anySpelling, strmExts, dlExts });
      } catch (err) {
        metaError = err instanceof Error ? err.message : String(err);
        log.warn({ err, taskId: id }, "双向同步这一步失败，元数据这一轮没动");
      }
    }
  }

  const warnings: string[] = [];
  if (metaError) warnings.push(`双向同步这一步没做成：${metaError}`);
  // 一轮要删的本地元数据太多：第一次碰到只提醒、记下时间（这一轮连 strm 的清理一起不做）；
  // 过了 MASS_DELETE_CONFIRM_MS 再碰到还是这样，当网盘上真删了，照删。这一轮不再这样就把记下的清掉
  let massHeld = false;
  let massConfirmedSince: number | null = null;
  if (meta?.massDelete) {
    const pending = readMassDeletePending(id);
    if (pending && Date.now() - pending.since >= MASS_DELETE_CONFIRM_MS) massConfirmedSince = pending.since;
    else {
      massHeld = true;
      if (!pending) writeMassDeletePending(id, { since: Date.now(), count: meta.massDeleteCandidates.length });
    }
  } else if (meta) {
    clearMassDeletePending(id);
  }
  const metaDeleteLocal = massConfirmedSince !== null ? (meta?.massDeleteCandidates ?? []) : (meta?.deleteLocal ?? []);
  // 执行记录里双向同步那一行的提醒：要删太多时换成带「30 分钟后照删」/「照删了」的说法
  let metaWarning = meta?.warning;
  let deleted = 0;
  const toDelete = mode === "ignore" ? [] : [...extraLocally, ...metaDeleteLocal];
  if (remoteEntries.length === 0 && toDelete.length > 0) {
    // 远端一个文件都没有而本地有一堆，十有八九是导出出了问题（空导出、解析没对上），
    // 不是用户真把网盘清空了。删错的代价是整个库，宁可跳过；真要清空有"清空目录"
    const w = `远端目录为空而本地有 ${localEntries.length} 个条目，像是目录导出失败，已跳过清理本地多余文件`;
    warnings.push(w);
    log.warn({ taskId: id, local: localEntries.length }, w);
  } else if (massHeld) {
    // 一轮要删的本地元数据太多，像是导出不全：strm 的清理一起跳过。不然下一轮 strm 没了，跟着它的元数据就认不出是孤儿了
    const w = `${meta?.warning ?? "这一轮要删的本地元数据太多，没删"}；要是网盘上真删了，${Math.round(MASS_DELETE_CONFIRM_MS / 60_000)} 分钟后的下一轮还是这样就照删`;
    warnings.push(w);
    metaWarning = w;
    log.warn({ taskId: id }, w);
  } else {
    if (massConfirmedSince !== null) {
      const w = `这一轮删了 ${metaDeleteLocal.length} 个本地元数据（本地一共 ${meta?.local.size ?? 0} 个）：从 ${new Date(massConfirmedSince).toLocaleString("zh-CN", { hour12: false })} 那一轮起每轮都是这样，按网盘上真删了处理`;
      warnings.push(w);
      metaWarning = w;
      log.warn({ taskId: id, count: metaDeleteLocal.length }, w);
      clearMassDeletePending(id);
    } else if (meta?.warning) warnings.push(meta.warning);
    if (toDelete.length > 0) {
      await removeExtraFiles(toDelete, saveDir);
      deleted = toDelete.length;
    }
  }
  // strm 一清，跟着它走的 nfo、缩略图就没有线索了。这一轮没轮到处理的（那一步失败了、刚改过的先不动），把「这个视频没了」记到下一轮，
  // 不然会被当成本地新加的传回网盘。远端清单是空的那种一个都没删，原来记着的也别动
  if (mode === "sync" && remoteEntries.length > 0 && supportsMetaSync(provider)) {
    const removed = new Set(massHeld ? [] : toDelete);
    writeGoneStrm(
      id,
      goneStillNeeded({
        gone: [...readGoneStrm(id), ...[...removed].filter((p) => extOf(p) === ".strm").map(local.respell)],
        remotePaths: remoteEntries,
        strmExts,
        localMeta: localEntries.filter((p) => dlExts.has(extOf(p)) && !removed.has(p)).map(local.respell),
        anySpelling: local.anySpelling,
      }),
    );
  }
  const warning = warnings.length > 0 ? warnings.join("；") : undefined;

  const strmFiles = missingLocally.filter((fp) => strmExts.has(extOf(fp)));
  // 要下载的：网盘上的相对路径 + 落到本地的相对路径。双向同步覆盖本地时两边大小写可能不同（本地 X.JPG、网盘 X.jpg），用本地的名字写
  // 本地本来没有的，落到的地方却已经有了、或者已经有一份要下到那里：网盘上两个看着一样的目录里各有一份，本地只放得下一份，不拿另一份盖掉它
  const taken = new Set(localEntries);
  const metaItems = (meta?.downloads ?? []).flatMap((d) => {
    const at = local.locate(d.local);
    if (!meta?.local.has(d.local) && taken.has(at)) return [];
    taken.add(at);
    return [{ ...d, local: at }];
  });
  const metaDownloads = new Map(metaItems.map((d) => [d.local, d]));
  const downloadItems = [
    ...missingLocally.filter((fp) => dlExts.has(extOf(fp))).map((fp) => ({ remote: fp, local: local.locate(fp) })),
    ...metaItems.map((d) => ({ remote: d.remote, local: d.local })),
  ];
  const uploads = meta?.uploads ?? [];
  const metaDeleted = meta && !massHeld && remoteEntries.length > 0 ? metaDeleteLocal.length : 0;
  // 照删了的那一轮，「要删的太多、跳过」那个计数不对了
  const metaSkipped = meta && massConfirmedSince !== null ? Object.fromEntries(Object.entries(meta.skipped).filter(([k]) => k !== "mass-delete")) : meta?.skipped;
  /** 双向同步这一轮的摘要；finished 是下载成功的本地路径；notQueued：排了上传却不交给后台上传的原因（整轮停了） */
  const metaSummary = (finished: ReadonlySet<string>, notQueued?: string): MetaSyncSummary | undefined => {
    if (mode !== "sync") return undefined;
    const overwritten = [...metaDownloads.values()].filter((d) => meta?.local.has(d.local) && finished.has(d.local)).length;
    return {
      overwritten,
      deletedLocal: metaDeleted,
      ...(metaSkipped && Object.keys(metaSkipped).length > 0 ? { skipped: metaSkipped } : {}),
      ...(metaError ? { error: metaError } : {}),
      ...(metaWarning ? { warning: metaWarning } : {}),
      ...(uploads.length > 0
        ? { upload: { planned: uploads.length, uploaded: 0, replaced: 0, failed: 0, skipped: 0, ...(notQueued ? { state: "stopped" as const, reason: notQueued } : { state: "running" as const }) } }
        : {}),
    };
  };

  const total = strmFiles.length + downloadItems.length;
  if (total === 0) {
    // 只清了本地多余的文件也要让媒体库知道
    if (deleted > 0) refreshEmbyNow("清理了本地多余文件");
    // 双向同步排了上传、删了本地元数据，或者这一步出了问题：留一条执行记录，上传的进度和结果写在里面。只是跳过了几个不算
    if (mode === "sync" && (uploads.length > 0 || metaDeleted > 0 || warning)) {
      const execution = createTaskExecution(id, { account, originPath, targetPath, removeExtraFiles: task.removeExtraFiles, extraFilesMode: mode });
      completeTaskExecution(execution.id, "completed", { totalFiles: 0, downloadedFiles: 0, deletedFiles: deleted, meta: metaSummary(new Set()), ...(warning ? { errorMessage: warning } : {}) });
      if (meta) submitMetaUploads({ task, executionId: execution.id, uploads });
    } else if (meta) {
      // 新清单是空的：上一轮还没传完的也不用传了（剩下的这一轮看都已经一致）
      submitMetaUploads({ task, executionId: null, uploads: [] });
    }
    return { status: 200, body: { message: "no files to download", warning, ...(uploads.length > 0 ? { metaUploads: uploads.length } : {}) } };
  }

  const subject = new Subject<DownloadProgress>();
  const perFile = new Map<string, number>([...strmFiles, ...downloadItems.map((d) => d.local)].map((fp) => [fp, 0]));
  const execution = createTaskExecution(id, { account, originPath, targetPath, removeExtraFiles: task.removeExtraFiles, extraFilesMode: mode });
  updateTaskExecution(execution.id, {
    summary: { totalFiles: total, downloadedFiles: 0, deletedFiles: deleted },
  });

  const running: RunningTask = { subject, subscription: new Subscription(), logs: [], executionId: execution.id };
  registerRunningTask(id, running);
  void notify({ type: "task-start", task, total, trigger });

  // 落库的日志攒批写；取消时随订阅一起 flush（见下面的 subscription.add）
  const history = new LogBatcher((lines) => addLogsToTaskExecution(execution.id, lines));
  const pushLog = (log: DownloadProgress) => {
    // 被取消之后不再往流里写：订阅者早就收到 done 了
    if (getRunningTask(id) !== running) return;
    const line = JSON.stringify(log);
    running.logs.push(line);
    if (running.logs.length > 20000) running.logs.shift();
    subject.next(log);
    // 历史只留有价值的行：开始、单个文件完成/失败、任务级错误、结束；每一步进度不落库
    if (log.start || (log.filePath && (log.percent === 100 || log.error)) || log.done || log.error) history.push(line);
  };

  // 第一条事件：总数和两类各多少。晚打开日志页的人从回放里也能拿到
  pushLog({ start: true, total, strmTotal: strmFiles.length, downloadTotal: downloadItems.length, at: Date.now() });

  // 总进度用累计值：每来一个事件就把 perFile 全部加一遍是 O(n)，几万个文件就是 O(n²)
  let sumPercent = 0;
  const finished = new Set<string>();
  const failedFiles: string[] = [];
  const overall = () => (total > 0 ? (sumPercent / total).toFixed(2) : "100.00");
  running.stats = () => ({ total, finished: finished.size, failed: failedFiles.length, percent: overall() });
  const recentFailures: FailedFileBrief[] = [];
  running.recentFailures = recentFailures;
  const report = (p: { filePath?: string; percent?: number }, kind: "strm" | "download") => {
    const fp = p.filePath!;
    const pct = Math.min(100, Math.max(0, p.percent ?? 0));
    sumPercent += pct - (perFile.get(fp) ?? 0);
    perFile.set(fp, pct);
    pushLog({ filePath: fp, kind, percent: pct, overallPercent: overall() });
  };
  /**
   * 完成以流 complete 为准，不看 percent 到没到 100：下载流在最后一个 chunk 到手时就发 100，
   * 那时 .part 还没改名；改名失败会再走 failOne，按 percent 算的话同一个文件既算完成又算失败
   */
  const finishOne = (filePath: string) => {
    finished.add(filePath);
    // 双向同步下载（含覆盖本地）落盘了：两边一致，记一笔
    const md = metaDownloads.get(filePath);
    if (md) void recordMetaDownload(id, saveDir, md.local, md.remoteId, md.remoteHash).catch((err) => log.warn({ err, taskId: id, file: filePath }, "双向同步的记录没写进去"));
  };
  /** 失败按类别计数，以及每一类的建议（摘要里给数量最多那一类的） */
  const failures: Partial<Record<FileFailureKind, number>> = {};
  const adviceByKind: Partial<Record<FileFailureKind, string>> = {};
  /** 整轮停：第一个整轮级的失败记在这里，stop$ 让 merge 走正常的 complete 收尾（进行中的下载随之中止） */
  let stopping: FileFailure | null = null;
  const stop$ = new Subject<void>();
  let finishedRun = false;
  /**
   * 单个文件失败：分类、记一行（带人话说明和建议）、计数，任务继续。
   * 以前下载那条流没有接住，一个文件 404 会把整条 merge 炸掉：剩下的下载全部中止，
   * 历史里 downloadedFiles 记 0，错误信息里连是哪个文件都没有。
   * 磁盘满 / 没权限 / 只读 / 登录失效 / 风控是整轮的事，第一次出现就停，不再逐个文件失败
   */
  const failOne = (filePath: string, kind: "strm" | "download", err: unknown) => {
    const f = classifyFileFailure(err, { relPath: filePath, kind, provider });
    // 写文件前就判定写不进去的（文件名过长）带 attempted=false：日志页标「没去碰文件系统」
    const attempted = (err as { attempted?: boolean } | null)?.attempted !== false;
    failedFiles.push(filePath);
    recentFailures.push({ file: filePath, message: f.message, ...(f.advice ? { advice: f.advice } : {}) });
    if (recentFailures.length > RECENT_FAILURES_KEPT) recentFailures.shift();
    failures[f.kind] = (failures[f.kind] ?? 0) + 1;
    adviceByKind[f.kind] ??= f.advice;
    pushLog({ filePath, kind, error: f.detail, reason: f.kind, message: f.message, advice: f.advice, ...(f.action ? { action: f.action } : {}), ...(attempted ? {} : { attempted: false }) });
    if (f.scope === "task" && !stopping) {
      stopping = f;
      log.warn({ taskId: id, reason: f.kind }, `同步中止：${f.message}`);
      // 登录失效 / 风控记进账号状态（磁盘满、没权限那些是本机的事，不记）
      if (f.kind === "auth" || f.kind === "blocked") recordAccountIssue(task.account, f.kind, "task", { message: f.detail, source: taskLabel(task) });
      stop$.next();
    }
    return EMPTY;
  };
  const topAdvice = (): string | undefined => {
    const top = (Object.entries(failures) as Array<[FileFailureKind, number]>).filter(([k]) => adviceByKind[k]).sort((a, b) => b[1] - a[1])[0];
    return top ? adviceByKind[top[0]] : undefined;
  };
  const finish = (status: "completed" | "failed", fatal?: string) => {
    if (finishedRun) return;
    finishedRun = true;
    // 整轮停：没轮到的文件不算失败，结论是原因 + 建议 + 未尝试数
    const stopped: TaskStopInfo | undefined = stopping && status === "failed"
      ? { reason: stopping.kind, message: stopping.message, advice: stopping.advice, remaining: Math.max(0, total - finished.size - failedFiles.length) }
      : undefined;
    const summary = failedFiles.length > 0 ? summarizeFailures(failures, failedFiles) : undefined;
    const message = stopped ? `${stopped.message}；${stopped.advice}${stopped.remaining > 0 ? `（未尝试 ${stopped.remaining} 个）` : ""}` : (fatal ?? summary);
    // 流本身炸了（fatal）时别把之前个别文件的建议挂上去，那和死因无关
    const advice = stopped ? stopped.advice : fatal ? undefined : topAdvice();
    void notify({
      type: "task-done", task, status, total, finished: finished.size, failed: failedFiles.length,
      durationMs: Date.now() - execution.startTime, message, advice: stopped ? undefined : advice,
    });
    pushLog({
      done: true, status, total, finished: finished.size, failed: failedFiles.length,
      overallPercent: overall(), message, ...(stopped ? { stopped } : {}), at: Date.now(),
    });
    // 落库的日志写不进去（磁盘满、库锁着）不能把收尾掐断，不然任务永远挂在 running
    try {
      history.flush();
    } catch (err) {
      log.warn({ err, taskId: id }, "执行日志落库失败");
    }
    subject.complete();
    // 整轮停了就不交给后台上传（见下面），记录里别写「上传中」：没人会再来改它
    const metaDone = metaSummary(finished, stopped ? `这一轮同步整轮停了，没开始传：${stopped.message}` : undefined);
    completeTaskExecution(execution.id, status, {
      totalFiles: total, downloadedFiles: finished.size, failedFiles: failedFiles.length, errorMessage: message,
      ...(failedFiles.length > 0 ? { failures, recentFailures } : {}), ...(advice ? { advice } : {}), ...(stopped ? { stopped } : {}),
      ...(metaDone ? { meta: metaDone } : {}),
    });
    unregisterRunningTask(id);
    // 本地这边做完了（执行记录写完、任务锁放了）再交给后台上传：不拖住同步，也不挡下一轮定时同步。
    // 整轮停（账号失效、风控、磁盘满）就不交了：传也是撞同一面墙，下一轮重新算
    if (meta && !stopped) submitMetaUploads({ task, executionId: execution.id, uploads });
  };
  // 取消（界面按钮、进程退出）时由 registry 调：退订已经中止了下载，这里只管把账记平
  running.onCancel = (reason) => {
    history.flush();
    completeTaskExecution(execution.id, "cancelled", {
      totalFiles: total, downloadedFiles: finished.size, failedFiles: failedFiles.length, errorMessage: reason,
      ...(recentFailures.length > 0 ? { recentFailures } : {}),
    });
    void notify({
      type: "task-done", task, status: "cancelled", total, finished: finished.size, failed: failedFiles.length,
      durationMs: Date.now() - execution.startTime, message: reason,
    });
  };

  // strm 只是写一个小文本文件，不限流；但几万个也别一口气全扔出去
  const strm$ = from(strmFiles).pipe(
    mergeMap(
      (filePath) =>
        downloadOrCreateStrm(`${originPath}/${filePath}`, path.join(saveDir, local.locate(toStrmPath(filePath))), {
          asStrm: true,
          displayPath: filePath,
          strmPrefix,
          enablePathEncoding: task.enablePathEncoding,
        }).pipe(
          // 本地临时错误（打开文件数超限、NFS 抖一下）隔一秒再写一次；其余不重试
          retry({ count: 1, delay: (err: unknown) => (classifyFileFailure(err, { relPath: filePath, kind: "strm", provider }).retryable ? timer(1000) : throwError(() => err)) }),
          tap({ next: (p) => report(p, "strm"), complete: () => finishOne(filePath) }),
          catchError((err: unknown) => failOne(filePath, "strm", err)),
        ),
      32,
    ),
  );

  // 真正要下载的文件走账号级限流；取直链失败和下载失败都算这一个文件的失败。
  // 同时在管线里的文件数跟着设置走：下载并发那么多个在下，另有接口并发那么多个在取直链——
  // 再多只是让取好的直链干等下载槽位（以前写死 10，下载并发设得比它大也没用）
  const { requestConcurrency, downloadConcurrency } = throttleSettings();
  const download$ = from(downloadItems).pipe(
    mergeMap(
      ({ remote, local: filePath }) =>
        defer(() => {
          // 取直链是 Promise，本身不认退订；挂上 signal，取消时进行中的接口请求掐断、排在限流器里的不再发
          const abort = new AbortController();
          return from(
            resolveDownload(`${originPath}/${remote}`, account, accounts, { signal: abort.signal }),
          ).pipe(finalize(() => abort.abort()));
        }).pipe(
          // 夸克的直链要带 cookie 等头才取得到，其它类型 headers 为空
          mergeMap(({ url, headers }) =>
            downloadOrCreateStrmLimited(url, path.join(saveDir, filePath), account, {
              asStrm: false,
              displayPath: filePath,
              headers,
              provider,
            }),
          ),
          tap({ next: (p) => report(p, "download"), complete: () => finishOne(filePath) }),
          catchError((err: unknown) => failOne(filePath, "download", err)),
        ),
      downloadConcurrency + requestConcurrency,
    ),
  );

  // 两条一起跑完才算完成：以前 strm 那条不在订阅里，纯 strm 的任务会在文件还没写完时就报"完成"。
  // 整轮停（stop$）让 merge 直接 complete：进行中的下载随之退订，收尾和正常结束走同一处
  running.subscription = merge(strm$, download$).pipe(takeUntil(stop$)).subscribe({
    complete: () => {
      finish(failedFiles.length > 0 ? "failed" : "completed");
      // 失败的只是个别文件（或者整轮停在半路），写好的那些一样要让媒体库看到；开头清掉的本地多余文件也是
      if (finished.size > 0 || deleted > 0 || failedFiles.length === 0) refreshEmbyNow(stopping ? "同步中止" : "全量任务完成");
    },
    error: (err: Error) => {
      // 单个文件的失败都在上面接住了，走到这里是流本身出了意外
      pushLog({ error: err.message });
      finish("failed", err.message);
    },
  });
  // 退订（取消、进程退出）时把还没落库的行写掉；正常结束时上面已经 flush 过，这里是空操作
  running.subscription.add(() => history.flush());

  return {
    status: 200,
    body: {
      message: `${total} files to download`,
      taskId: id,
      executionId: execution.id,
      // 结构化的个数：别从上面那句英文里抠
      total,
      extraFilesCount: extraLocally.length,
      willDeleteExtraFiles: mode !== "ignore",
      ...(uploads.length > 0 ? { metaUploads: uploads.length } : {}),
      warning,
    },
  };
}

