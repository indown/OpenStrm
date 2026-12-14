import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { TaskDefinition } from "@openstrm/shared";
import { deleteTask, getTask, insertTask, listTasks, updateTask } from "../../db/repositories/tasks.js";
import { clearMetaSyncState } from "../../db/repositories/meta-sync.js";
import { extraFilesModeOf, extraFilesPatch } from "../../lib/extra-files-mode.js";
import { KIND_LABEL, providerForAccount } from "../../services/drive/registry.js";
import { supportsMetaSync } from "../../services/meta-sync/plan.js";
import { metaUploadStatus, stopMetaUploads } from "../../services/meta-sync/uploader.js";
import { isTaskRunning, listRunningTaskIds } from "../../services/task/registry.js";
import { getLatestExecutions } from "../../services/task-history.js";
import { copyBlockFor } from "../../services/copy/paths.js";
import { HttpError } from "../../lib/http-error.js";
import { parse } from "../../lib/validate.js";
import { taskInputSchema, taskPatchSchema } from "../../schemas/entities.js";

const idQuerySchema = z.object({ id: z.string().min(1, "Task ID required") });

/** 选了双向同步：这个账号的网盘得能传、能按扩展名列元数据（看 Provider 的能力，不按账号类型分叉） */
function assertMetaSyncSupported(task: Pick<TaskDefinition, "account" | "extraFilesMode" | "removeExtraFiles">): void {
  if (extraFilesModeOf(task) !== "sync") return;
  const provider = providerForAccount(task.account);
  if (!supportsMetaSync(provider)) throw new HttpError(400, `${KIND_LABEL[provider.kind]}还不支持双向同步，选「删除」或「忽略」`);
}

/**
 * 双向同步的后台上传和「上次一致时的记录」都跟着任务的账号、两个目录走：切出双向同步档、改了其中任何一样，
 * 正在传的停掉、记录清掉（记录是按相对路径记的，换了目录就对不上了）
 */
function resetMetaSyncIfNeeded(before: TaskDefinition, after: TaskDefinition): void {
  const wasSync = extraFilesModeOf(before) === "sync";
  const moved = before.account !== after.account || before.originPath !== after.originPath || before.targetPath !== after.targetPath;
  if (!wasSync || (extraFilesModeOf(after) === "sync" && !moved)) return;
  stopMetaUploads(after.id, moved ? "任务的账号或目录改了" : "任务不再是双向同步档");
  clearMetaSyncState(after.id);
}

/**
 * 任务定义的增删改查。
 *
 * 302 的挂载路径不再写进 settings.mediaMountPath：代理侧直接从「开了 302 的任务」
 * 现算（services/resolve/direct-link.ts），删任务、关 302 时它自然消失，
 * 不会像以前那样只增不减。
 */
export default async function (fastify: FastifyInstance) {
  // 定时任务跟着任务定义走。以前只在启动时同步一次，改了 cron 表达式要重启才生效
  const resyncCron = () => fastify.cron.syncFromConfig();

  /** 任务定义 + 运行态 + 上次执行 + 下次定时：列表页一次拿齐，不用每行再查历史 */
  fastify.get("/api/task", { preHandler: [fastify.authenticate], config: { agentScope: "read" } }, async () => {
    const running = new Set(listRunningTaskIds());
    const latest = getLatestExecutions();
    const nextRuns = new Map(fastify.cron.listJobs().map((j) => [j.taskId, j.nextRun]));
    // 要复制的话卡在哪（null = 能复制）：开着复制却没配齐时列表上要看得出来，转存弹框的勾选框也按它；
    // copyBlockedAt 是去设置页哪儿改（「网盘挂载」里那一家的面板、「复制」一节，null = 不在设置页），徽标按它跳
    const copyBlock = copyBlockFor();
    return listTasks().map((task) => {
      const block = copyBlock(task);
      return {
        ...task,
        status: running.has(task.id) ? "processing" : "pending",
        lastRun: latest.get(task.id) ?? null,
        nextRunAt: nextRuns.get(task.id) ?? null,
        copyBlocked: block?.reason ?? null,
        copyBlockedAt: block?.spot ?? null,
        // 元数据双向同步的后台上传在跑：卡片上显示进度
        metaUpload: metaUploadStatus(task.id),
      };
    });
  });

  fastify.post("/api/task", { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const input = parse(taskInputSchema, request.body);
    assertMetaSyncSupported({ ...input, ...extraFilesPatch(null, input) });
    const task = insertTask({ ...input, id: randomUUID() });
    resyncCron();
    return reply.code(201).send(task);
  });

  fastify.put("/api/task", { preHandler: [fastify.authenticate] }, async (request) => {
    const { id, ...patch } = parse(taskPatchSchema, request.body);
    const before = getTask(id);
    if (!before) throw new HttpError(404, "Task not found");
    assertMetaSyncSupported({ ...before, ...patch, ...extraFilesPatch(before, patch) });
    const updated = updateTask(id, patch);
    if (!updated) throw new HttpError(404, "Task not found");
    resetMetaSyncIfNeeded(before, updated);
    resyncCron();
    return updated;
  });

  fastify.delete("/api/task", { preHandler: [fastify.authenticate] }, async (request) => {
    const { id } = parse(idQuerySchema, request.query, "query");
    // 删了定义任务还在跑：进度流、执行记录都成了没主的；先取消再删
    if (isTaskRunning(id)) throw new HttpError(409, "任务正在运行，先取消再删除");
    if (!deleteTask(id)) throw new HttpError(404, "Task not found");
    stopMetaUploads(id, "任务删了");
    clearMetaSyncState(id);
    resyncCron();
    return { success: true };
  });
}
