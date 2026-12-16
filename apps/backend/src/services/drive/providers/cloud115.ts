/**
 * 115 的 Provider：只是现有 cloud-115/{client,share}.ts 的适配层，那两个文件原样保留。
 * 分享能力已经接上；变更监控（生活事件）在 services/life/sources/cloud115.ts。
 */
import { setTimeout as sleep } from "node:timers/promises";
import axios from "axios";
import type { Account115 } from "@openstrm/shared";
import { readAppSettings } from "../../../db/repositories/settings.js";
import { PermanentError } from "../../../lib/errors.js";
import { Cloud115ApiError, Cloud115Error, exportDirParse, fsBatchRename, fsDeleteMany, fsDirGetId, fsFiles, fsMkdir, fsMove, fsSearchFiles, getDownloadUrlWeb, getIdToPath, listDirEntries, type DriveEntry as RawEntry } from "../../cloud-115/client.js";
import { isLandedUnknown, uploadFile115, type Uploaded115 } from "../../cloud-115/upload.js";
import { sha1OfFile } from "../../../lib/fs.js";
import { moduleLogger } from "../../../lib/logger.js";
import { isStagingDir } from "../../strm/staging.js";
import { dropSubtree, repathSubtree } from "../../../db/repositories/life.js";
import {
  getShareData,
  getShareDirList,
  getShareDownloadUrl,
  receiveToMyDrive,
  ShareApiError,
  shareExtractPayload,
  type ShareAttr,
} from "../../cloud-115/share.js";
import { forgetPathsUnder, rememberPath, rememberPaths, resolveDirPath } from "../../cloud-115/path-resolver.js";
import { Cloud115ChangeSource } from "../../life/sources/cloud115.js";
import { buildTree, collectFilesAndTopEmptyDirs, findExportedDir } from "../../task/tree.js";
import { classifyAccountIssue } from "../errors.js";
import { resolveSharePath } from "../share-walk.js";
import {
  RemoteDirNotFoundError,
  ShareGoneError,
  splitPath,
  type AccountIssue,
  type DriveEntry,
  type DriveLink,
  type DriveNode,
  type DriveProvider,
  type DriveWriteOps,
  type ListMetaOptions,
  type MetaFileEntry,
  type ReceiveItem,
  type ReceiveResult,
  type ShareEntry,
  type ShareInfo,
  type ShareListPage,
  type ShareProvider,
  type ShareRef,
  type ShareSession,
  type UploadSource,
  type WriteNode,
} from "../types.js";

const VERIFY_NOTE = "115 的目录信息有几分钟缓存：刚转存进去或刚删掉的文件，几分钟内校验结果可能还是旧的";
const SHARE_HOSTS = /(^|\.)(115\.com|115cdn\.com|anxia\.com)$/i;
const SHARE_PAGE = 1000;

function userAgent(): string | undefined {
  const ua = readAppSettings()["user-agent"];
  return typeof ua === "string" && ua ? ua : undefined;
}

/** files 接口的原始字段：目录只有 cid，文件有 fid（cid 是父目录）、sha 是 sha1、pc 是 pick_code */
function toDriveEntry(raw: RawEntry): DriveEntry {
  const r = raw as RawEntry & { s?: number; pc?: string };
  const isDir = r.fid === undefined || r.fid === null || !r.sha;
  return {
    id: String(isDir ? r.cid : r.fid),
    name: r.n,
    isDir,
    size: r.s != null ? Number(r.s) : undefined,
    hash: r.sha ?? undefined,
    token: r.pc || undefined,
    ...(contentAtOf(r) ? { contentAt: contentAtOf(r) } : {}),
  };
}

/** tp（上传时间，秒）→ 毫秒：115 文件不能原地改，内容变了就是新传一份；改名移动刷新的是 te / tu（2026-12-11 真机） */
function contentAtOf(r: RawEntry): number | undefined {
  const tp = Number(r.tp);
  return Number.isFinite(tp) && tp > 0 ? tp * 1000 : undefined;
}

