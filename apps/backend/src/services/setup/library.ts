/**
 * 引导的「片库目录」：勾了哪些网盘目录，各建一个同步任务；以及这些任务的进展。
 * 建出来的就是普通任务，和任务页弹框里建的一样，之后在任务页照常改。
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { AccountInfo, SetupLibraryInput, SetupSource, SetupTask, TaskDefinition } from "@openstrm/shared";
import { getAccount } from "../../db/repositories/accounts.js";
import { getTask, insertTask, listTasks, updateTask } from "../../db/repositories/tasks.js";
import { extraFilesModeOf } from "../../lib/extra-files-mode.js";
import { HttpError } from "../../lib/http-error.js";
import { resolveInDataDir } from "../../paths.js";
import { nameKey, normalizeStrmPrefix } from "../strm/naming.js";
import { getLastStartOutcome, getRunningTask, isTaskRunning } from "../task/registry.js";
import { getLatestExecutions } from "../task-history.js";
import { embyMemory } from "./state.js";
import { enqueueSync, isRewriting, isSyncQueued, rewriteStrmOf, staleStrm, syncRefusal } from "./sync-queue.js";

/** 不挂载时写进 strm 的前缀。Emby 那台机器上没有这个目录，播放代理按它认出是哪个账号的文件 */
export const directPrefix = (account: string): string => `/115/${account}`;

const isHttp = (prefix: string): boolean => /^https?:\/\//i.test(prefix);

/** 「Emby 怎么拿到片子」换成任务上的几个字段 */
function sourceFields(account: AccountInfo, source: SetupSource): Pick<TaskDefinition, "strmPrefix" | "enable302" | "enablePathEncoding"> {
  // 能给直链的只有 115（services/resolve/direct-link.ts 只认 115 账号）
  const canRedirect = account.accountType === "115";
  if (source.mode === "direct") {
    if (!canRedirect) throw new HttpError(400, "只有 115 能直接从网盘播，别的网盘要先挂载给 Emby");
    return { strmPrefix: directPrefix(account.name), enable302: true, enablePathEncoding: false };
  }
  const prefix = normalizeStrmPrefix(source.prefix);
  if (prefix && !isHttp(prefix) && !/^(\/|\\\\|[a-z]:[\\/])/i.test(prefix)) {
    throw new HttpError(400, "挂载目录要写完整，从 / 开始，比如 /mnt/115");
  }
  // 写成网址时按段编码：文件名带空格的，ffmpeg 和苹果系的播放器才打得开
  return { strmPrefix: prefix, enable302: canRedirect && source.enable302, enablePathEncoding: isHttp(prefix) };
}

/** 只收拢斜杠，每一段原样留着：网盘上真有首尾带空格的目录名，115 按路径找目录时一个字符都不能差 */
const cleanPath = (p: string): string => p.split("/").filter((s) => s.trim()).join("/");
/** b 是 a 本身，或者在 a 里面 */
const within = (a: string, b: string): boolean => a !== "" && (b === a || b.startsWith(`${a}/`));

/**
 * 两个本地目录是同一个、或者一个套着另一个。不分大小写：macOS 和 Windows 的盘上 Movies 和 movies 是同一个；
 * 也不分 é 的两种 Unicode 写法，macOS 上同样是一个
 */
function overlaps(a: string, b: string): boolean {
  const [x, y] = [a, b].map((d) => `${nameKey(d)}${path.sep}`) as [string, string];
  return x.startsWith(y) || y.startsWith(x);
}

/**
 * 这个网盘目录在本地放哪：<账号>/<网盘目录>。同步会把目录里网盘上没有的清掉，和别的任务叠在一起就会互相删，所以被占了就换一个。
 * 先勾了「电影/华语」再勾「电影」的不算：本地也是一个套着另一个，两个任务写的是同一份
 */
function freeTarget(account: string, originPath: string, tasks: TaskDefinition[]): string {
  let blocker: TaskDefinition | undefined;
  for (let n = 1; n < 100; n++) {
    const targetPath = `${n === 1 ? account : `${account}-${n}`}/${originPath}`;
    const dir = resolveInDataDir(targetPath);
    if (!dir) throw new HttpError(400, `这个目录没法放到本地：${originPath}`);
    blocker = tasks.find((t) => {
      const other = resolveInDataDir(t.targetPath);
      if (!other || !overlaps(dir, other)) return false;
      const origin = cleanPath(t.originPath);
      const sameTree = t.account === account && within(originPath, origin) && other === path.join(dir, origin.slice(originPath.length));
      return !sameTree || extraFilesModeOf(t) !== "delete";
    });
    if (!blocker) return targetPath;
  }
  throw new HttpError(400, `任务「${blocker!.originPath}」把整个数据目录当成了自己的本地目录，放在里面的会被它当多余的删掉。先到「任务」页给它换一个本地目录`);
}

