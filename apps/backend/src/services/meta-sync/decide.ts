/**
 * 元数据双向同步的判定（.claude/plans/meta-sync.md「判定」）：纯函数，不碰网盘、不碰磁盘。
 * 输入两边现在的样子和上次一致时的记录，输出这一轮要做的事：下载（含覆盖本地）、删本地、上传（含替换网盘上的旧版本）。
 *
 * 几条规则（为什么这么定见方案）：
 *   - 两边按「目录原样 + 文件名不分大小写」配对：115 上传会把扩展名改成小写，本地 X.JPG 传上去是 X.jpg。
 *     本地的盘不分 Unicode 写法时，先用 LocalMetaFile.at 换成网盘的写法再比；这里不能自己放宽：网盘上允许两个看着一样的并存，
 *     归到一起的话，传这个会把那个当旧版删掉。
 *   - 内容一样就不动：大小相同算一样，网盘给哈希（115）再比 sha1。
 *   - 方向先看哪边变了（本地大小 / 修改时间变了、网盘出现了记录以外的 id），两边都变了或者没有记录才比时间，较新的赢。
 *   - 本地有网盘没有：跟着网盘上已经没了的视频走的附属文件、父目录在网盘上没了的（附属目录名单除外）删本地，别的上传。
 *   - 网盘有本地没有：下载。两边都不删，只在一边删掉的会被补回来。
 *   - 拿不准的这一轮跳过（搜索还没收录、本地刚改过、0 字节、只差大小写的两个本地文件、读不了的），按原因计数。
 * 要比 sha1 而本地 sha1 不知道时，第一遍回 needHash，调用方算完带着 sha1 再调一遍（hashPass）。
 */
import path from "node:path";
import type { MetaSkipReason } from "@openstrm/shared";

export interface LocalMetaFile {
  /** 相对任务目录。开文件、记「上次一致」都用它 */
  rel: string;
  /** 它在网盘那边的写法，和网盘对照、算往哪个目录传都用它；不给就是 rel。只有不分大小写 / Unicode 写法的盘上会不一样（strm/local-names.ts） */
  at?: string;
  size: number;
  mtimeMs: number;
}

export interface RemoteMetaFile {
  rel: string;
  id: string;
  size: number;
  /** 大写十六进制 */
  hash?: string;
  /** 毫秒，见 DriveEntry.contentAt */
  contentAt?: number;
}

export interface MetaStateRecord {
  localSize: number;
  localMtime: number;
  /** 大写十六进制；空串是没算过 */
  localSha1: string;
  remoteId: string;
}

export interface DecideInput {
  /** 白名单扩展名（小写带点）= 设置里的下载扩展名 */
  whitelist: ReadonlySet<string>;
  /** 视频扩展名（小写带点）= 设置里的 strm 扩展名：认附属文件跟着哪个视频 */
  strmExts: ReadonlySet<string>;
  /** 远端清单（listSubtree：文件 + 顶层空目录），相对任务目录；文件在不在以它为准 */
  remotePaths: readonly string[];
  /** 远端白名单文件的元数据（listMetaFiles） */
  remoteMeta: readonly RemoteMetaFile[];
  /** 本地的白名单文件 */
  local: readonly LocalMetaFile[];
  /** 本地的 strm 文件（相对路径，网盘的写法） */
  localStrm: readonly string[];
  /** 视频没了、strm 已经先被清掉的（相对路径，见 repositories/meta-sync.ts 的 readGoneStrm）：认孤儿时当它还在 */
  gone?: readonly string[];
  /** 上次一致时的记录，键是本地相对路径 */
  records: ReadonlyMap<string, MetaStateRecord>;
  /** 已经算好的本地 sha1（大写），键是本地相对路径 */
  sha1: ReadonlyMap<string, string>;
  /** 网盘给不给内容哈希（115 给）：不给就只比大小 */
  remoteHasHash: boolean;
  /** 第二遍：该算的 sha1 已经算过了，还没有的是读不了 */
  hashPass?: boolean;
  /** 本地的盘不分 Unicode 写法：认附属文件跟着哪个视频时也不分（Emby 照本地的名字写 nfo，视频的名字是网盘的写法） */
  anySpelling?: boolean;
  /** 现在（毫秒） */
  now: number;
}