function toShareEntry(it: ShareAttr): ShareEntry {
  return { id: String(it.id), name: it.name, isDir: it.is_dir, size: it.size, hash: it.sha1 };
}

/** 分享接口说「不行」：cookie 失效那种是账号问题，其余都是分享没了 */
function shareError(err: unknown): unknown {
  if (err instanceof ShareApiError) {
    if (classifyAccountIssue(err.message)) return err;
    return new ShareGoneError(err.message, err.errno);
  }
  return err;
}

/** 115 的分享：自家域名的 URL，或者裸分享码 / `码-提取码` 这类短写法；别家的 URL 一律不认 */
export function parse115ShareLink(text: string): ShareRef | null {
  const raw = text.trim();
  if (!raw) return null;
  if (/^https?:\/\//i.test(raw)) {
    let host: string;
    try {
      host = new URL(raw).hostname;
    } catch {
      return null;
    }
    if (!SHARE_HOSTS.test(host)) return null;
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) || /\.[a-z]{2,}\//i.test(raw) || /\s/.test(raw)) {
    return null;
  }
  try {
    const { share_code, receive_code } = shareExtractPayload(raw);
    if (!share_code) return null;
    const url = /^https?:\/\//i.test(raw) ? raw : `https://115.com/s/${share_code}${receive_code ? `?password=${receive_code}` : ""}`;
    return { kind: "115", code: share_code, password: receive_code, url };
  } catch {
    return null;
  }
}

class Cloud115Share implements ShareProvider {
  /** 115 的分享是建好那一刻的快照，之后不再变 */
  readonly frozen = true;

  constructor(private readonly account: Account115) {}

  parseLink(text: string): ShareRef | null {
    return parse115ShareLink(text);
  }

  async open(ref: ShareRef): Promise<ShareSession> {
    return { ref };
  }

  async info(s: ShareSession): Promise<ShareInfo> {
    let data: Record<string, unknown>;
    try {
      data = await getShareData(this.account, s.ref.code, s.ref.password, { userAgent: userAgent() });
    } catch (err) {
      throw shareError(err);
    }
    const info = ((data.shareinfo ?? data.share_info ?? data) as Record<string, unknown>) ?? {};
    const title = String(info.share_title ?? info.share_name ?? info.name ?? info.title ?? s.ref.code).trim();
    const count = Number(info.file_size ?? info.file_count ?? 0) || undefined;
    return { title, fileCount: count };
  }

  async list(s: ShareSession, dirId: string, cursor?: string, opts?: { limit?: number }): Promise<ShareListPage> {
    const offset = Number(cursor ?? 0) || 0;
    const limit = Math.max(1, Math.min(opts?.limit ?? SHARE_PAGE, SHARE_PAGE));
    let page: { list: ShareAttr[]; count: number; title?: string; ownerId?: string; createdAt?: number; forbidden?: string; expiresAt?: number };
    try {
      page = await getShareDirList(this.account, s.ref.code, s.ref.password, dirId || "0", {
        limit,
        offset,
        userAgent: userAgent(),
      });
    } catch (err) {
      throw shareError(err);
    }
    const entries = page.list.map(toShareEntry);
    const end = offset + page.list.length;
    return {
      entries,
      next: page.list.length > 0 && end < page.count ? String(end) : undefined,
      total: page.count,
      ...(page.title ? { title: page.title } : {}),
      ...(page.ownerId ? { ownerId: page.ownerId } : {}),
      ...(page.createdAt ? { createdAt: page.createdAt } : {}),
      ...(page.forbidden ? { forbidden: page.forbidden } : {}),
      ...(page.expiresAt ? { expiresAt: page.expiresAt } : {}),
    };
  }