/** 勾的目录各建一个任务并排上队。已经有任务在同步它（或者它的上级）的不重复建，接着同步那一个 */
export function createSetupTasks(input: SetupLibraryInput): string[] {
  const account = getAccount(input.account);
  if (!account) throw new HttpError(404, `账号不存在：${input.account}`);
  const fields = sourceFields(account, input.source);
  const tasks = listTasks();
  const wanted = new Map(input.dirs.map((d) => [cleanPath(d.path), d.libraryType]));
  if (wanted.has("")) throw new HttpError(400, "要选网盘里的某个目录，不能是整个网盘");

  // 先把每一个都算好再写库：有一个不行就一个都不建
  const plan = [...wanted].map(([originPath, libraryType]) => {
    const covering = tasks.find((t) => t.account === account.name && within(cleanPath(t.originPath), originPath));
    if (covering) return { id: covering.id, task: null };
    const targetPath = freeTarget(account.name, originPath, tasks);
    const id = randomUUID();
    const task: TaskDefinition = {
      id,
      account: account.name,
      accountType: account.accountType,
      originPath,
      targetPath,
      strmType: "local",
      extraFilesMode: "delete",
      cronExpression: "",
      organize: { libraryType },
      copyToOpenlist: { enabled: false },
      ...fields,
    };
    // 这一次一起勾的也要互相避开
    tasks.push(task);
    return { id, task };
  });
  for (const { task } of plan) if (task) insertTask(task);
  const ids = [...new Set(plan.map((p) => p.id))];
  enqueueSync(ids);
  return ids;
}

/** 换一种拿片子的办法（多半是挂载目录填错了）：改任务，已经生成的 strm 跟着改 */
export async function changeSource(taskIds: string[], source: SetupSource): Promise<void> {
  const plan = taskIds.map((id) => {
    const task = getTask(id);
    if (!task) throw new HttpError(404, "任务不存在");
    const account = getAccount(task.account);
    if (!account) throw new HttpError(400, `任务的账号不在了：${task.account}`);
    return { id, fields: sourceFields(account, source) };
  });
  for (const { id, fields } of plan) updateTask(id, fields);
  await rewriteStrmOf(plan.map((p) => p.id));
}

export function listSetupTasks(): SetupTask[] {
  const latest = getLatestExecutions();
  const stale = staleStrm();
  const own = new Set(embyMemory().ownLibraries);
  return listTasks().map((task): SetupTask => {
    const base = {
      id: task.id,
      account: task.account,
      accountType: task.accountType ?? getAccount(task.account)?.accountType ?? "",
      originPath: task.originPath,
      targetPath: task.targetPath,
      strmPrefix: task.strmPrefix ?? "",
      enable302: task.enable302 === true,
      libraryType: task.organize?.libraryType ?? "mixed",
      ownLibrary: own.has(task.id),
    };
    if (isTaskRunning(task.id)) {
      const stats = getRunningTask(task.id)?.stats?.();
      return { ...base, state: "running", done: stats?.finished ?? 0, total: stats?.total ?? 0, message: "" };
    }
    if (isSyncQueued(task.id)) return { ...base, state: "queued", done: 0, total: 0, message: "" };
    if (isRewriting(task.id)) return { ...base, state: "running", done: 0, total: 0, message: "正在把生成好的 strm 改成新的位置" };
    if (stale[task.id]) return { ...base, state: "failed", done: 0, total: 0, message: `网盘的位置改了，生成好的 strm 没跟着改过来：${stale[task.id]}` };
    const refusal = syncRefusal(task.id);
    if (refusal) return { ...base, state: "failed", done: 0, total: 0, message: refusal };
    const run = latest.get(task.id);
    // 「没有要处理的」那次不进执行历史：它比最近一条记录新的话，说的是它
    const start = getLastStartOutcome(task.id);
    if (start?.idle && start.at > (run?.startTime ?? 0)) return { ...base, state: "idle", done: 0, total: 0, message: start.warning ?? "" };
    if (!run) return { ...base, state: "never", done: 0, total: 0, message: "" };
    const counts = { done: run.summary.downloadedFiles, total: run.summary.totalFiles };
    if (run.status === "completed") return { ...base, ...counts, state: "ok", message: "" };
    if (run.status === "cancelled") return { ...base, ...counts, state: "failed", message: "上次同步被取消了" };
    if (run.status === "failed") return { ...base, ...counts, state: "failed", message: run.summary.errorMessage ?? "上次同步失败" };
    return { ...base, ...counts, state: "running", message: "" };
  });
}
