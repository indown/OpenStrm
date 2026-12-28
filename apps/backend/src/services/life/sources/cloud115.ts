/**
 * 115 的变更源：生活事件。
 *
 * 115 会把用户在网盘上的每一次操作记成一条生活事件，倒序拉出来就能感知变动。
 * 事件只带 parent_id 不带路径，所以这里靠 path-resolver（内存 LRU → path_cache 表 → 祖先链接口）把它还原成绝对路径，
 * 移动 / 改名 / 删除的旧路径只能来自 path_cache——缓存也在这里维护。还原和改缓存放在每条事件的 resolve 里，
 * 由监控在交给处理器前一刻逐条调用：一轮中途被打断时，没处理到的事件下轮重拉，缓存里还是它们改动前的样子。
 *
 * proapi ↔ webapi 互为兜底：只有 405 才降级，连续 3 次就固定走 webapi 24 小时；状态按账号各存一份（KEY.lifeAppFallback）。
 */
import type { LifePullMode } from "@openstrm/shared";
import { KEY } from "../../../db/keys.js";
import { deletePathCache, dropSubtree, findPathCacheDirId, listPathCacheFiles, readKv, repathSubtree, writeKv } from "../../../db/repositories/life.js";
import { isAbortError, messageOf, networkErrorText } from "../../../lib/errors.js";
import { listDirEntries, type AccountInfo as Cloud115Account } from "../../cloud-115/client.js";
import {
  BEHAVIOR_TYPE_TO_NAME,
  CREATE_TYPES,
  MOVE_TYPES,
  NEW_FOLDER_TYPES,
  REMOVE_TYPES,
  RENAME_TYPES,
  enableLifeCalendar,
  is405,
  pullLifeEvents,
  type LifeApp,
  type LifeCursor,
  type LifeEvent,
  type PullOptions as LifePullOptions,
} from "../../cloud-115/life.js";
import { forgetPath, forgetPathsUnder, joinPanPath, lookupCachedPath, rememberPath, resolveDirPath } from "../../cloud-115/path-resolver.js";
import { RemoteDirNotFoundError } from "../../drive/types.js";
import type {
  ChangeCursor,
  ChangeEvent,
  ChangeKind,
  ChangeLog,
  ChangeSource,
  PendingChange,
  PrepareResult,
  ProbeResult,
  PullOptions,
  PullResult,
} from "../../drive/types.js";

const WEB_FALLBACK_MS = 24 * 60 * 60 * 1000;
const ZERO_CURSOR: LifeCursor = { fromTime: 0, fromId: "0" };
const noLog: ChangeLog = () => {};

/* -------------------------------- 依赖注入 -------------------------------- */

interface Deps {
  /** 拉一轮生活事件。真实现打 115 接口，测试换成本地桩 */
  pull: typeof pullLifeEvents;
  /** 开启 115 生活事件开关 */
  enable: typeof enableLifeCalendar;
  /** 一个目录里现在有哪些文件（id）；绕开目录缓存 */
  fileIds: (account: Cloud115Account, dirId: string, signal?: AbortSignal) => Promise<Set<string>>;
}
const realDeps: Deps = {
  pull: pullLifeEvents,
  enable: enableLifeCalendar,
  fileIds: async (accountInfo, dirId, signal) =>
    new Set((await listDirEntries(dirId, { accountInfo, signal }, undefined, { fresh: true })).flatMap((e) => (e.fid == null ? [] : [String(e.fid)]))),
};
let deps: Deps = { ...realDeps };
/** 测试用：传 null 恢复真实现 */
export function setCloud115SourceDeps(partial: Partial<Deps> | null): void {
  deps = partial ? { ...realDeps, ...partial } : { ...realDeps };
}

/* ------------------------------ 接口降级状态 ------------------------------ */

interface AppFallbackState {
  ios405Count?: number;
  webFallbackUntil?: number;
}

function readFallback(name: string): AppFallbackState {
  return readKv<AppFallbackState>(KEY.lifeAppFallback(name)) ?? {};
}

export function currentApp(name: string): LifeApp {
  const st = readFallback(name);
  if (st.webFallbackUntil && Date.now() < st.webFallbackUntil) return "web";
  if (st.webFallbackUntil) writeKv(KEY.lifeAppFallback(name), { ...st, webFallbackUntil: undefined });
  return "ios";
}

function recordIos405(name: string, logTo: ChangeLog): void {
  const st = readFallback(name);
  const count = (st.ios405Count ?? 0) + 1;
  if (count >= 3) {
    writeKv(KEY.lifeAppFallback(name), { ios405Count: 0, webFallbackUntil: Date.now() + WEB_FALLBACK_MS });
    logTo("warn", "proapi 连续 3 次 405 而 webapi 正常，接下来 24h 固定走 webapi");
  } else {
    writeKv(KEY.lifeAppFallback(name), { ...st, ios405Count: count });
  }
}

