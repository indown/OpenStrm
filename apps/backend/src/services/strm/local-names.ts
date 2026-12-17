/**
 * 网盘上的名字，在本地该用哪个名字去开。
 *
 * 同一个名字能有几种写法：é、ガ、한 有两种 Unicode 编码（合成的一个字符，或者字母加符号），看着一样；再就是大小写。
 * Linux 的盘按字节分，是几个文件。macOS、Windows 的盘当成同一个，名字留着最先建的那种：网盘上是另一种写法时，写进去的是同一个文件，
 * 列出来的名字却对不上。逐字比就永远是「缺一个、多一个」，每轮重写一遍，本地改过的 nfo 被网盘旧版盖掉（issue #14）。
 *
 * 也不能拿网盘的写法直接去开、指望盘自己认：macOS 的 Docker 里，目录被另一种写法碰过一次，下次用原名列它必报一次 ENOENT
 * （2026-12-17 实测，.claude/plans/unicode-names.md）。所以凡是从网盘的名字去开本地的，都先在这里换成它在本地的名字。
 * Linux 上两个名字分得清，这里什么都不做，原样拼路径。
 */
import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { listDirents, pathExists } from "../../lib/fs.js";
import { nameKey } from "./naming.js";

/** 一块盘怎么认名字 */
export interface NameRules {
  /** 不分大小写 */
  anyCase: boolean;
  /** 不分 Unicode 写法 */
  anySpelling: boolean;
}

const STRICT: NameRules = { anyCase: false, anySpelling: false };
const rulesByDir = new Map<string, NameRules>();
let forced: NameRules | null = null;

/** 仅供测试：当每块盘都是这样认名字的；null 恢复成真去试 */
export function __test_forceNameRules(rules: NameRules | null): void {
  forced = rules;
}

/**
 * dir 所在的盘怎么认名字：放一个空文件进去，用别的写法开开看，马上删掉。每个目录一个进程里只试一次。
 * 只拿文件试，不碰目录（原因见开头）。目录还没建的看它上一层；写不进去的按分得清算，下次再试
 */
export async function nameRules(dir: string): Promise<NameRules> {
  const known = forced ?? rulesByDir.get(dir);
  if (known) return known;
  let at = dir;
  while (!(await pathExists(at)) && path.dirname(at) !== at) at = path.dirname(at);
  const name = `.openstrm-é-${randomUUID().slice(0, 8)}`.normalize("NFC");
  const file = path.join(at, name);
  try {
    await fsp.writeFile(file, "", { flag: "wx" });
  } catch {
    return STRICT;
  }
  try {
    const rules = { anyCase: await pathExists(path.join(at, name.toUpperCase())), anySpelling: await pathExists(path.join(at, name.normalize("NFD"))) };
    rulesByDir.set(dir, rules);
    return rules;
  } finally {
    // 删不掉（被占着、只许建不许删的共享目录）也别把调用方带倒：是个空的隐藏文件，留着不碍事
    await fsp.rm(file, { force: true }).catch(() => {});
  }
}

/** dir 这块盘上两个名字算不算同一个，就看这个键一不一样；大小写、Unicode 写法都分得清的（Linux）是 null */
export async function nameKeyOn(dir: string): Promise<((name: string) => string) | null> {
  const { anyCase, anySpelling } = await nameRules(dir);
  if (anyCase && anySpelling) return nameKey;
  if (anySpelling) return (name) => name.normalize("NFC");
  return anyCase ? (name) => name.toLowerCase() : null;
}

/** 一批路径共用的目录清单：列过的不再列。这一批自己新建的不在里面，也不用在——新建的本来就是照网盘的写法建的 */
export type Listings = Map<string, Promise<string[]>>;

/**
 * root 下面 rel（网盘上的写法）在本地的完整路径：沿途已经有的目录、文件用它们在本地的名字，还没有的照网盘的写。
 * 一条条来的用它；整棵对照用 matchLocalNames
 */