export interface MetaDownload {
  /** 网盘上的相对路径 */
  remote: string;
  /** 落到本地的相对路径（覆盖本地时用本地的名字，大小写可能和网盘不同） */
  local: string;
  remoteId: string;
  remoteHash?: string;
}

export interface MetaUpload {
  /** 本地相对路径 */
  local: string;
  /** 网盘上的目标目录（相对任务目录，根是空串） */
  dir: string;
  /** 传上去用的名字（本地的名字；115 存下来扩展名会变小写） */
  name: string;
  /** 要先删掉的网盘旧版本（同名并存时不止一个） */
  replace: Array<{ id: string; rel: string }>;
  /** 要先建的目录（相对任务目录，从上往下）：只会是附属目录名单里的 */
  mkdirs: string[];
}

export interface DecideResult {
  /** 第一遍：这些本地文件要先算 sha1 */
  needHash: string[];
  downloads: MetaDownload[];
  deleteLocal: string[];
  uploads: MetaUpload[];
  /** 两边一致、要刷新记录的：本地相对路径 → 网盘那份 */
  same: Array<{ local: string; remoteId: string; hash?: string }>;
  skipped: Partial<Record<MetaSkipReason, number>>;
  /**
   * 一轮要删的太多（像是导出不全）：deleteLocal 是空的，调用方连 strm 的清理一起先不做。
   * 要删的这些放在 massDeleteCandidates：调用方第一次碰到只提醒、记下时间，过了 MASS_DELETE_CONFIRM_MS 还是这样就照删
   */
  massDelete: boolean;
  massDeleteCandidates: string[];
  warning?: string;
  /** 记录表里可以删的：两边都没了的路径 */
  staleRecords: string[];
}

/** 附属目录：网盘上没有也先建再传（名单取自 qMediaSync 的 uploadDirNames） */
export const UPLOAD_DIR_NAMES: ReadonlySet<string> = new Set([
  "extrafanart",
  "exfanarts",
  "extrafanarts",
  "extras",
  "specials",
  "shorts",
  "scenes",
  "featurettes",
  "behind the scenes",
  "trailers",
  "interviews",
  "subs",
]);

/** 本地这么久之内改过的先不动：Emby 写 nfo、海报是一阵一阵的 */
export const RECENT_MS = 2 * 60_000;
/** 一轮要删的本地元数据超过本地白名单文件的一半、而且多于这么多个，像是导出不全，这一轮不删 */
export const MASS_DELETE_MIN = 20;
/**
 * 一轮要删的太多时，第一次碰到之后隔多久、再碰到还是这样就当网盘上真删了，照删。
 * 不然用户真在网盘上删了一大块（小库删一部剧），本地永远删不掉（2026-12-14 评审，维护者定 30 分钟）
 */
export const MASS_DELETE_CONFIRM_MS = 30 * 60_000;

const dirOf = (rel: string): string => {
  const i = rel.lastIndexOf("/");
  return i < 0 ? "" : rel.slice(0, i);
};
const baseOf = (rel: string): string => rel.slice(rel.lastIndexOf("/") + 1);
const stemOf = (name: string): string => {
  const ext = path.extname(name);
  return ext ? name.slice(0, -ext.length) : name;
};
/** 认附属文件跟着哪个视频时比的名字主体 */
const stemKey = (name: string, anySpelling = false): string => (anySpelling ? stemOf(name).normalize("NFC") : stemOf(name));
const extOf = (rel: string): string => path.extname(rel).toLowerCase();
/** 配对用的键：目录原样，文件名不分大小写 */
export const metaKeyOf = (rel: string): string => `${dirOf(rel)}/${baseOf(rel).toLowerCase()}`;
const atOf = (f: LocalMetaFile): string => f.at ?? f.rel;
/** collectFilesAndTopEmptyDirs 认文件的规则：最后一段带扩展名 */
const looksLikeFile = (rel: string): boolean => /\.[a-z0-9]+$/i.test(baseOf(rel));

