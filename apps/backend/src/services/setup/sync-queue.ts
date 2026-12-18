/**
 * 引导里一次勾几个目录：同一个账号的任务一个跑完再跑下一个。几个任务同时去拉同一个网盘的目录树，容易撞上风控。
 *
 * 只在内存里排，重启就没了：没轮到的任务还在，页面上写着「还没同步」，再点一次就是。
 * 引导之外（定时、手动点开始）不经过这里，照旧各跑各的；排队时会让着它们。
 *
 * 换了 strm 前缀之后把写出来的改过来也在这里，因为要等同步跑完。没改完的记在 setup.state 里，重启、再同步一次都会接着改。
 */
import { getTask } from "../../db/repositories/tasks.js";
import { messageOf } from "../../lib/errors.js";
import { HttpError } from "../../lib/http-error.js";
import { moduleLogger } from "../../lib/logger.js";
import { events } from "../events.js";
import { refreshEmbyNow } from "../media-server.js";
import { rewrite } from "../strm/manage.js";
import { isTaskRunning, listRunningTaskIds } from "../task/registry.js";
import { startTask } from "../task/runner.js";
import { patchSetupState, readSetupState } from "./state.js";

const log = moduleLogger("setup");

const queue: string[] = [];
/** 没让起跑的任务 → 为什么。任务上有整理在跑时 startTask 直接回绝，不留执行记录，不在这里记下的话页面上看着像没点过 */
const refused = new Map<string, string>();
let listening = false;

function drop(id: string): void {
  const i = queue.indexOf(id);
  if (i !== -1) queue.splice(i, 1);
}

function pump(): void {
  const busy = new Set(listRunningTaskIds().map((id) => getTask(id)?.account));
  for (const id of [...queue]) {
    const task = getTask(id);
    if (!task || isTaskRunning(id)) {
      drop(id);
      continue;
    }
    if (busy.has(task.account)) continue;
    drop(id);
    busy.add(task.account);
    // 别的起不来的原因（账号失效、目录不在）startTask 自己写进执行记录，页面从那里读。回绝的没有 task.finished，接着跑下一个要在这里补
    startTask(id)
      .then((r) => {
        if (r.status === 409 && !isTaskRunning(id)) refused.set(id, String(r.body.message ?? "现在同步不了"));
      })
      .catch((err) => log.warn({ err, taskId: id }, "引导里的同步没跑起来"))
      .finally(pump);
  }
}

function listen(): void {
  if (listening) return;
  listening = true;
  events.on("task.finished", ({ taskId }) => {
    // 事件在任务收尾的调用栈里同步发出来：等它收完再动
    setImmediate(() => {
      try {
        refused.delete(taskId);
        if (taskId in staleStrm()) void rewriteNow(taskId).catch(() => {});
        pump();
      } catch (err) {
        // 进程退出时取消任务也会走到这里，库可能已经关了
        log.debug({ err, taskId }, "同步收尾之后没能接着做");
      }
    });
  });
}

export function enqueueSync(taskIds: string[]): void {
  listen();
  const stale = staleStrm();
  for (const id of taskIds) {
    if (isTaskRunning(id)) continue;
    refused.delete(id);
    // 上次没改成的先接着改：同步只补缺的文件，已经有的 strm 里写着什么它不看
    if (id in stale) void rewriteNow(id).catch(() => {});
    if (!queue.includes(id)) queue.push(id);
  }
  pump();
}

export const isSyncQueued = (taskId: string): boolean => queue.includes(taskId);
export const syncRefusal = (taskId: string): string | undefined => refused.get(taskId);

/* ------------------------------- strm 跟上新前缀 ------------------------------- */

/** 还没跟上的任务 → 上次没改成的原因；空串是还没轮到 */
export const staleStrm = (): Record<string, string> => readSetupState().rewrites ?? {};

function markStale(taskId: string, reason: string | null): void {
  const rewrites = { ...staleStrm() };
  if (reason === null) delete rewrites[taskId];
  else rewrites[taskId] = reason;
  patchSetupState({ rewrites });
}

const rewriting = new Map<string, Promise<void>>();
export const isRewriting = (taskId: string): boolean => rewriting.has(taskId);

/** 同一个任务同时只改一遍。同步跑完、点了再试、刚换过都会来叫，后来的等前一遍；等完还记着没跟上的再来一遍 */
function rewriteNow(taskId: string): Promise<void> {
  const going = rewriting.get(taskId);
  if (going) return going.then(() => (taskId in staleStrm() ? rewriteNow(taskId) : undefined));
  const job = catchUp(taskId).finally(() => rewriting.delete(taskId));
  rewriting.set(taskId, job);
  return job;
}

async function catchUp(taskId: string): Promise<void> {
  try {
    for (let task = getTask(taskId); task; ) {
      const { changed } = await rewrite(task, "", { dryRun: false, whole: true });
      // strm 的内容变了，Emby 要重新扫一遍才认
      if (changed > 0) refreshEmbyNow("改了 strm 前缀");
      const now = getTask(taskId);
      if (now?.strmPrefix === task.strmPrefix) break;
      // 改的这一会儿前缀又换了：刚写进去的已经是旧的
      task = now;
    }
    markStale(taskId, null);
  } catch (err) {
    log.warn({ err, taskId }, "换前缀后改写 strm 失败");
    markStale(taskId, messageOf(err));
    throw err;
  }
}

/** 任务的前缀改了：把已经生成的 strm 改成新的。正在同步的还在按旧前缀往外写，等它跑完再改。有没改成的就抛 */
export async function rewriteStrmOf(taskIds: string[]): Promise<void> {
  listen();
  for (const id of taskIds) markStale(id, "");
  const failed: unknown[] = [];
  for (const id of taskIds) if (!isTaskRunning(id)) await rewriteNow(id).catch((err: unknown) => failed.push(err));
  if (failed.length > 0) {
    throw new HttpError(failed[0] instanceof HttpError ? failed[0].status : 500, `新的位置记下了，生成好的 strm 没全改过来：${messageOf(failed[0])}。再试一次会接着改`);
  }
}

/** 上个进程没改完的接着改，启动时调一次 */
export function resumeRewrites(): void {
  listen();
  for (const id of Object.keys(staleStrm())) if (!isTaskRunning(id)) void rewriteNow(id).catch(() => {});
}