export async function onDisk(root: string, rel: string, listings: Listings = new Map()): Promise<string> {
  const key = await nameKeyOn(root);
  if (!key) return path.join(root, rel);
  let cur = root;
  for (const seg of rel.split("/").filter(Boolean)) {
    let listing = listings.get(cur);
    if (!listing) listings.set(cur, (listing = listDirents(cur).then((entries) => entries.map((e) => e.name), () => [])));
    const names = await listing;
    cur = path.join(cur, names.includes(seg) ? seg : (names.find((n) => key(n) === key(seg)) ?? seg));
  }
  return cur;
}

/* ------------------------------- 整棵对照 ------------------------------- */

export interface NameMatch {
  /** 本地已经有了、只是写法不同的：网盘的写法 → 本地的名字 */
  aliases: ReadonlyMap<string, string>;
  /** 网盘的这一项要不要在本地新建：本地已经有了的、和另一项落到同一个名字上的（两个看着一样的并存，只放得下一个）都不用 */
  isNew(remote: string): boolean;
  /** 本地的一项换成网盘的写法，好拿去逐字对照。网盘上没有它的，所在的目录换，它自己的名字照旧 */
  respell(local: string): string;
  /** 反过来：网盘的写法（或者 respell 换出来的）在本地该用的名字。本地还没有的，所在的目录换，它自己照网盘的写 */
  locate(remote: string): string;
}

export interface NameLists {
  /** 网盘条目落到本地该叫的名字（相对路径） */
  remote: Iterable<string>;
  /** 本地的条目，文件和目录都要有 */
  local: readonly string[];
}

const dirOf = (p: string): string => p.slice(0, Math.max(p.lastIndexOf("/"), 0));

/** 纯函数，key 一样的就是同一个名字。网盘的写法在本地全都照用就行的是 null */
export function pairNames(remote: Iterable<string>, local: readonly string[], key: (name: string) => string): NameMatch | null {
  const listed = new Set(local);
  /** 键 → 本地的名字：已经有的，加上这一轮要新建的 */
  const byKey = new Map(local.map((p) => [key(p), p]));
  /** 网盘的每一项（连同各级目录：双向同步要知道「只有本地有的图」该传进网盘哪个目录）→ 本地该用的名字 */
  const placed = new Map<string, string>();
  /** 要新建的 → 为网盘的哪一项建的 */
  const builtFor = new Map<string, string>();
  const under = (convert: (dir: string) => string, p: string): string => {
    const dir = dirOf(p);
    return dir ? `${convert(dir)}/${p.slice(dir.length + 1)}` : p;
  };
  let same = true;
  const place = (p: string): string => {
    const known = placed.get(p);
    if (known !== undefined) return known;
    // 先放目录：里面的文件直接对上了，目录也得记下来
    const fresh = under(place, p);
    const k = key(p);
    let own = listed.has(p) ? p : byKey.get(k);
    if (own === undefined) {
      own = fresh;
      byKey.set(k, own);
      builtFor.set(own, p);
    }
    if (own !== p) same = false;
    placed.set(p, own);
    return own;
  };
  for (const p of remote) place(p);
  if (same) return null;

  const aliases = new Map([...placed].filter(([p, own]) => p !== own && listed.has(own)));
  // 网盘上允许两个看着一样的并存：正好也有本地这种写法的，本地这份归它，不换
  const spelling = new Map([...aliases].filter(([, own]) => !placed.has(own)).map(([p, own]) => [own, p]));
  const respell = (p: string): string => (placed.has(p) ? p : (spelling.get(p) ?? under(respell, p)));
  const locate = (p: string): string => placed.get(p) ?? (listed.has(p) ? p : under(locate, p));
  return { aliases, isNew: (p) => builtFor.get(locate(p)) === p, respell, locate };
}

/**
 * 网盘和本地逐字对不上的，哪些在 root 这块盘上其实是同一个；没有是 null。
 * 两份清单（见 pairNames）到要用时才拿：分得清的盘（Linux）用不上，不白算
 */
export async function matchLocalNames(root: string, lists: () => NameLists | Promise<NameLists>): Promise<NameMatch | null> {
  const key = await nameKeyOn(root);
  if (!key) return null;
  const { remote, local } = await lists();
  return pairNames(remote, local, key);
}

/** 这个名字有没有两种 Unicode 写法（英文、汉字都只有一种） */
export const hasTwoSpellings = (name: string): boolean => name.normalize("NFC") !== name.normalize("NFD");
