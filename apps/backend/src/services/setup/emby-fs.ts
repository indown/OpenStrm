/**
 * 从 Emby 的角度看文件系统：strm 目录在它那边是哪个路径、网盘挂载它读不读得到。
 *
 * strm 目录放一个标记文件再去 Emby 那边找：找得到，就证明两边是同一个目录，路径也知道了。
 * 不逐级翻 Emby 的目录：里面多半挂着网盘，翻进去每一层都会变成发给网盘的请求。只看几个地方——
 * 上次找到的、媒体库指着的（和它们的上级）、Emby 的挂载点，以及挂载点接上「数据目录在宿主机上的后几段」
 * （挂的是上一级目录、或者 Emby 直接装在宿主机上的就是这种）。
 */
import { randomBytes } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { mapLimit } from "../../lib/async.js";
import { messageOf } from "../../lib/errors.js";
import { HttpError } from "../../lib/http-error.js";
import { DATA_DIR } from "../../paths.js";
import { emby, ok } from "./emby-http.js";
import { dataDirOnHost } from "./host-path.js";

const CONCURRENCY = 6;
/** 我们给的那一行 compose 就是挂到这里 */
export const SUGGESTED_DIR = "/strm";

export interface EmbyDirListing {
  dirs: string[];
  files: string[];
}

const isWindows = (p: string): boolean => /^([a-z]:|\\\\)/i.test(p);

/** Emby 那边的路径拼接：Windows 上的用反斜杠 */
export function embyJoin(dir: string, ...rest: string[]): string {
  const sep = isWindows(dir) ? "\\" : "/";
  const parts = rest.flatMap((r) => r.split(/[\\/]/)).filter(Boolean);
  return [dir.replace(/[\\/]+$/, ""), ...parts].join(sep) || "/";
}

const normalized = (p: string): string => {
  const s = p.replace(/\\/g, "/").replace(/\/+$/, "");
  return isWindows(p) ? s.toLowerCase() : s;
};

/** a 是不是 b 本身或它的上级目录 */
export const embyContains = (a: string, b: string): boolean => {
  const [x, y] = [normalized(a), normalized(b)];
  return x === y || y.startsWith(`${x}/`);
};

/** 上级目录，从近到远，不含根 */
function parentsOf(p: string): string[] {
  const sep = isWindows(p) ? "\\" : "/";
  const parts = p.replace(/[\\/]+$/, "").split(/[\\/]/);
  const out: string[] = [];
  for (let n = parts.length - 1; n > 1; n--) out.push(parts.slice(0, n).join(sep));
  return out;
}

export async function listEmbyDir(dir: string): Promise<EmbyDirListing | null> {
  const r = await emby(`/Environment/DirectoryContents?Path=${encodeURIComponent(dir)}&IncludeFiles=true&IncludeDirectories=true`).catch(() => null);
  if (!r || !ok(r) || !Array.isArray(r.body)) return null;
  const entries = r.body as Array<{ Name?: string; Type?: string }>;
  const names = (want: boolean): string[] => entries.filter((e) => (e.Type === "File") !== want).map((e) => e.Name ?? "").filter(Boolean);
  return { dirs: names(true), files: names(false) };
}

/** 系统自己的挂载点：里面不会有片子，也不会有 strm */
const SYSTEM = /^\/(proc|sys|dev|etc|run|usr|bin|sbin|lib|lib64|boot|snap|var\/(run|lib\/docker))(\/|$)/;

export async function embyMountPoints(): Promise<string[]> {
  const r = await emby("/Environment/Drives").catch(() => null);
  if (!r || !ok(r) || !Array.isArray(r.body)) return [];
  return (r.body as Array<{ Path?: string }>).map((d) => d.Path ?? "").filter((p) => p && p !== "/" && !SYSTEM.test(p));
}

/** 在本地几个目录里各放一个标记文件，做完就删。任务的目录可能还没有，写不进去的跳过；整个数据目录都写不进去就抛：那是我们自己这边坏了，怪不着 Emby */
async function withMarkers<T>(dirs: Map<string, string>, fn: (markers: Map<string, string>) => Promise<T>): Promise<T> {
  const markers = new Map<string, string>();
  const files: string[] = [];
  try {
    for (const [key, dir] of dirs) {
      const name = `openstrm-check-${randomBytes(6).toString("hex")}.txt`;
      const file = path.join(dir, name);
      try {
        if (key === "") await fsp.mkdir(dir, { recursive: true });
        await fsp.writeFile(file, "OpenStrm 在核对 Emby 看不看得到这个目录，马上就删\n", { flag: "wx" });
      } catch (err) {
        if (key === "") throw new HttpError(500, `OpenStrm 自己写不进 strm 目录，磁盘满了或者目录是只读的：${messageOf(err)}`);
        continue;
      }
      files.push(file);
      markers.set(name, key);
    }
    return await fn(markers);
  } finally {
    await Promise.all(files.map((f) => fsp.rm(f, { force: true })));
  }
}