  resolvePath(s: ShareSession, path: string, signal?: AbortSignal): Promise<ShareEntry | null> {
    return resolveSharePath(this, s, path, signal);
  }

  async receive(s: ShareSession, items: ReceiveItem[], toDirId: string): Promise<ReceiveResult> {
    try {
      await receiveToMyDrive(this.account, s.ref.code, s.ref.password, items.map((i) => i.id), toDirId, { userAgent: userAgent() });
    } catch (err) {
      throw shareError(err);
    }
    return {};
  }

  async downloadUrl(s: ShareSession, fileId: string): Promise<string> {
    try {
      return await getShareDownloadUrl(this.account, s.ref.code, s.ref.password, fileId, { userAgent: userAgent() });
    } catch (err) {
      throw shareError(err);
    }
  }
}

const log = moduleLogger("cloud115");

/** 上传结果没拿到、列目录核对时，115 的上传时间允许比本机早这么多（两边时钟差） */
const LANDED_CLOCK_SLACK_MS = 5 * 60_000;

interface ClientDeps {
  fsDirGetId: typeof fsDirGetId;
  fsSearchFiles: typeof fsSearchFiles;
  resolveDirPath: typeof resolveDirPath;
  uploadFile115: typeof uploadFile115;
  /** 上传结果没拿到时核对用的列目录 */
  listDirEntries: typeof listDirEntries;
  /** 账户页「检测」：webapi 列一条根目录 + proapi 取一次直链 */
  fsFiles: typeof fsFiles;
  getDownloadUrlWeb: typeof getDownloadUrlWeb;
  /** 核对隔多久列一次：115 登记可能慢几秒 */
  landedCheckDelaysMs: number[];
}
const realDeps: ClientDeps = { fsDirGetId, fsSearchFiles, resolveDirPath, uploadFile115, listDirEntries, fsFiles, getDownloadUrlWeb, landedCheckDelaysMs: [0, 2000, 4000] };

/**
 * 检测时拿去 proapi 取直链的 pickcode：编出来的。会话认了的话 115 回「文件不存在」这类文件层面的错，
 * 会话不认回 errno 99「请重新登录」（2026-12-14 真机核过）
 */
const PROBE_PICKCODE = "openstrmprobe";
let deps: ClientDeps = { ...realDeps };
/** 测试用：换掉打 115 的函数；传 null 恢复 */
export function setCloud115ProviderDeps(partial: Partial<ClientDeps> | null): void {
  deps = partial ? { ...realDeps, ...partial } : { ...realDeps };
}

/** 115 批量接口一次带多少个：改名 / 移动接口没写上限，保守一点 */
const WRITE_BATCH = 50;
/** 按后缀递归搜一页最多多少条（115 的上限） */
const SEARCH_PAGE = 1150;

export class Cloud115Provider implements DriveProvider {
  readonly kind = "115" as const;
  readonly capabilities = { share: true, changes: true, write: true };
  readonly rootId = "0";
  readonly pathIds = false;
  readonly notes = { verify: VERIFY_NOTE };
  readonly share: ShareProvider;
  readonly changes: Cloud115ChangeSource;
  readonly write: DriveWriteOps;

  constructor(readonly account: Account115) {
    this.share = new Cloud115Share(account);
    this.changes = new Cloud115ChangeSource(account);
    this.write = new Cloud115Write(account, (signal) => this.ctx(signal));
  }

  /** 列过的目录写进路径缓存（内存 + path_cache 表）：变更监控靠它把事件里的 id 还原成路径、找移动前的旧路径 */
  rememberListing(dirPath: string, entries: DriveEntry[]): void {
    const dir = `/${splitPath(dirPath).join("/")}`;
    rememberPaths(
      entries.map((e) => ({
        fileId: e.id,
        parentId: "",
        name: e.name,
        path: dir === "/" ? `/${e.name}` : `${dir}/${e.name}`,
        isDir: e.isDir,
        accountName: this.account.name,
      })),
    );
  }

