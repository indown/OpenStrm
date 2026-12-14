import type { ExtraFilesMode, MetaUploadSummary, TaskExecutionHistory, TaskExecutionSummary } from "@openstrm/shared";
import * as repo from "../db/repositories/task-history.js";

export function createTaskExecution(
  taskId: string,
  taskInfo: { account: string; originPath: string; targetPath: string; removeExtraFiles?: boolean; extraFilesMode?: ExtraFilesMode },
): TaskExecutionHistory {
  const execution: TaskExecutionHistory = {
    id: `${taskId}_${Date.now()}`,
    taskId,
    startTime: Date.now(),
    status: "running",
    logs: [],
    summary: { totalFiles: 0, downloadedFiles: 0, deletedFiles: 0 },
    taskInfo: {
      account: taskInfo.account,
      originPath: taskInfo.originPath,
      targetPath: taskInfo.targetPath,
      removeExtraFiles: taskInfo.removeExtraFiles || false,
      ...(taskInfo.extraFilesMode ? { extraFilesMode: taskInfo.extraFilesMode } : {}),
    },
  };
  repo.insert(execution);
  return execution;
}

export function updateTaskExecution(executionId: string, updates: Partial<TaskExecutionHistory>): void {
  repo.update(executionId, updates);
}

export function addLogsToTaskExecution(executionId: string, lines: string[]): void {
  repo.appendLogs(executionId, lines);
}

/**
 * 只改摘要里双向同步的上传进度（其余字段原样留着）：后台上传在同步结束之后才跑，写的是那次已经结束的执行记录。
 * 这次执行没有双向同步的摘要（理论上不会）就补一个空壳
 */
export function patchMetaUpload(executionId: string, patch: Partial<MetaUploadSummary>): void {
  repo.patchSummary(executionId, (summary) => {
    const meta = summary.meta ?? { overwritten: 0, deletedLocal: 0 };
    const upload: MetaUploadSummary = { planned: 0, uploaded: 0, replaced: 0, failed: 0, skipped: 0, state: "running", ...meta.upload, ...patch };
    return { ...summary, meta: { ...meta, upload } };
  });
}

export function completeTaskExecution(
  executionId: string,
  status: "completed" | "failed" | "cancelled",
  summary?: Partial<TaskExecutionHistory["summary"]>,
): void {
  repo.complete(executionId, status, summary);
}

/** 列表不带 logs；要看日志走 getTaskExecution */
export function getTaskHistory(taskId: string): TaskExecutionSummary[] {
  return repo.getByTaskId(taskId);
}

export function getAllTaskHistory(): TaskExecutionSummary[] {
  return repo.getAll();
}

/** 按任务 / 状态 / 起始时间取最近几条和总数（不带 logs） */
export function queryTaskHistory(q: repo.HistoryQuery): { rows: TaskExecutionSummary[]; total: number } {
  return repo.query(q);
}

/** 一次执行的摘要，不带 logs */
export function getTaskExecutionSummary(executionId: string): TaskExecutionSummary | undefined {
  return repo.getSummaryById(executionId);
}

/** taskId → 最近一次执行 */
export function getLatestExecutions(): Map<string, TaskExecutionSummary> {
  return new Map(repo.getLatestPerTask().map((e) => [e.taskId, e]));
}

export function getTaskExecution(executionId: string): TaskExecutionHistory | undefined {
  return repo.getById(executionId);
}

export function deleteTaskExecution(executionId: string): void {
  repo.remove(executionId);
}

export function deleteAllHistory(): void {
  repo.removeAll();
}

const HISTORY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** 每条记录最多带几千行日志，不清的话这张表只增不减。启动时和之后每天各跑一次 */
export function cleanupOldHistory(): void {
  repo.cleanupOlderThan(Date.now() - HISTORY_RETENTION_MS);
}

/** 运行中的任务只存在于内存，进程重启后历史里不能永远挂着 running */
export function reconcileInterruptedExecutions(): number {
  return repo.failInterrupted("进程重启，执行中断");
}