function bump(skipped: Partial<Record<MetaSkipReason, number>>, reason: MetaSkipReason, n = 1): void {
  skipped[reason] = (skipped[reason] ?? 0) + n;
}

/** 网盘上存在的目录：每个条目的各级父目录，加上顶层空目录本身；根是空串 */
function remoteDirsOf(remotePaths: readonly string[]): Set<string> {
  const dirs = new Set<string>([""]);
  for (const p of remotePaths) {
    const segs = p.split("/").filter(Boolean);
    const upto = looksLikeFile(p) ? segs.length - 1 : segs.length;
    for (let i = 1; i <= upto; i++) dirs.add(segs.slice(0, i).join("/"));
  }
  return dirs;
}

/** 视频的名字主体，按目录分 */
function stemsByDir(paths: readonly string[], keep: (p: string) => boolean, anySpelling?: boolean): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const p of paths) {
    if (!keep(p)) continue;
    const d = dirOf(p);
    let set = out.get(d);
    if (!set) out.set(d, (set = new Set()));
    set.add(stemKey(baseOf(p), anySpelling));
  }
  return out;
}

/** 附属文件跟着哪个视频：同目录，名字主体等于视频名，或者以「视频名.」「视频名-」开头，取最长的（同 organize/local-naming.ts） */
function followedStem(fileName: string, stems: Iterable<string>, anySpelling?: boolean): string | null {
  const stem = stemKey(fileName, anySpelling);
  let best: string | null = null;
  for (const s of stems) {
    if (!(stem === s || stem.startsWith(`${s}.`) || stem.startsWith(`${s}-`))) continue;
    if (best === null || s.length > best.length) best = s;
  }
  return best;
}