  private ctx(signal?: AbortSignal) {
    return { accountInfo: this.account, userAgent: userAgent(), signal };
  }

  /** getid 只认目录（不存在回 0）；回 0 时再看父目录里有没有同名文件 */
  async resolvePath(path: string, signal?: AbortSignal): Promise<DriveNode | null> {
    const segs = splitPath(path);
    if (segs.length === 0) return { id: "0", isDir: true };
    const dirId = await this.dirId(segs.join("/"), signal);
    if (dirId) return { id: dirId, isDir: true };
    const parentId = segs.length === 1 ? "0" : await this.dirId(segs.slice(0, -1).join("/"), signal);
    if (!parentId) return null;
    const name = segs[segs.length - 1];
    const hit = (await listDirEntries(parentId, this.ctx(signal))).find((e) => e.n === name);
    if (!hit) return null;
    const entry = toDriveEntry(hit);
    return { id: entry.id, isDir: entry.isDir };
  }

  /** 目录 id；不存在是 null。接口对坏路径可能直接报错，那也是「没有」 */
  /**
   * 115 对不存在的路径回 id 0，这才是「目录不存在」；cookie 失效、超时这些是原样抛出的错误，
   * 不能把它们也说成目录不存在——同步会误报「源目录已改名」，cookie 告警也发不出来
   */
  private async dirId(path: string, signal?: AbortSignal): Promise<string | null> {
    const res = (await deps.fsDirGetId(path, this.ctx(signal))) as { id?: number | string } | undefined;
    const id = res?.id == null ? "" : String(res.id);
    return id && id !== "0" ? id : null;
  }

  async listDir(id: string, signal?: AbortSignal, opts?: { fresh?: boolean }): Promise<DriveEntry[]> {
    return (await listDirEntries(id || "0", this.ctx(signal), undefined, { fresh: opts?.fresh })).map(toDriveEntry);
  }

  /**
   * 检测：webapi、proapi 各问一次，两边都能用才算过——同步的导出目录树、取直链走 proapi，网页版 cookie 只在那边被拒，
   * 光问 webapi 会把同步任务那边记下的登录失效错清掉。
   *   - webapi：列一条根目录，必须带 fresh。进程内目录缓存的键里只有 cookie 的前 20 个字符，同一个人换了新 cookie
   *     也可能撞上旧的那份，不带 fresh 的话刚换的 cookie 碰都没碰网盘就「通过」了
   *   - proapi：拿编出来的 pickcode 取直链。回文件层面的错（目录 404「文件上传不完整」、编的 50015「文件不存在或已删除」）
   *     说明会话认了，算过；登录失效 / 风控 / 连不上照常抛
   */
  async probe(signal?: AbortSignal): Promise<void> {
    const ctx = this.ctx(signal);
    await deps.fsFiles("0", { ...ctx, limit: 1, offset: 0, fresh: true });
    try {
      await deps.getDownloadUrlWeb(PROBE_PICKCODE, ctx);
    } catch (err) {
      if (err instanceof Cloud115ApiError && this.classifyError(err) === null) return;
      throw err;
    }
  }

  /**
   * 115 有整树导出：导出目录树文件再解析。导出的树从上一级开始（导出 tv/Show 得到 tv → Show → …），
   * 把顶层当成目录本身会多套一层 Show/Show/…，所以要用 findExportedDir 定位到目标目录再摊平。
   */
  async listSubtree(path: string, opts?: { id?: string; signal?: AbortSignal }): Promise<string[]> {
    let folderId = opts?.id && opts.id !== "0" ? opts.id : null;
    if (!folderId) folderId = await this.dirId(splitPath(path).join("/"), opts?.signal);
    if (!folderId) throw new RemoteDirNotFoundError(path);
    const raw = await exportDirParse({
      exportFileIds: folderId,
      targetPid: 0,
      layerLimit: 0,
      deleteAfter: true,
      timeoutMs: 300000,
      checkIntervalMs: 1000,
      accountInfo: this.account,
      // 导出要等、下载要等、解析还要等：取消的时候这三步都得停，别再替一个没人要的结果打 115
      signal: opts?.signal,
    });
    const tree = buildTree(raw);
    const dir = findExportedDir(tree, path);
    if (!dir) {
      const tops = tree.filter((n) => n.name).map((n) => n.name).join("、");
      throw new Error(`导出的目录树里找不到 ${path}（顶层：${tops || "空"}）`);
    }
    return collectFilesAndTopEmptyDirs(dir.children ?? []);
  }