/** 挨批去 Emby 那边看，标记都找到了就停。回「本地目录的键 → Emby 里的路径」 */
async function searchMarkers(markers: Map<string, string>, batches: Array<() => Promise<string[]>>): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  const seen = new Set<string>();
  for (const batch of batches) {
    if (Object.keys(found).length === markers.size) break;
    const dirs = [...new Set(await batch())].filter((d) => d && !seen.has(d));
    dirs.forEach((d) => seen.add(d));
    await mapLimit(dirs, CONCURRENCY, async (dir) => {
      if (Object.keys(found).length === markers.size) return;
      for (const file of (await listEmbyDir(dir))?.files ?? []) {
        const key = markers.get(file);
        if (key !== undefined) found[key] ??= dir;
      }
    });
  }
  return found;
}

export interface LocateInput {
  /** 上次找到的 */
  remembered: Record<string, string>;
  /** 媒体库指着的目录 */
  libraryDirs: string[];
  /** 任务 id → 本地目录的绝对路径 */
  tasks: Map<string, string>;
}

/**
 * 数据目录在 Emby 那边是哪里。整个数据目录看不到的，再挨个看各任务自己的目录（只挂了其中一个子目录的人）。
 * 回的键是空串（整个数据目录）或者任务 id
 */
export async function locateInEmby(input: LocateInput): Promise<Record<string, string>> {
  const { host, tail } = dataDirOnHost(path.resolve(DATA_DIR));
  const suffixes = tail.map((_, i) => tail.slice(i).join("/")).slice(-6);
  const near = [...Object.values(input.remembered), ...input.libraryDirs.flatMap((d) => [d, ...parentsOf(d)])];
  const search = (markers: Map<string, string>): Promise<Record<string, string>> =>
    searchMarkers(markers, [
      async () => [...Object.values(input.remembered), SUGGESTED_DIR, host],
      async () => near,
      embyMountPoints,
      async () => (await embyMountPoints()).flatMap((m) => suffixes.map((s) => embyJoin(m, s))),
    ]);
  const whole = await withMarkers(new Map([["", path.resolve(DATA_DIR)]]), search);
  if (whole[""] !== undefined || input.tasks.size === 0) return whole;
  return withMarkers(input.tasks, (markers) => searchMarkers(markers, [async () => near, embyMountPoints]));
}

/**
 * 这个路径 Emby 读不读得到（读不到它回 404）。null 是没问出来：它回得慢、出错了。不能当成读不到，
 * 冷的网盘挂载头一次看要等上好一会儿，说成读不到的话，人就去改本来写对了的目录
 */
export async function embyCanRead(p: string): Promise<boolean | null> {
  const r = await emby("/Environment/ValidatePath", { method: "POST", body: { Path: p, ValidateWriteable: false }, timeoutMs: 20_000 }).catch(() => null);
  return !r || r.status >= 500 ? null : ok(r);
}

/**
 * 网盘在 Emby 那边挂在哪：哪个目录下面有 originPath，而且里面的东西和网盘上的对得上（names 是网盘上这个目录里的名字）。
 * 只看挂载点和它下一层：CloudDrive2、OpenList 的挂载里先是一层网盘名。strmDirs 里面的不算：那里的目录名和网盘上的一样
 */
export async function findDriveMounts(originPath: string, names: string[], strmDirs: string[]): Promise<string[]> {
  const isStrm = (p: string): boolean => strmDirs.some((d) => embyContains(d, p));
  const points = (await embyMountPoints()).filter((p) => !isStrm(p));
  const matches = async (dir: string): Promise<boolean> => {
    const listing = await listEmbyDir(embyJoin(dir, originPath));
    if (!listing) return false;
    const there = new Set([...listing.dirs, ...listing.files]);
    // 网盘上是空的没法比，目录在就算
    return names.length === 0 || names.filter((n) => there.has(n)).length * 2 >= names.length;
  };
  const found: string[] = [];
  const below: string[] = [];
  const first = originPath.split("/")[0]!;
  await mapLimit(points, CONCURRENCY, async (point) => {
    const listing = await listEmbyDir(point);
    if (!listing) return;
    if (listing.dirs.includes(first)) {
      if (await matches(point)) found.push(point);
      return;
    }
    // 下一层目录太多的不像是「一层网盘名」，别一个个翻
    if (listing.dirs.length <= 12) below.push(...listing.dirs.map((d) => embyJoin(point, d)).filter((d) => !isStrm(d)));
  });
  await mapLimit(below, CONCURRENCY, async (dir) => {
    if (await matches(dir)) found.push(dir);
  });
  return found.sort((a, b) => a.length - b.length);
}