export function decideMetaSync(input: DecideInput): DecideResult {
  const result: DecideResult = { needHash: [], downloads: [], deleteLocal: [], uploads: [], same: [], skipped: {}, massDelete: false, massDeleteCandidates: [], staleRecords: [] };
  if (input.remotePaths.length === 0 && input.local.length > 0) {
    result.warning = "远端目录为空，像是目录导出出了问题，这一轮双向同步跳过";
    return result;
  }

  const remoteDirs = remoteDirsOf(input.remotePaths);
  const exportFiles = new Set(input.remotePaths.filter(looksLikeFile));
  const cloudVideoStems = stemsByDir(input.remotePaths, (p) => input.strmExts.has(extOf(p)), input.anySpelling);
  const localStrmStems = stemsByDir([...input.localStrm, ...(input.gone ?? [])], (p) => extOf(p) === ".strm", input.anySpelling);

  // 网盘这边：元数据按键分组；路径对不上导出的不用（缓存旧了，这一轮跳过）
  const remote = new Map<string, RemoteMetaFile[]>();
  for (const m of input.remoteMeta) {
    if (!input.whitelist.has(extOf(m.rel))) continue;
    if (!exportFiles.has(m.rel)) {
      bump(result.skipped, "path-mismatch");
      continue;
    }
    const k = metaKeyOf(m.rel);
    remote.set(k, [...(remote.get(k) ?? []), m]);
  }
  // 导出里有、搜索里没有的白名单文件（还没收录）：按键记下网盘上的路径
  const unindexed = new Map<string, string>();
  for (const p of exportFiles) {
    if (!input.whitelist.has(extOf(p))) continue;
    const k = metaKeyOf(p);
    if (!remote.has(k) && !unindexed.has(k)) unindexed.set(k, p);
  }

  // 本地这边：按键分组，同一个键上有两个文件（只差大小写）的跳过
  const local = new Map<string, LocalMetaFile>();
  const conflicted = new Set<string>();
  for (const f of input.local) {
    if (!input.whitelist.has(extOf(f.rel))) continue;
    const k = metaKeyOf(atOf(f));
    if (local.has(k) || conflicted.has(k)) {
      if (local.has(k)) bump(result.skipped, "case-conflict");
      local.delete(k);
      conflicted.add(k);
      bump(result.skipped, "case-conflict");
      continue;
    }
    local.set(k, f);
  }

  const deleteCandidates: string[] = [];
  const keys = new Set([...local.keys(), ...remote.keys(), ...unindexed.keys()]);
  for (const k of keys) {
    if (conflicted.has(k)) continue;
    const L = local.get(k);
    const C = remote.get(k) ?? [];

    if (!L) {
      // 网盘有、本地没有：下载（同名几份时下最新的）。还没收录的也下：不用比，导出里的路径就够了
      if (C.length > 0) {
        const newest = newestOf(C);
        result.downloads.push({ remote: newest.rel, local: newest.rel, remoteId: newest.id, ...(newest.hash ? { remoteHash: newest.hash } : {}) });
      } else {
        const p = unindexed.get(k);
        if (p) result.downloads.push({ remote: p, local: p, remoteId: "" });
      }
      continue;
    }

    if (L.size === 0) {
      bump(result.skipped, "empty");
      continue;
    }
    const rec = input.records.get(L.rel);
    const localChanged = !rec || rec.localSize !== L.size || rec.localMtime !== Math.round(L.mtimeMs);
    // 刚改过的先不动（Emby 写 nfo、海报是一阵一阵的）。和记录一样的不算：那是我们自己刚下载 / 刚核对过的，不是 Emby 还在写
    if (localChanged && input.now - L.mtimeMs < RECENT_MS) {
      bump(result.skipped, "recent");
      continue;
    }

    if (C.length === 0) {
      if (unindexed.has(k)) {
        // 网盘上有（导出里看得到），只是没有元数据可比
        bump(result.skipped, "not-indexed");
        continue;
      }
      // 本地有、网盘没有
      const dir = dirOf(atOf(L));
      if (isOrphanSidecar(L.rel, cloudVideoStems.get(dir), localStrmStems.get(dir), input.anySpelling)) {
        deleteCandidates.push(L.rel);
        continue;
      }
      const mkdirs = missingDirs(dir, remoteDirs);
      if (mkdirs === null) {
        deleteCandidates.push(L.rel);
        continue;
      }
      result.uploads.push({ local: L.rel, dir, name: baseOf(atOf(L)), replace: [], mkdirs });
      continue;
    }

    // 两边都有
    const cloudChanged = !rec || C.some((c) => c.id !== rec.remoteId);
    if (rec && !localChanged && !cloudChanged) continue;

    const knownSha = input.sha1.get(L.rel) ?? (rec && !localChanged && rec.localSha1 ? rec.localSha1 : undefined);
    const sameSize = C.filter((c) => c.size === L.size);
    let equal: RemoteMetaFile | undefined;
    if (!input.remoteHasHash) {
      // 没有哈希只能比大小；记录说本地改过（大小或修改时间变了）就当内容变了，不然大小没变的改动永远传不上去
      if (!(rec && localChanged)) equal = sameSize[0];
    } else if (sameSize.length > 0) {
      if (!knownSha && sameSize.some((c) => c.hash)) {
        if (input.hashPass) bump(result.skipped, "unreadable");
        else result.needHash.push(L.rel);
        continue;
      }
      equal = sameSize.find((c) => !c.hash || c.hash === knownSha);
    }
    if (equal) {
      result.same.push({ local: L.rel, remoteId: equal.id, ...(knownSha ? { hash: knownSha } : equal.hash ? { hash: equal.hash } : {}) });
      continue;
    }

    const newest = newestOf(C);
    const localNewer = L.mtimeMs >= (newest.contentAt ?? 0);
    const localWins = !rec ? localNewer : localChanged && !cloudChanged ? true : !localChanged && cloudChanged ? false : localNewer;
    if (localWins) {
      result.uploads.push({ local: L.rel, dir: dirOf(atOf(L)), name: baseOf(atOf(L)), replace: C.map((c) => ({ id: c.id, rel: c.rel })), mkdirs: [] });
    } else {
      result.downloads.push({ remote: newest.rel, local: L.rel, remoteId: newest.id, ...(newest.hash ? { remoteHash: newest.hash } : {}) });
    }
  }

  if (deleteCandidates.length > MASS_DELETE_MIN && deleteCandidates.length > input.local.length / 2) {
    result.massDelete = true;
    result.massDeleteCandidates = deleteCandidates;
    bump(result.skipped, "mass-delete", deleteCandidates.length);
    result.warning = `这一轮要删 ${deleteCandidates.length} 个本地元数据（本地一共 ${input.local.length} 个），像是目录导出不全，这一轮不删`;
  } else {
    result.deleteLocal = deleteCandidates;
  }

  if (input.hashPass) result.needHash = [];
  const localRels = new Set(input.local.map((f) => f.rel));
  const remoteKeys = new Set([...remote.keys(), ...unindexed.keys()]);
  for (const rel of input.records.keys()) {
    if (!localRels.has(rel) && !remoteKeys.has(metaKeyOf(rel))) result.staleRecords.push(rel);
  }
  return result;
}