  /**
   * 元数据双向同步用：任务目录里扩展名在 exts 里的文件。每个扩展名按后缀递归搜一次（不分大小写，一次只能一个），
   * 搜到的只有父目录 id，靠路径缓存（内存 → path_cache → 接口）还原成路径。还原出来不在 knownPaths 里的，
   * 这个父目录绕开缓存再还原一次；还对不上的照样回，由调用方按「对不上导出」跳过
   */
  async listMetaFiles(path: string, exts: readonly string[], opts: ListMetaOptions = {}): Promise<MetaFileEntry[]> {
    const root = await this.resolvePath(path, opts.signal);
    if (!root?.isDir) throw new RemoteDirNotFoundError(path);
    const rootPath = `/${splitPath(path).join("/")}`;
    // 任务目录就是网盘根目录时 rootPath 是 "/"，子孙的前缀就是它本身，不是 "//"
    const prefix = rootPath === "/" ? "/" : `${rootPath}/`;
    const ctx = this.ctx(opts.signal);
    const raw: RawEntry[] = [];
    const seen = new Set<string>();
    const suffixes = [...new Set(exts.map((e) => e.replace(/^\./, "").toLowerCase()).filter(Boolean))];
    for (const suffix of suffixes) {
      for (let offset = 0; ; offset += SEARCH_PAGE) {
        const page = await deps.fsSearchFiles(root.id, suffix, { ...ctx, offset, limit: SEARCH_PAGE });
        for (const e of page.data) {
          if (e.fid === undefined || e.fid === null) continue;
          const id = String(e.fid);
          if (seen.has(id)) continue;
          seen.add(id);
          raw.push(e);
        }
        if (page.data.length < SEARCH_PAGE || offset + SEARCH_PAGE >= page.count) break;
      }
    }
    const dirOf = new Map<string, string | null>();
    const refreshed = new Set<string>();
    const relOf = (dir: string | null, name: string): string | null => {
      if (dir === null) return null;
      const abs = joinPan(dir, name);
      return abs.startsWith(prefix) ? abs.slice(prefix.length) : null;
    };
    const out: MetaFileEntry[] = [];
    for (const e of raw) {
      const parent = String(e.cid);
      if (!dirOf.has(parent)) dirOf.set(parent, await deps.resolveDirPath(this.account, parent));
      let rel = relOf(dirOf.get(parent) ?? null, e.n);
      if ((rel === null || (opts.knownPaths && !opts.knownPaths.has(rel))) && !refreshed.has(parent)) {
        refreshed.add(parent);
        dirOf.set(parent, await deps.resolveDirPath(this.account, parent, { fresh: true }));
        rel = relOf(dirOf.get(parent) ?? null, e.n);
      }
      if (rel === null || isStagingDir(rel)) continue;
      const contentAt = contentAtOf(e);
      out.push({
        path: rel,
        id: String(e.fid),
        size: Number(e.s ?? 0) || 0,
        ...(e.sha ? { hash: String(e.sha).toUpperCase() } : {}),
        ...(contentAt ? { contentAt } : {}),
      });
    }
    return out;
  }