function resetIos405(name: string): void {
  const st = readFallback(name);
  if (st.ios405Count) writeKv(KEY.lifeAppFallback(name), { ...st, ios405Count: 0 });
}

function clearWebFallback(name: string): void {
  const st = readFallback(name);
  if (st.webFallbackUntil) writeKv(KEY.lifeAppFallback(name), { ...st, webFallbackUntil: undefined });
}

/** proapi ↔ webapi 互为兜底，只有 405 才降级，其它错误照常抛 */
async function pullWithFallback(
  account: Cloud115Account,
  cursor: LifeCursor,
  signal: AbortSignal | undefined,
  logTo: ChangeLog,
  extra: Pick<LifePullOptions, "maxPages" | "firstBatchSize" | "cooldownMs"> = {},
): Promise<LifeEvent[]> {
  const name = account.name;
  const app = currentApp(name);
  const pull = (via: LifeApp) => deps.pull({ accountInfo: account, cursor, app: via, signal, ...extra });
  try {
    const events = await pull(app);
    if (app === "ios") resetIos405(name);
    return events;
  } catch (err) {
    if (!is405(err)) throw err;
    if (app === "web") {
      logTo("warn", "webapi 返回 405，改用 proapi 重试");
      clearWebFallback(name);
      return pull("ios");
    }
    logTo("warn", "proapi 返回 405，改用 webapi 重试");
    const events = await pull("web");
    recordIos405(name, logTo);
    return events;
  }
}

function kindOf(type: number): ChangeKind | null {
  if (CREATE_TYPES.has(type)) return "create";
  if (MOVE_TYPES.has(type)) return "move";
  if (RENAME_TYPES.has(type)) return "rename";
  if (REMOVE_TYPES.has(type)) return "remove";
  if (NEW_FOLDER_TYPES.has(type)) return "folder";
  return null;
}

/* ---------------------------------- 变更源 ---------------------------------- */

export class Cloud115ChangeSource implements ChangeSource {
  readonly minIntervalSeconds = 5;

  constructor(private readonly account: Cloud115Account) {}

  get label(): string {
    return currentApp(this.account.name) === "web" ? "webapi" : "proapi";
  }

  /**
   * 注意 calendar/setoption 对失效 cookie 也会返回成功，光看它会漏掉「请重新登录」，
   * 所以必须再真拉一条，否则只会在后台 30s 一轮地空转重试。
   */
  async prepare(signal: AbortSignal, log: ChangeLog = noLog): Promise<PrepareResult> {
    try {
      const gate = await deps.enable(this.account, signal);
      if (!gate.ok) {
        return { ok: false, message: `115 生活事件开关未能开启（${gate.message}），请检查 cookie`, reason: gate.message };
      }
      await pullWithFallback(this.account, ZERO_CURSOR, signal, log, { maxPages: 1, firstBatchSize: 1, cooldownMs: 0 });
      return { ok: true, message: "已连接" };
    } catch (err) {
      if (signal.aborted || isAbortError(err)) throw err;
      // 连不上、等不到回应是网络的事，不是 cookie 的事：照实说、不告警，监控过一会儿自己会再启动
      const net = networkErrorText(err, { brief: true });
      if (net) return { ok: false, message: `115 生活事件不可用：${net}` };
      const msg = messageOf(err);
      return { ok: false, message: `115 生活事件不可用：${msg}，请检查 cookie`, reason: msg };
    }
  }

  initialCursor(mode: LifePullMode, saved: ChangeCursor | null): ChangeCursor {
    if (mode === "all") return { time: 0, id: "0" };
    if (mode === "last" && saved) return saved;
    return { time: Math.floor(Date.now() / 1000), id: "0" };
  }

  async pull(cursor: ChangeCursor, opts: PullOptions): Promise<PullResult> {
    const log = opts.log ?? noLog;
    const raw = await pullWithFallback(this.account, { fromTime: cursor.time, fromId: cursor.id }, opts.signal, log);
    // 事件是倒序拉回来的，按时间正序交出去才能保证「先建后删」这类因果关系
    const ordered = [...raw].reverse();
    let time = cursor.time;
    const changes: PendingChange[] = ordered.map((ev) => {
      time = Number(ev.update_time) || time;
      return { id: String(ev.id), at: Number(ev.update_time) || 0, cursor: { time, id: String(ev.id) }, resolve: () => this.toChange(ev, opts.signal, log) };
    });
    const last = changes[changes.length - 1];
    return { changes, cursor: last?.cursor ?? cursor };
  }

