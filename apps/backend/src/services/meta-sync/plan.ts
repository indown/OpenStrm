/**
 * 元数据双向同步：一轮同步里准备输入、调判定（decide.ts），顺手刷新「上次一致时的记录」。
 * 只读：不碰网盘写操作、不改本地文件。真动手的在 runner（下载覆盖、删本地）和 uploader（往网盘传）。
 */
import fsp from "node:fs/promises";
import path from "node:path";
import type { TaskDefinition } from "@openstrm/shared";
import { deleteMetaSyncState, listMetaSyncState, readGoneStrm, upsertMetaSyncState, type MetaSyncRecord } from "../../db/repositories/meta-sync.js";
import { mapLimit } from "../../lib/async.js";
import { sha1OfFile } from "../../lib/fs.js";
import type { DriveProvider } from "../drive/types.js";
import { extOf } from "../strm/naming.js";
import { decideMetaSync, type DecideResult, type LocalMetaFile, type MetaStateRecord, type RemoteMetaFile } from "./decide.js";

/** 这个网盘能不能做双向同步：要能传、能按扩展名列出元数据 */
export function supportsMetaSync(provider: DriveProvider): boolean {
  return typeof provider.write?.upload === "function" && typeof provider.listMetaFiles === "function";
}

export interface MetaPlanInput {
  task: TaskDefinition;
  provider: DriveProvider;
  /** 本地任务目录（绝对路径） */
  saveDir: string;
  /** 这一轮的远端清单（listSubtree，已去掉暂存区），相对任务目录 */
  remoteEntries: readonly string[];
  /** 这一轮的本地清单（文件 + 顶层空目录，已去掉暂存区），相对任务目录 */
  localEntries: readonly string[];
  /** 本地的一项换成网盘的写法（strm/local-names.ts）；写法都一样的不给 */
  respell?: (local: string) => string;
  /** 见 DecideInput */
  anySpelling?: boolean;
  strmExts: ReadonlySet<string>;
  /** 白名单 = 下载扩展名 */
  dlExts: ReadonlySet<string>;
  signal?: AbortSignal;
  now?: number;
}

export interface MetaPlan extends DecideResult {
  /** 本地白名单文件的大小和修改时间（下载覆盖之后要据此判断「本地原来有没有」） */
  local: Map<string, LocalMetaFile>;
}

export async function planMetaSync(input: MetaPlanInput): Promise<MetaPlan> {
  const { task, provider, saveDir, dlExts, respell = (p: string) => p } = input;
  if (!provider.listMetaFiles) throw new Error("这种网盘还不支持双向同步");

  // 本地白名单文件：取大小和修改时间（几万个 stat，异步并发着来，别卡事件循环）
  const localRels = input.localEntries.filter((p) => dlExts.has(extOf(p)));
  const stats = await mapLimit(localRels, 16, async (rel): Promise<LocalMetaFile | null> => {
    try {
      const st = await fsp.stat(path.join(saveDir, rel));
      return st.isFile() ? { rel, at: respell(rel), size: st.size, mtimeMs: st.mtimeMs } : null;
    } catch {
      return null; // 列完之后被删了
    }
  });
  const local = stats.filter((s): s is LocalMetaFile => s !== null);
  const localStrm = input.localEntries.filter((p) => extOf(p) === ".strm").map(respell);

  const remoteMeta: RemoteMetaFile[] = (
    await provider.listMetaFiles(task.originPath, [...dlExts], { signal: input.signal, knownPaths: new Set(input.remoteEntries) })
  ).map((m) => ({ rel: m.path, id: m.id, size: m.size, ...(m.hash ? { hash: m.hash.toUpperCase() } : {}), ...(m.contentAt ? { contentAt: m.contentAt } : {}) }));

  const stored = listMetaSyncState(task.id);
  const records = new Map<string, MetaStateRecord>(
    [...stored].map(([rel, r]) => [rel, { localSize: r.localSize, localMtime: r.localMtime, localSha1: r.localSha1, remoteId: r.remoteId }]),
  );
  const remoteHasHash = remoteMeta.some((m) => m.hash);
  const base = {
    whitelist: dlExts,
    strmExts: input.strmExts,
    remotePaths: input.remoteEntries,
    remoteMeta,
    local,
    localStrm,
    gone: readGoneStrm(task.id),
    anySpelling: input.anySpelling,
    records,
    remoteHasHash,
    now: input.now ?? Date.now(),
  };

  let result = decideMetaSync({ ...base, sha1: new Map() });
  if (result.needHash.length > 0) {
    // 只算要比的那几个（两边都有、大小相同、本地 sha1 不知道的）；读不了的留空，第二遍按「读不了」跳过
    const hashes = await mapLimit(result.needHash, 4, async (rel) => {
      input.signal?.throwIfAborted();
      try {
        return [rel, await sha1OfFile(path.join(saveDir, rel))] as const;
      } catch {
        return null;
      }
    });
    const sha1 = new Map(hashes.filter((h): h is readonly [string, string] => h !== null));
    result = decideMetaSync({ ...base, sha1, hashPass: true });
  }

  // 两边一致的刷新记录；两边都没了的删掉
  const byRel = new Map(local.map((f) => [f.rel, f]));
  const fresh: MetaSyncRecord[] = [];
  for (const s of result.same) {
    const f = byRel.get(s.local);
    if (f) fresh.push({ relPath: s.local, localSize: f.size, localMtime: Math.round(f.mtimeMs), localSha1: s.hash ?? "", remoteId: s.remoteId });
  }
  upsertMetaSyncState(task.id, fresh);
  deleteMetaSyncState(task.id, result.staleRecords);

  return { ...result, local: byRel };
}

/** 下载（含覆盖本地）落盘之后：两边一致了，记一笔。没有网盘 id 的（搜索还没收录就下了的）下一轮再记 */
export async function recordMetaDownload(taskId: string, saveDir: string, localRel: string, remoteId: string, remoteHash: string | undefined): Promise<void> {
  if (!remoteId) return;
  const st = await fsp.stat(path.join(saveDir, localRel));
  upsertMetaSyncState(taskId, [{ relPath: localRel, localSize: st.size, localMtime: Math.round(st.mtimeMs), localSha1: remoteHash ?? "", remoteId }]);
}
