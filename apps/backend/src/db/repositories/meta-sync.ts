/**
 * 元数据双向同步「上次两边一致时的样子」（表 meta_sync_state）。只当缓存用，删了照样能跑，见 schema.ts 的注释。
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../client.js";
import { KEY } from "../keys.js";
import { metaSyncState } from "../schema.js";
import { deleteKv, readKv, writeKv } from "./life.js";

export interface MetaSyncRecord {
  /** 本地那边相对任务目录的路径 */
  relPath: string;
  localSize: number;
  /** 毫秒，取整 */
  localMtime: number;
  /** 大写十六进制；没算过是空串 */
  localSha1: string;
  /** 那时网盘上那份的 id */
  remoteId: string;
}

/** SQLite 一条语句的参数有上限，批量删 / 写按这个切 */
const CHUNK = 400;

export function listMetaSyncState(taskId: string): Map<string, MetaSyncRecord> {
  const rows = db.select().from(metaSyncState).where(eq(metaSyncState.taskId, taskId)).all();
  return new Map(
    rows.map((r) => [r.relPath, { relPath: r.relPath, localSize: r.localSize, localMtime: r.localMtime, localSha1: r.localSha1, remoteId: r.remoteId }]),
  );
}

export function upsertMetaSyncState(taskId: string, records: MetaSyncRecord[]): void {
  if (records.length === 0) return;
  db.transaction((tx) => {
    for (const r of records) {
      const values = {
        taskId,
        relPath: r.relPath,
        localSize: r.localSize,
        localMtime: Math.round(r.localMtime),
        localSha1: r.localSha1,
        remoteId: r.remoteId,
      };
      tx.insert(metaSyncState)
        .values(values)
        .onConflictDoUpdate({
          target: [metaSyncState.taskId, metaSyncState.relPath],
          set: { localSize: values.localSize, localMtime: values.localMtime, localSha1: values.localSha1, remoteId: values.remoteId, updatedAt: sql`(unixepoch())` },
        })
        .run();
    }
  });
}

export function deleteMetaSyncState(taskId: string, relPaths: string[]): void {
  if (relPaths.length === 0) return;
  db.transaction((tx) => {
    for (let i = 0; i < relPaths.length; i += CHUNK) {
      tx.delete(metaSyncState)
        .where(and(eq(metaSyncState.taskId, taskId), inArray(metaSyncState.relPath, relPaths.slice(i, i + CHUNK))))
        .run();
    }
  });
}

/** 删任务、任务切出双向同步档、改了账号或目录时整个清掉；返回删了几行 */
export function clearMetaSyncState(taskId: string): number {
  clearMassDeletePending(taskId);
  writeGoneStrm(taskId, []);
  return db.delete(metaSyncState).where(eq(metaSyncState.taskId, taskId)).run().changes;
}

/** 一轮要删的太多、这一轮先没删：第一次碰到的时间和个数 */
export interface MassDeletePending {
  since: number;
  count: number;
}

export function readMassDeletePending(taskId: string): MassDeletePending | null {
  return readKv<MassDeletePending>(KEY.metaMassDelete(taskId));
}

export function writeMassDeletePending(taskId: string, value: MassDeletePending): void {
  writeKv(KEY.metaMassDelete(taskId), value);
}

export function clearMassDeletePending(taskId: string): void {
  deleteKv(KEY.metaMassDelete(taskId));
}

/** 最多记这么多个，新的留下。整个目录删掉的不走这里（本地跟着整个删），一集一集删不到这个数 */
const GONE_KEEP = 2000;

/**
 * 网盘上没了、本地 strm 也已经清掉的视频，记的是 strm 相对任务目录的路径。
 *
 * 判定靠「本地还剩它的 strm」认出 nfo、缩略图跟着的视频没了、该删本地（decide.ts）。可是监控处理删除、改名时当场就把 strm 清了，
 * 双向同步那一步失败的一轮 strm 也照清：线索没了，下一轮会把这些附属文件当成本地新加的传回网盘。
 * 所以清 strm 的同时记在这里，判定时当它还在；本地不再有跟着它的、或者视频又回来了就划掉
 */
export function readGoneStrm(taskId: string): string[] {
  return readKv<string[]>(KEY.metaGoneStrm(taskId)) ?? [];
}

export function writeGoneStrm(taskId: string, rels: readonly string[]): void {
  const kept = [...new Set(rels)].slice(-GONE_KEEP);
  if (kept.length === 0) deleteKv(KEY.metaGoneStrm(taskId));
  else writeKv(KEY.metaGoneStrm(taskId), kept);
}

export function addGoneStrm(taskId: string, rel: string): void {
  writeGoneStrm(taskId, [...readGoneStrm(taskId), rel]);
}