function newestOf(list: readonly RemoteMetaFile[]): RemoteMetaFile {
  return list.reduce((a, b) => ((b.contentAt ?? 0) > (a.contentAt ?? 0) ? b : a));
}

/**
 * 「视频没了」（gone）哪些还要接着记：网盘上没再出现同名的视频、本地又还有跟着它走的附属文件。
 * 这一轮没轮到处理的（那一步失败了、刚改过的先不动）要留到下一轮；都处理完的、视频又回来了的不用再记
 */
export function goneStillNeeded(input: { gone: readonly string[]; remotePaths: readonly string[]; strmExts: ReadonlySet<string>; localMeta: Iterable<string>; anySpelling?: boolean }): string[] {
  const cloud = stemsByDir(input.remotePaths, (p) => input.strmExts.has(extOf(p)), input.anySpelling);
  const gone = stemsByDir(input.gone, () => true, input.anySpelling);
  const needed = new Set<string>();
  for (const rel of input.localMeta) {
    const dir = dirOf(rel);
    const goneStems = gone.get(dir);
    if (!goneStems) continue;
    const best = followedStem(baseOf(rel), new Set([...(cloud.get(dir) ?? []), ...goneStems]), input.anySpelling);
    if (best !== null && !cloud.get(dir)?.has(best)) needed.add(`${dir}/${best}`);
  }
  return input.gone.filter((p) => needed.has(`${dirOf(p)}/${stemKey(baseOf(p), input.anySpelling)}`));
}

/** 跟着一个网盘上已经没了的视频走（本地还剩它的 strm）：这一集换版本或者删了，它的 nfo、缩略图不该传上去 */
function isOrphanSidecar(rel: string, cloudStems: Set<string> | undefined, localStems: Set<string> | undefined, anySpelling?: boolean): boolean {
  const stems = new Set([...(cloudStems ?? []), ...(localStems ?? [])]);
  const best = followedStem(baseOf(rel), stems, anySpelling);
  if (best === null) return false;
  return !(cloudStems?.has(best) ?? false);
}

/**
 * 父目录在网盘上没了时，从下往上找到第一个还在的目录，中间缺的几层名字都在附属目录名单里才回要建的目录（从上往下）；
 * 父目录本来就在回空数组；有一层不在名单里回 null（片子在网盘上删了，按第 4 条删本地）
 */
function missingDirs(dir: string, remoteDirs: ReadonlySet<string>): string[] | null {
  if (remoteDirs.has(dir)) return [];
  const missing: string[] = [];
  let cur = dir;
  while (cur !== "" && !remoteDirs.has(cur)) {
    if (!UPLOAD_DIR_NAMES.has(baseOf(cur).toLowerCase())) return null;
    missing.unshift(cur);
    cur = dirOf(cur);
  }
  return missing;
}