  async downloadLink(path: string, opts?: { token?: string; signal?: AbortSignal }): Promise<DriveLink> {
    let pickcode: string | number | undefined = opts?.token;
    if (!pickcode) pickcode = await getIdToPath({ path, userAgent: userAgent(), accountInfo: this.account, signal: opts?.signal });
    if (!pickcode) throw new PermanentError(`No pickcode found for file: ${path}`);
    const url = await getDownloadUrlWeb(pickcode, this.ctx(opts?.signal));
    if (!url) throw new PermanentError(`No download url for file: ${path}`);
    return { url };
  }

  classifyError(err: unknown): AccountIssue | null {
    if (err instanceof ShareGoneError) return "gone";
    // 只按接口回来的文案猜（HTTP 非 2xx、业务错误、分享接口、直链的响应）：我们自己拼的错误（找不到路径、下载没数据）
    // message 里带用户的目录名，目录名里的「405」「cookie」会把整轮当成风控
    if (err instanceof Cloud115Error || err instanceof Cloud115ApiError || err instanceof ShareApiError || (axios.isAxiosError(err) && err.response)) {
      const issue = classifyAccountIssue(err.message);
      if (issue === "cookie") return "auth";
      if (issue === "blocked") return "blocked";
    }
    if (err instanceof ShareApiError) return "gone";
    return null;
  }
}

const joinPan = (dir: string, name: string): string => (dir === "/" || dir === "" ? `/${name}` : `${dir}/${name}`);
const parentOf = (p: string): string => `/${splitPath(p).slice(0, -1).join("/")}`;

/**
 * 115 的写操作。每一步都同步维护 path_cache（内存 + 表）：整理完之后生活事件流会把这些改名 / 移动再报一遍，
 * 监控靠缓存里的路径认出「这是整理自己做的」并跳过；目录挪走后其下所有缓存路径也要跟着改（repathSubtree）。
 */
class Cloud115Write implements DriveWriteOps {
  constructor(
    private readonly account: Account115,
    private readonly ctx: (signal?: AbortSignal) => { accountInfo: Account115; userAgent?: string; signal?: AbortSignal },
  ) {}

  private noteRelocated(node: WriteNode, newPath: string): void {
    const name = newPath.slice(newPath.lastIndexOf("/") + 1);
    if (node.isDir) {
      repathSubtree(node.path, newPath);
      forgetPathsUnder(this.account.name, node.path);
    }
    rememberPath({ fileId: node.id, parentId: "", name, path: newPath, isDir: node.isDir, accountName: this.account.name });
  }

  async mkdir(parent: { id: string; path: string }, name: string, signal?: AbortSignal): Promise<DriveNode> {
    const id = await fsMkdir(name, parent.id, this.ctx(signal));
    rememberPath({ fileId: id, parentId: parent.id, name, path: joinPan(parent.path, name), isDir: true, accountName: this.account.name });
    return { id, isDir: true };
  }

  async rename(node: WriteNode, newName: string, signal?: AbortSignal): Promise<{ id: string }> {
    const [r] = await this.renameMany([{ node, newName }], signal);
    return r;
  }

  async renameMany(items: Array<{ node: WriteNode; newName: string }>, signal?: AbortSignal): Promise<Array<{ id: string }>> {
    for (let i = 0; i < items.length; i += WRITE_BATCH) {
      const batch = items.slice(i, i + WRITE_BATCH);
      await fsBatchRename(batch.map(({ node, newName }) => [node.id, newName]), this.ctx(signal));
      for (const { node, newName } of batch) this.noteRelocated(node, joinPan(parentOf(node.path), newName));
    }
    return items.map(({ node }) => ({ id: node.id }));
  }

  async move(nodes: WriteNode[], to: { id: string; path: string }, signal?: AbortSignal): Promise<Array<{ id: string }>> {
    for (let i = 0; i < nodes.length; i += WRITE_BATCH) {
      const batch = nodes.slice(i, i + WRITE_BATCH);
      await fsMove(batch.map((n) => n.id), to.id, this.ctx(signal));
      for (const node of batch) this.noteRelocated(node, joinPan(to.path, node.path.slice(node.path.lastIndexOf("/") + 1)));
    }
    return nodes.map((n) => ({ id: n.id }));
  }