  private async toChange(ev: LifeEvent, signal: AbortSignal | undefined, log: ChangeLog): Promise<ChangeEvent> {
    const type = Number(ev.type);
    const isDir = Number(ev.file_category) === 0;
    const base = {
      id: String(ev.id),
      nodeId: String(ev.file_id),
      isDir,
      size: Number(ev.file_size ?? 0),
      hash: ev.sha1 || undefined,
      token: ev.pick_code || undefined,
      at: Number(ev.update_time) || 0,
      rawType: type,
    };
    const kind = kindOf(type);
    if (!kind) return { ...base, kind: "create", path: ev.file_name, oldPath: null, problem: `未处理的事件类型 ${type}` };
    const name = ev.file_name ?? "";
    const parentId = String(ev.parent_id);
    const fileId = String(ev.file_id);
    const accountName = this.account.name;

    if (kind === "remove") {
      // 缓存里没有就用 parent_id 反推；两样都没有就只能跳过。
      // 115 的删除事件 parent_id 一律是 "0"（2026-12-14 真机：子目录里删的文件也是），不是真的父目录。拿它反推就成了根目录，
      // 别处删掉的文件会被算成根目录下的同名文件，同步根目录的任务就会删错本地文件。只有给了真父目录（不是 0、不是空）才反推
      let path = lookupCachedPath(accountName, fileId);
      if (!path) {
        const realParent = parentId !== "" && parentId !== "0" && parentId !== "undefined" && parentId !== "null";
        const dir = realParent ? await resolveDirPath(this.account, parentId) : null;
        if (!dir) return { ...base, kind, path: name, oldPath: null, problem: `无法确定 ${name} 的路径，跳过删除` };
        path = joinPanPath(dir, name);
      }
      // 115 同一目录里允许同名的几份并存：换版本先传新的再删旧的、同一个分享存了两次删掉一份。路径上还有别的，本地就不该动，
      // 只忘掉删掉的这一个 id（2026-12-16 真机：本地 strm 被带走，剩下那份的缓存也一起没了，以后它改名、删除都认不出来）
      if (!isDir && (await this.twinRemains(path, fileId, signal, log))) {
        deletePathCache([fileId]);
        forgetPath(accountName, fileId);
        return { ...base, kind, path, oldPath: null, twinRemains: true };
      }
      dropSubtree(path);
      if (isDir) forgetPathsUnder(accountName, path);
      return { ...base, kind, path, oldPath: null };
    }

    const dir = await resolveDirPath(this.account, parentId);
    if (!dir) return { ...base, kind, path: name, oldPath: null, problem: `父目录 ${parentId} 无法解析` };
    const path = joinPanPath(dir, name);
    const oldPath = kind === "move" || kind === "rename" ? lookupCachedPath(accountName, fileId) : null;
    // 缓存先更新：无论本地怎么处理，网盘侧的事实已经变了
    rememberPath({ fileId, parentId, name, path, isDir, accountName });
    if (isDir && oldPath && oldPath !== path) {
      repathSubtree(oldPath, path);
      // 表改好了，内存里子孙的旧路径也得作废，不然半小时内还会往老位置写
      forgetPathsUnder(accountName, oldPath);
    }
    return { ...base, kind, path, oldPath: oldPath && oldPath !== path ? oldPath : null };
  }

  /**
   * 删掉一个文件以后，同一路径上是不是还有同名的另一份。缓存里记着别的 id 才去网盘看一眼（那一行也可能是早就没了的），平时不多打接口。
   * 看不了就当还在：宁可多留一个 strm 等下一轮同步清，也不把一集还在的删了
   */
  private async twinRemains(path: string, fileId: string, signal: AbortSignal | undefined, log: ChangeLog): Promise<boolean> {
    const twins = listPathCacheFiles(this.account.name, path).filter((r) => r.fileId !== fileId);
    if (twins.length === 0) return false;
    const dir = path.slice(0, path.lastIndexOf("/"));
    const dirId = dir === "" ? "0" : (twins.find((t) => t.parentId !== "" && t.parentId !== "0")?.parentId ?? findPathCacheDirId(this.account.name, dir));
    try {
      if (!dirId) throw new Error("不知道它的父目录是哪个");
      const there = await deps.fileIds(this.account, dirId, signal);
      return twins.some((t) => there.has(t.fileId));
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) throw err;
      // 父目录都没了，另一份自然也没了
      if (err instanceof RemoteDirNotFoundError) return false;
      log("warn", `${path} 删了一份，没看成还有没有同名的另一份（${err instanceof Error ? err.message : err}），本地先不动`);
      return true;
    }
  }

  /** 只拉不处理：确认「事件开关是否已开、能不能拉到数据」 */
  async probe(limit: number, signal?: AbortSignal): Promise<ProbeResult> {
    try {
      await deps.enable(this.account, signal);
      const raw = await pullWithFallback(this.account, ZERO_CURSOR, signal, noLog, {
        maxPages: 1,
        firstBatchSize: Math.max(1, Math.min(limit, 100)),
        cooldownMs: 0,
      });
      return {
        ok: true,
        message: `拉到 ${raw.length} 条事件`,
        events: raw.slice(0, limit).map((e) => ({
          id: String(e.id),
          kind: BEHAVIOR_TYPE_TO_NAME[Number(e.type)] ?? `type_${e.type}`,
          name: e.file_name,
          at: Number(e.update_time) || 0,
        })),
      };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
  }
}