  async rmdirIfEmpty(node: WriteNode, signal?: AbortSignal): Promise<boolean> {
    try {
      if ((await listDirEntries(node.id, this.ctx(signal))).length > 0) return false;
    } catch (err) {
      // 已经没了：没有要删的
      if (err instanceof RemoteDirNotFoundError) return false;
      throw err;
    }
    await fsDeleteMany([node.id], this.ctx(signal));
    dropSubtree(node.path);
    forgetPathsUnder(this.account.name, node.path);
    return true;
  }

  /** 115 的删除是进回收站 */
  async remove(node: WriteNode, signal?: AbortSignal): Promise<void> {
    await fsDeleteMany([node.id], this.ctx(signal));
    dropSubtree(node.path);
    forgetPathsUnder(this.account.name, node.path);
  }

  /**
   * 网页端上传（cloud-115/upload.ts）。存下来的名字扩展名是小写的，回的 name 就是它。
   * 不清进程内的目录缓存：首轮一传几万个，每传一个清一次，界面、302 这些用缓存的都要重新打 115；
   * 上传前查重的那次列目录本来就绕开缓存
   */
  async upload(parent: { id: string; path: string }, name: string, source: UploadSource, signal?: AbortSignal): Promise<DriveEntry> {
    const startedAt = Date.now();
    let r: Uploaded115;
    try {
      r = await deps.uploadFile115(parent.id, name, source, this.ctx(signal));
    } catch (err) {
      if (!isLandedUnknown(err) || signal?.aborted) throw err;
      const found = await this.findLanded(parent.id, name, source.path, startedAt, signal);
      if (!found) throw err;
      log.warn({ account: this.account.name, dir: parent.path, name: found.name, err: err instanceof Error ? err.message : String(err) }, "上传的结果没拿到，列目录看到这一份已经在了，按传上去算");
      r = found;
    }
    rememberPath({ fileId: r.fileId, parentId: parent.id, name: r.name, path: joinPan(parent.path, r.name), isDir: false, accountName: this.account.name });
    return {
      id: r.fileId,
      name: r.name,
      isDir: false,
      size: r.size,
      ...(r.sha1 ? { hash: r.sha1 } : {}),
      ...(r.ptime > 0 ? { contentAt: r.ptime * 1000 } : {}),
    };
  }

  /**
   * 上传结果没拿到（见 cloud-115/upload.ts 的 isLandedUnknown）：绕开缓存列父目录，找同名（115 会把扩展名改小写，所以不分大小写）、
   * sha1 和本地一样、上传时间不早于这次开始的那一份。115 登记可能慢几秒，隔一会儿再看。
   * 上传前那次查重已经确认过没有内容一样的同名文件，所以找到的就是这一次传的
   */
  private async findLanded(parentId: string, name: string, localPath: string, startedAt: number, signal?: AbortSignal): Promise<Uploaded115 | null> {
    const sha1 = await sha1OfFile(localPath);
    const want = name.toLowerCase();
    for (const delay of deps.landedCheckDelaysMs) {
      if (delay > 0) await sleep(delay, undefined, { signal });
      const hit = (await deps.listDirEntries(parentId, this.ctx(signal), undefined, { fresh: true })).find(
        (e) =>
          e.fid !== undefined && e.fid !== null && e.n.toLowerCase() === want && String(e.sha ?? "").toUpperCase() === sha1 && Number(e.tp) * 1000 >= startedAt - LANDED_CLOCK_SLACK_MS,
      );
      if (hit) return { fileId: String(hit.fid), name: hit.n, size: Number(hit.s ?? 0), sha1, ptime: Number(hit.tp) || 0 };
    }
    return null;
  }
}
