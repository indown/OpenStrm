/**
 * 分享不再变的网盘（115）怎么追：一条新链接对一条订阅意味着什么。纯函数，不碰网络和数据库；规则改动先过 relink.test.ts。
 *
 * 115 的分享是建好那一刻的快照，新集只会出现在新链接里（.claude/plans/follow-115.md）。资源频道的三种发法都要接得住：
 *   - 整个文件夹重新分享：目录和旧文件的 id 不变（列表里是分享者网盘里的真 id），路径也一样；
 *   - 只分享新的那一集：分享的根就是一个文件；
 *   - 换一个文件夹重新分享：目录的 id、名字变了，搬过去的旧文件 id 和 sha1 不变（真机一例 113 集全都没变），靠文件认得出来；
 *     别人发的、重新压过的版本文件就完全不一样了，所以新旧不能只按 sha1 认，要按季集。
 *
 * 所以这里分三件事：
 *   1. 关系：新链接和订阅是什么关系（同文件夹 / 同文件 / 同分享者 / 别的来源 / 无关），证据从强到弱；
 *   2. 落点：新链接里的每个目录对应订阅里的哪个目录——按 id 对上的是确定的，按里面的文件（sha1、季集）对上的是推的，
 *      都对不上的（只装新一集的分享）落到订阅里同一季最后一集所在的目录；
 *   3. 新旧：视频按季集对（见过这一集就算有了，文件换了版本也不再存一份），附属文件跟着它那一集走。
 *      见没见过按作品分开算：盯的目录里可能不止一部（几部剧放在一起、电影合集），B 剧的第 5 集不能因为 A 剧有第 5 集就算见过。
 *
 * 路径都相对订阅盯的目录（和快照、diff.ts 一个口径）。
 */
import type { FollowLinkRelation, ShareFollowEntry } from "@openstrm/shared";
import { isVideoName } from "../library/search-text.js";
import { isArtDirName, isExtrasDirName, normalizeTitle, parseMediaName, seasonDirNumber, titleCandidates, trailingNumber } from "../organize/parse-name.js";
import { baseName, parentOf, scopeIsWhole, type ListedEntry } from "./diff.js";

/* ------------------------------- 第几集 ------------------------------- */

export interface Episode {
  /** 文件名里写的季；没写是 null */
  season: number | null;
  /** 集数范围（一个文件两集的 from < to）；按日期播的是 0 */
  from: number;
  to: number;
  /** 按日期播的：YYYY-MM-DD */
  date?: string;
  /** 文件名里没有季集标记，是拿最后一个数字当的集数（`凡人 138.mp4`） */
  loose?: boolean;
}

const SUBTITLE_EXT = /\.(?:srt|ass|ssa|vtt|sup|sub|idx)$/i;
const ATTACHMENT_EXT = new Set(["nfo", "jpg", "jpeg", "png", "webp", "srt", "ass", "ssa", "vtt", "sup", "sub", "idx", "txt"]);

/**
 * 去掉文件的扩展名（视频和常见的附属文件才去；目录名里的点不动）。解析名字前先去，和整理那边一个口径：
 * `流浪地球2 (2023).mkv` 年份后面没有别的标记，不去的话 `mkv` 会被当成片名的一种写法，所有这样的文件就都「同名」了
 */
function stemOf(name: string): string {
  const i = name.lastIndexOf(".");
  if (i <= 0) return name;
  return isVideoName(name) || ATTACHMENT_EXT.has(name.slice(i + 1).toLowerCase()) ? name.slice(0, i) : name;
}

/** 文件名里明写的季集（S01E02、EP143、第 12 集、[13]、2026-11-27）；花絮、样片、认不出的是 null */
export function strictEpisode(name: string): Episode | null {
  const stem = stemOf(name);
  // 整个名字就是一个数字（`138.mp4`）：没有任何标记，算猜的（looseEpisode），用的地方另加条件
  if (/^\s*\d+\s*$/.test(stem)) return null;
  const p = parseMediaName(stem, { subtitle: SUBTITLE_EXT.test(name) });
  if (p.isExtra || p.isSample) return null;
  const season = p.season ?? (p.isSpecial ? 0 : null);
  if (p.episode !== undefined) return { season, from: p.episode, to: Math.max(p.episode, p.episodeEnd ?? p.episode) };
  if (p.absolute !== undefined) return { season, from: p.absolute, to: Math.max(p.absolute, p.absoluteEnd ?? p.absolute) };
  if (p.date) return { season: null, from: 0, to: 0, date: p.date };
  return null;
}

/** 画质、编码、音轨这类带数字的词：猜集数前先拿掉，不然 `牧神记 4k 高清 20.2160p` 会猜成 2160 */
const TECH_WORDS =
  /(?<![a-z0-9])(?:[48]k|(?:2160|1440|1080|720|576|480)[pi]?|[hx]\.?26[45]|hevc|avc|av1|(?:8|10|12)\s?bit|hdr10\+?|hdr|sdr|dv|aac(?:\d\.\d)?|e?ac3|ddp?(?:\d\.\d)?|dts(?:-?hd)?|truehd|flac|atmos|\d\.\d|web-?dl|web-?rip|blu-?ray|bdrip|remux|\d{2,3}\s?fps)(?![a-z0-9])/gi;

/**
 * 没有季集标记的文件名里猜一个集数：拿掉画质这类词，剩下的最后一个 1～4 位数字。
 * 只是个猜测（`流浪地球2.mkv` 也会猜出 2），用的地方要自己加条件：见 planRelink 里「接得上」的窗口
 */
export function looseEpisode(name: string): Episode | null {
  const stem = stemOf(name).normalize("NFKC").replace(TECH_WORDS, " ");
  const nums = [...stem.matchAll(/(?<![a-z0-9])\d{1,4}(?![a-z0-9])/gi)].map((m) => Number(m[0]));
  // 年份不是集数：还有别的数字时先不要它
  const usable = nums.length > 1 ? nums.filter((n) => !(n >= 1900 && n <= 2099)) : nums;
  const n = usable[usable.length - 1];
  return n !== undefined && n > 0 ? { season: null, from: n, to: n, loose: true } : null;
}

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** 给人看的：`S01E113`、`S01E01-E02`、`第 143 集`、`2026-11-27` */
export function episodeLabel(ep: Episode): string {
  if (ep.date) return ep.date;
  if (ep.season !== null) return `S${pad2(ep.season)}E${pad2(ep.from)}${ep.to > ep.from ? `-E${pad2(ep.to)}` : ""}`;
  return ep.to > ep.from ? `第 ${ep.from}-${ep.to} 集` : `第 ${ep.from} 集`;
}

const episodeKey = (ep: Episode): string => (ep.date ? `d:${ep.date}` : `${ep.season ?? "?"}:${ep.from}`);

/* ------------------------------- 片名 ------------------------------- */

/**
 * 一个文件名 / 目录名里认出的片名（归一过）。只有数字和季集标记的名字（`24.mp4`、`S01E18.….mkv`）没有片名。
 * 片名末尾粘着数字的（`凡人 138`、`流浪地球2`）两种写法都算：带数字的和去掉数字的——单看名字分不清那是集数还是片名的一部分
 */
export function nameTitles(name: string): string[] {
  const stem = stemOf(name);
  if (!/\p{L}/u.test(stem)) return [];
  const p = parseMediaName(stem);
  return [...new Set([p.title, ...p.titles, ...(trailingNumber(p)?.titles ?? [])].map(normalizeTitle).filter((t) => t.length >= 2))];
}

/**
 * 一个条目算哪部作品的：自己名字里的片名；名字里没写的（`S01E05.mkv`、`24.mp4`）看它上面最近一个写了片名的目录。
 * 季目录、花絮目录、图片目录不算（`Season 1`、`Extras`）
 */
export function pathTitles(path: string): string[] {
  const segs = path.split("/");
  for (let i = segs.length - 1; i >= 0; i--) {
    const seg = segs[i];
    if (i < segs.length - 1 && (seasonDirNumber(seg) !== null || isExtrasDirName(seg) || isArtDirName(seg))) continue;
    const titles = nameTitles(seg);
    if (titles.length > 0) return titles;
  }
  return [];
}

/** 一个干净的片名（关键词、作品名）拿来对的几种写法 */
function plainTitles(title: string): string[] {
  return [...new Set([title, ...titleCandidates(title)].map(normalizeTitle).filter((t) => t.length >= 2))];
}

/** 两个归一过的片名算不算同一部：一样，或者短的是长的开头（`凡人` / `凡人修仙传`）。纯英文数字的短名至少 4 个字符才认开头 */
function sameTitle(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  const ascii = [...short].every((ch) => ch.charCodeAt(0) < 128);
  const min = ascii ? 4 : 2;
  return short.length >= min && long.startsWith(short);
}

/** match 对得上 / none 名字里没有片名 / mismatch 写的是别的片名 / unknown 订阅自己拿不出片名，没法对 */
export type TitleVerdict = "match" | "none" | "mismatch" | "unknown";

function titleVerdict(own: string[], known: ReadonlySet<string>): TitleVerdict {
  if (own.length === 0) return "none";
  if (known.size === 0) return "unknown";
  for (const a of own) for (const b of known) if (sameTitle(a, b)) return "match";
  return "mismatch";
}

/* ------------------------------- 订阅见过什么 ------------------------------- */

/** 一部作品见过的集（只算视频）：每一集记着它所在的目录 */
export interface EpisodeSlots {
  /** 季 → 集 → 那一集所在的目录 */
  seasons: Map<number, Map<number, string>>;
  /** 没写季的集 → 所在的目录 */
  abs: Map<number, string>;
  /** 按日期播的 → 所在的目录 */
  dates: Map<string, string>;
}

const emptySlots = (): EpisodeSlots => ({ seasons: new Map(), abs: new Map(), dates: new Map() });

function putEpisode(slots: EpisodeSlots, ep: Episode, dir: string): void {
  if (ep.date) {
    if (!slots.dates.has(ep.date)) slots.dates.set(ep.date, dir);
    return;
  }
  let slot = slots.abs;
  if (ep.season !== null) {
    const existing = slots.seasons.get(ep.season);
    if (existing) slot = existing;
    else slots.seasons.set(ep.season, (slot = new Map()));
  }
  for (let n = ep.from; n <= ep.to; n++) if (!slot.has(n)) slot.set(n, dir);
}

/** 几份并成一份（先到的先占）；一份都没有是空的 */
function mergeSlots(list: Iterable<EpisodeSlots>): EpisodeSlots {
  const out = emptySlots();
  for (const s of list) {
    for (const [season, eps] of s.seasons) {
      let slot = out.seasons.get(season);
      if (!slot) out.seasons.set(season, (slot = new Map()));
      for (const [n, dir] of eps) if (!slot.has(n)) slot.set(n, dir);
    }
    for (const [n, dir] of s.abs) if (!out.abs.has(n)) out.abs.set(n, dir);
    for (const [d, dir] of s.dates) if (!out.dates.has(d)) out.dates.set(d, dir);
  }
  return out;
}

/** 一部作品：片名的几种写法（中文名 / 英文名 / 简称并在一起）和见过的集 */
interface KnownWork {
  titles: Set<string>;
  slots: EpisodeSlots;
}

export interface KnownIndex {
  byId: Map<string, ShareFollowEntry>;
  /** 文件按 sha1 */
  bySha: Map<string, ShareFollowEntry>;
  byPath: Map<string, ShareFollowEntry>;
  /** 目录 → 直接放在里面的名字 */
  names: Map<string, Set<string>>;
  /**
   * 见过的集，按作品分开记：盯的目录里可能不止一部（几部剧放在一起、电影合集），
   * B 剧的第 5 集不能因为 A 剧有第 5 集就算见过。算哪部作品看 pathTitles（自己的名字，没写就看上级目录）
   */
  works: KnownWork[];
  /** 哪儿都没写片名的视频（文件名没写、上级目录也没写）见过的集，按所在目录记 */
  untitled: Map<string, EpisodeSlots>;
  /** 订阅的片名（归一过） */
  titles: Set<string>;
}

export interface FollowTitleSources {
  /** 干净的片名：搜索关键词、整理记录里的作品名 */
  titles: string[];
  /** 要解析的名字：订阅名、被盯目录的名字 */
  names: string[];
}

const titlesOverlap = (own: readonly string[], titles: ReadonlySet<string>): boolean => own.some((a) => [...titles].some((b) => sameTitle(a, b)));

/** 建索引时：这个视频见过的集记到哪一份里。片名把两部连上了的（一部记的中文名、一部记的英文名）并成一部 */
function slotsToFill(idx: KnownIndex, own: readonly string[], dir: string): EpisodeSlots {
  if (own.length === 0) {
    let slots = idx.untitled.get(dir);
    if (!slots) idx.untitled.set(dir, (slots = emptySlots()));
    return slots;
  }
  const hits = idx.works.filter((w) => titlesOverlap(own, w.titles));
  let work = hits[0];
  if (!work) idx.works.push((work = { titles: new Set(), slots: emptySlots() }));
  for (const other of hits.slice(1)) {
    work.slots = mergeSlots([work.slots, other.slots]);
    for (const t of other.titles) work.titles.add(t);
    idx.works.splice(idx.works.indexOf(other), 1);
  }
  for (const t of own) work.titles.add(t);
  return work.slots;
}

export function buildKnownIndex(known: readonly ShareFollowEntry[], sources: FollowTitleSources): KnownIndex {
  const idx: KnownIndex = { byId: new Map(), bySha: new Map(), byPath: new Map(), names: new Map(), works: [], untitled: new Map(), titles: new Set() };
  for (const t of sources.titles) for (const v of plainTitles(t)) idx.titles.add(v);
  for (const n of sources.names) for (const v of [...nameTitles(n), ...plainTitles(n)]) idx.titles.add(v);
  for (const e of known) {
    idx.byPath.set(e.path, e);
    if (e.id && !idx.byId.has(e.id)) idx.byId.set(e.id, e);
    const dir = parentOf(e.path);
    const name = baseName(e.path);
    let names = idx.names.get(dir);
    if (!names) idx.names.set(dir, (names = new Set()));
    names.add(name);
    if (e.isDir) continue;
    if (e.sha1 && !idx.bySha.has(e.sha1)) idx.bySha.set(e.sha1, e);
    if (!isVideoName(name)) continue;
    const own = pathTitles(e.path);
    for (const t of own) idx.titles.add(t);
    // 没认出集数的视频也占一部作品的位置：订阅里有几部看 works 的个数
    const slots = slotsToFill(idx, own, dir);
    const ep = strictEpisode(name) ?? looseEpisode(name);
    if (ep) putEpisode(slots, ep, dir);
  }
  return idx;
}

/**
 * 一个条目对应订阅里哪部作品见过的集。own 是它算哪部作品（pathTitles），verdict 是这些片名和订阅的片名对不对得上，
 * dir 是它落到订阅里的目录（知道才给）。说不准是哪部的回 null：当没见过，也没法替它找落点
 */
export function episodesFor(idx: KnownIndex, own: readonly string[], verdict: TitleVerdict, dir?: string): EpisodeSlots | null {
  const everything = (): EpisodeSlots => mergeSlots([...idx.works.map((w) => w.slots), ...idx.untitled.values()]);
  if (own.length > 0) {
    const hits = idx.works.filter((w) => titlesOverlap(own, w.titles));
    // 订阅里就这一部：哪儿都没写片名的那些集也是它的
    if (hits.length > 0) return idx.works.length === 1 ? everything() : mergeSlots(hits.map((w) => w.slots));
    // 写着别的片名：是订阅里没见过的另一部
    if (verdict === "mismatch") return null;
    // 片名对得上订阅的名字 / 关键词，只是订阅里的文件不这么写：订阅里只有一部（或者都没写片名）才当是它
    return idx.works.length <= 1 ? everything() : null;
  }
  // 哪儿都没写片名：订阅里只有一部（或者也都没写）就当是它；有好几部的只和同一个目录里没写片名的比
  if (idx.works.length <= 1) return everything();
  return dir !== undefined ? (idx.untitled.get(dir) ?? emptySlots()) : null;
}

/** 正片的季（第 0 季是特别篇，不算） */
const realSeasons = (slots: EpisodeSlots): number[] => [...slots.seasons.keys()].filter((s) => s > 0);

/**
 * 这一集见过没有：见过就回它所在的目录，没见过是 null。
 * 一边没写季时，另一边只有一季才按集数对（`S01E143` 和 `EP143` 是同一集；有两季时 `EP12` 说不准是哪一季的）。
 * linkSeasons：新链接里视频写到的正片的季
 */
export function knownEpisodeDir(ep: Episode, slots: EpisodeSlots, linkSeasons: ReadonlySet<number>): string | null {
  if (ep.date) return slots.dates.get(ep.date) ?? null;
  const one = (n: number): string | null => {
    if (ep.season !== null) {
      const hit = slots.seasons.get(ep.season)?.get(n);
      if (hit !== undefined) return hit;
      return linkSeasons.size <= 1 ? (slots.abs.get(n) ?? null) : null;
    }
    const hit = slots.abs.get(n);
    if (hit !== undefined) return hit;
    const real = realSeasons(slots);
    return real.length === 1 ? (slots.seasons.get(real[0])!.get(n) ?? null) : null;
  };
  const first = one(ep.from);
  if (first === null) return null;
  for (let n = ep.from + 1; n <= ep.to; n++) if (one(n) === null) return null;
  return first;
}

/** 见过的最大集数：没写季的，和最后一季的 */
export function maxKnownEpisode(slots: EpisodeSlots): number {
  const real = realSeasons(slots);
  const top = real.length ? slots.seasons.get(Math.max(...real))! : new Map<number, string>();
  return Math.max(0, ...slots.abs.keys(), ...top.keys());
}

/**
 * 订阅追到哪了：见过的最后一季（都没写季是 null）和最大集数。按片名找新链接时，标题上写着更早的集数的不用看。
 * firstGap：这一套编号里缺的第一集（没有缺的是 null）——从见过的最早一集数起；订阅转过来的追更（fromSeason）
 * 这一季从第 1 集数起。有缺的集时，标题写着「更新至 N 集」、N 不小于它的帖子里可能正好有，不能凭标题跳过。
 * 盯的目录里不止一部的：标题上的集数说不准是哪部的，不拿它筛（最大集数回 0）
 */
export function knownProgress(
  known: readonly ShareFollowEntry[],
  sources: FollowTitleSources,
  fromSeason: number | null = null,
): { topSeason: number | null; maxEpisode: number; firstGap: number | null } {
  const idx = buildKnownIndex(known, sources);
  if (idx.works.length > 1) return { topSeason: null, maxEpisode: 0, firstGap: null };
  const slots = mergeSlots([...idx.works.map((w) => w.slots), ...idx.untitled.values()]);
  const real = realSeasons(slots);
  const topSeason = real.length ? Math.max(...real) : null;
  const maxEpisode = maxKnownEpisode(slots);
  // 和 maxKnownEpisode 同一套：没写季的，加上最后一季的
  const seen = new Set([...slots.abs.keys(), ...(topSeason !== null ? slots.seasons.get(topSeason)!.keys() : [])]);
  let firstGap: number | null = null;
  if (seen.size > 0) {
    const start = fromSeason !== null && (topSeason === null || topSeason === fromSeason) ? 1 : Math.min(...seen);
    for (let n = Math.max(1, start); n < maxEpisode && firstGap === null; n++) if (!seen.has(n)) firstGap = n;
  }
  return { topSeason, maxEpisode, firstGap };
}

/**
 * 这一集是不是在订阅开始之前：比订阅见过的最早一集还早。按片名找到的链接不回头补这些（noBackfill）。
 * 真机（2026-11-29）：订在单集分享上的订阅只见过那一集，同一个分享者以前发的整包会整个被当成「没见过」。
 * 拿最早一集比而不是最新一集：候选是新的先看，续上最新一集之后，夹在中间、还没续的那几集不能因此变成「更早的」。
 *   - 订阅只有一季（或者都没写季）：没写季的和这一季是同一套编号（和 knownEpisodeDir 一个口径），一起找最早的一集；
 *     更早的季算，更后面的季不算；
 *   - 订阅有好几季：写了季的和那一季比，那一季没见过就看它是不是比最早一季还早；没写季的和没写季的比，都写了季就和最早一季比；
 *   - 特别篇（第 0 季）只和特别篇比；按日期播的比日期。
 * 一个文件好几集的，有一集不早于最早那一集就不算。没东西可比的（订阅什么都没见过）说不准，不算。
 *
 * fromSeason：订阅转过来的追更订的是哪一季（人建的追更是 null）。订的是一季，入库时挑中的却可能只是最新发的那一集
 * （一集一条分享），这一季里更早的集不是「订阅之前」：写着这一季的不算；没写季的，订阅只见过这一季（或者都没写季）时
 * 和它是同一套编号，也不算。更早的季、特别篇、按日期播的照上面的来
 */
export function beforeCoverage(ep: Episode, slots: EpisodeSlots, linkSeasons: ReadonlySet<number>, fromSeason: number | null = null): boolean {
  if (ep.date) {
    const earliest = [...slots.dates.keys()].sort()[0];
    return earliest !== undefined && ep.date < earliest;
  }
  const minOf = (...maps: Array<Map<number, string> | undefined>): number | null => {
    const keys = maps.flatMap((m) => (m ? [...m.keys()] : []));
    return keys.length ? Math.min(...keys) : null;
  };
  const earlier = (min: number | null): boolean => min !== null && ep.to < min;
  if (ep.season === 0) return earlier(minOf(slots.seasons.get(0)));
  const real = realSeasons(slots);
  if (fromSeason !== null && (ep.season === fromSeason || (ep.season === null && real.every((s) => s === fromSeason)))) return false;
  if (real.length <= 1) {
    const only = real[0];
    // 新链接写着别的季：比订阅这一季早的算；更后面的不算。订阅都没写季时，新链接只有一季才当同一套编号
    if (ep.season !== null && only !== undefined && ep.season !== only) return ep.season < only;
    if (ep.season !== null && only === undefined && linkSeasons.size > 1) return false;
    return earlier(minOf(slots.abs, only !== undefined ? slots.seasons.get(only) : undefined));
  }
  if (ep.season === null) return earlier(slots.abs.size > 0 ? minOf(slots.abs) : minOf(slots.seasons.get(Math.min(...real))));
  if (slots.seasons.has(ep.season)) return earlier(minOf(slots.seasons.get(ep.season)));
  return ep.season < Math.min(...real);
}

/** 一个哪儿都对不上的新文件落到哪：同一季最后一集所在的目录；这一季没见过就用最后一季的，再没有用没写季的；什么都没见过是被盯目录本身 */
function latestEpisodeDir(season: number | null, slots: EpisodeSlots): string {
  const last = (m: Map<number, string> | undefined): string | null => (m && m.size ? m.get(Math.max(...m.keys()))! : null);
  const own = season !== null ? last(slots.seasons.get(season)) : null;
  if (own !== null) return own;
  const real = realSeasons(slots);
  return (real.length ? last(slots.seasons.get(Math.max(...real))) : null) ?? last(slots.abs) ?? "";
}

/** 猜出来的集数要接在见过的最大集数后面这么多集以内才算数 */
export const LOOSE_EPISODE_WINDOW = 30;

/* ------------------------------- 计划 ------------------------------- */

export interface RelinkInput {
  known: readonly ShareFollowEntry[];
  scope: string[];
  /** 订阅上记的分享者 id；空串 / `-` 是不知道 */
  sharerId: string;
  sources: FollowTitleSources;
  link: {
    ownerId?: string;
    /** 分享标题 */
    title: string;
    /** 搜到这条链接的帖子标题（按片名找时才有） */
    hintTitle?: string;
  };
  /** 新链接里从列的那个根起的所有条目，路径相对那个根 */
  entries: ListedEntry[];
  /** 列的根就是订阅盯的那个目录：拿它的 id 在新链接里列得出来 */
  rootIsWatched: boolean;
  /**
   * 订阅盯的那个目录自己的 id（盯分享根的没有）。快照是从它里面记起的，不含它自己；
   * 同一个文件夹再分享时根下往往就是它，认这个 id 就知道是同一个文件夹，它里面的东西落到订阅的根下
   */
  watchId?: string;
  /**
   * 不回头补：订阅开始之前的集（beforeCoverage，比见过的最早一集还早）不要，数进 skipped.older。按片名找到的链接用——
   * 没人看过预览，不能把以前的旧集整包搬进来；人给的链接不设，想补哪一集是人的事
   */
  noBackfill?: boolean;
  /** 订阅转过来的追更订的是哪一季：不回头补时，这一季里更早的集照要（见 beforeCoverage） */
  fromSeason?: number | null;
}

export interface RelinkPlan {
  relation: FollowLinkRelation;
  /** 给人看的一句：凭什么这么判断 */
  evidence: string;
  /** 要转存的。path 是落到订阅里的位置，id / token 是新链接里的；整个都是新的目录只有目录这一项 */
  added: ListedEntry[];
  /** added 里目录项下面的条目（落点路径）：转存成了一起记进快照 */
  covered: ListedEntry[];
  /** added 里每一项认出的季集（没认出的不在里面） */
  episodes: Map<string, Episode>;
  /** older：noBackfill 时在订阅开始之前、没要的集数（视频），没有就不带这一项 */
  skipped: { versions: number; unknown: string[]; otherTitles: number; older?: number };
}

const UNKNOWN_KEEP = 20;

/**
 * 给人看的摘要（最近动态、通知、等人点头的候选）里视频排前面，各自原来的先后不变。
 * 新一期的分享常常每集带着 nfo 和缩略图，按路径排的话前几个全是附属文件，看不出续上了哪几集（2026-11-27 真机）
 */
export function videosFirst<T>(items: readonly T[], pathOf: (item: T) => string): T[] {
  const videos: T[] = [];
  const rest: T[] = [];
  for (const item of items) (isVideoName(baseName(pathOf(item))) ? videos : rest).push(item);
  return [...videos, ...rest];
}
const joinPath = (dir: string, name: string): string => (dir ? `${dir}/${name}` : name);
const depthOf = (p: string): number => (p === "" ? 0 : p.split("/").length);

/** 新链接里的一个目录对应订阅里的哪个目录。certain：按 id 对上的（同一个文件夹），不是推出来的 */
interface Canon {
  dir: string;
  certain: boolean;
  /** child：它自己哪儿都没对上，是对上了的目录下面新出现的目录 */
  how: "id" | "files" | "child";
}

const RELATION_EVIDENCE: Record<FollowLinkRelation, string> = {
  "same-folder": "新链接里有这条订阅见过的目录或文件（id 相同）：是同一个文件夹的新快照",
  "same-files": "新链接里的视频和这条订阅见过的是同一批文件（sha1 相同）",
  "same-sharer": "和上一条链接是同一个分享者，片名对得上",
  "other-source": "片名对得上，但不是上一条链接的分享者，文件也没有重叠：是别的来源",
  unrelated: "片名对不上，不像是这部剧",
};

export function planRelink(input: RelinkInput): RelinkPlan {
  const idx = buildKnownIndex(input.known, input.sources);
  const entries = input.entries;
  const byPath = new Map(entries.map((e) => [e.path, e]));
  const childrenOf = new Map<string, ListedEntry[]>();
  for (const e of entries) {
    const dir = parentOf(e.path);
    const list = childrenOf.get(dir);
    if (list) list.push(e);
    else childrenOf.set(dir, [e]);
  }
  const files = entries.filter((e) => !e.isDir);
  const videos = files.filter((e) => isVideoName(baseName(e.path)));

  /** 一个条目的几样事实：第几集、算哪部作品（自己的名字，没写就看新链接里的上级目录）、片名和订阅对不对得上 */
  const facts = new Map<string, { ep: Episode | null; own: string[]; title: TitleVerdict }>();
  const factOf = (e: ListedEntry) => {
    let f = facts.get(e.path);
    if (!f) {
      const name = baseName(e.path);
      const own = pathTitles(e.path);
      f = { ep: strictEpisode(name) ?? looseEpisode(name), own, title: titleVerdict(own, idx.titles) };
      facts.set(e.path, f);
    }
    return f;
  };
  const linkSeasons = new Set<number>();
  for (const v of videos) {
    const s = strictEpisode(baseName(v.path))?.season;
    if (s != null && s > 0) linkSeasons.add(s);
  }
  // 分享标题、帖子标题里的片名：文件名自己没写片名时靠它
  const linkTitle = titleVerdict(
    [input.link.title, input.link.hintTitle ?? ""].filter(Boolean).flatMap((t) => [...nameTitles(t), ...plainTitles(t)]),
    idx.titles,
  );
  /** 文件名里的片名过不过得去：写了别的片名的不行；没写片名的看分享标题 */
  const titleFits = (t: TitleVerdict): boolean => t === "match" || t === "unknown" || (t === "none" && (linkTitle === "match" || linkTitle === "unknown"));
  const identityOf = (e: ListedEntry): ShareFollowEntry | undefined => idx.byId.get(e.id) ?? (!e.isDir && e.sha1 ? idx.bySha.get(e.sha1) : undefined);
  /** 这个条目对应的那部作品见过的集；dir 是它落到订阅里的目录（知道才给）。说不准是哪部的是 null */
  const slotsOf = (e: ListedEntry, dir?: string): EpisodeSlots | null => episodesFor(idx, factOf(e).own, factOf(e).title, dir);
  /** 这一集（e 的、或者 e 这个附属文件名里写的）见过没有：见过回它所在的目录 */
  const knownDirOf = (e: ListedEntry, ep: Episode, dir?: string): string | null => {
    const slots = slotsOf(e, dir);
    return slots ? knownEpisodeDir(ep, slots, linkSeasons) : null;
  };
  /** 不回头补时：这一集在订阅开始之前，不要。说不准是哪部的不算 */
  const isBefore = (e: ListedEntry, ep: Episode, dir?: string): boolean => {
    if (!input.noBackfill) return false;
    const slots = slotsOf(e, dir);
    return slots !== null && beforeCoverage(ep, slots, linkSeasons, input.fromSeason ?? null);
  };

  /* ---- 落点：新链接里的目录对应订阅里的哪个目录 ---- */
  const dirs = ["", ...entries.filter((e) => e.isDir).map((e) => e.path)].sort((a, b) => depthOf(a) - depthOf(b) || a.localeCompare(b));
  const canon = new Map<string, Canon>();
  // 一：自己的 id 对得上，或者里面放着的东西对得上（id、sha1、见过的集）
  for (const d of dirs) {
    if (d === "" && input.rootIsWatched) {
      canon.set(d, { dir: "", certain: true, how: "id" });
      continue;
    }
    // 被盯的那个目录自己：快照里没有它，按 id 认
    if (d !== "" && input.watchId && byPath.get(d)!.id === input.watchId) {
      canon.set(d, { dir: "", certain: true, how: "id" });
      continue;
    }
    const self = d === "" ? undefined : idx.byId.get(byPath.get(d)!.id);
    if (self?.isDir) {
      canon.set(d, { dir: self.path, certain: true, how: "id" });
      continue;
    }
    const votes = new Map<string, { n: number; byId: boolean }>();
    const vote = (dir: string, byId: boolean) => {
      const v = votes.get(dir) ?? { n: 0, byId: false };
      votes.set(dir, { n: v.n + 1, byId: v.byId || byId });
    };
    for (const ch of childrenOf.get(d) ?? []) {
      const sameId = idx.byId.get(ch.id);
      if (sameId) {
        vote(parentOf(sameId.path), true);
        continue;
      }
      if (ch.isDir) continue;
      const sameSha = ch.sha1 ? idx.bySha.get(ch.sha1) : undefined;
      if (sameSha) {
        vote(parentOf(sameSha.path), false);
        continue;
      }
      if (!isVideoName(baseName(ch.path))) continue;
      const f = factOf(ch);
      if (!f.ep || f.ep.loose || !titleFits(f.title)) continue;
      const dir = knownDirOf(ch, f.ep);
      if (dir !== null) vote(dir, false);
    }
    const best = [...votes].sort((a, b) => Number(b[1].byId) - Number(a[1].byId) || b[1].n - a[1].n)[0];
    if (best) canon.set(d, { dir: best[0], certain: best[1].byId, how: best[1].byId ? "id" : "files" });
  }
  // 二：自己没对上、但下面有对上了的目录（新链接多套了一层）：它就是那些目录在订阅里的上一级
  for (const d of [...dirs].reverse()) {
    if (canon.has(d)) continue;
    const ups = new Map<string, { n: number; certain: boolean }>();
    for (const ch of childrenOf.get(d) ?? []) {
      const c = ch.isDir ? canon.get(ch.path) : undefined;
      if (!c || c.how === "child" || c.dir === "") continue;
      const up = parentOf(c.dir);
      const v = ups.get(up) ?? { n: 0, certain: false };
      ups.set(up, { n: v.n + 1, certain: v.certain || c.certain });
    }
    const best = [...ups].sort((a, b) => b[1].n - a[1].n)[0];
    if (best) canon.set(d, { dir: best[0], certain: best[1].certain, how: best[1].certain ? "id" : "files" });
  }
  // 三：对上了的目录下面新出现的目录
  for (const d of dirs) {
    if (d === "" || canon.has(d)) continue;
    const up = canon.get(parentOf(d));
    if (up) canon.set(d, { dir: joinPath(up.dir, baseName(d)), certain: up.certain, how: "child" });
  }

  /* ---- 新旧 ---- */
  const added = new Map<string, ListedEntry>();
  const covered: ListedEntry[] = [];
  const episodes = new Map<string, Episode>();
  const skipped: RelinkPlan["skipped"] = { versions: 0, unknown: [], otherTitles: 0 };
  const noteOlder = () => {
    skipped.older = (skipped.older ?? 0) + 1;
  };
  const noteUnknown = (name: string) => {
    if (skipped.unknown.length < UNKNOWN_KEEP && !skipped.unknown.includes(name)) skipped.unknown.push(name);
  };
  const take = (e: ListedEntry, dir: string, ep?: Episode | null): boolean => {
    const path = joinPath(dir, baseName(e.path));
    // 落点上已经有同名的（见过，或者这次已经挑了一个）：不再来一份
    if (idx.byPath.has(path) || added.has(path)) return false;
    added.set(path, { ...e, path });
    if (ep) episodes.set(path, ep);
    return true;
  };
  /** 整个处理过的目录（整个转存，或者整个跳过）：里面的不再单独看 */
  const consumed: string[] = [];
  const inConsumed = (p: string): boolean => consumed.some((c) => p === c || p.startsWith(`${c}/`));

  for (const d of dirs) {
    if (inConsumed(d)) continue;
    const c = canon.get(d);
    // 新出现的目录：里面的集全没见过就整个转存（新一季），全见过就整个跳过（旧集换了个目录放），半新半旧的往下一个个看
    if (c && c.how === "child" && d !== "") {
      const under = entries.filter((e) => e.path.startsWith(`${d}/`));
      const vids = under.filter((e) => !e.isDir && isVideoName(baseName(e.path)));
      const seen = vids.filter((v) => identityOf(v) !== undefined || (factOf(v).ep !== null && knownDirOf(v, factOf(v).ep!) !== null));
      if (vids.length > 0 && seen.length === vids.length) {
        skipped.versions += vids.filter((v) => identityOf(v) === undefined).length;
        consumed.push(d);
        continue;
      }
      const allNew = seen.length === 0;
      // 推出来的位置上，要每个视频都明写着季集、片名也过得去才整个要；确定是同一个文件夹的，新目录照原来追更的规矩整个要
      const clean = vids.length > 0 && vids.every((v) => factOf(v).ep !== null && !factOf(v).ep!.loose && factOf(v).title !== "mismatch");
      // 不回头补时，里面装着订阅之前的集的新目录不整个搬：往下一个个看
      const holdsOlder = vids.some((v) => factOf(v).ep !== null && isBefore(v, factOf(v).ep!));
      if (allNew && !holdsOlder && (c.certain || clean) && !idx.byPath.has(c.dir)) {
        const self = byPath.get(d)!;
        added.set(c.dir, { ...self, path: c.dir });
        for (const e of under) covered.push({ ...e, path: joinPath(c.dir, e.path.slice(d.length + 1)) });
        consumed.push(d);
        continue;
      }
    }

    const here = (childrenOf.get(d) ?? []).filter((e) => !e.isDir);
    /** 这一层挑中的新集 → 落点：附属文件跟着走 */
    const newHere = new Map<string, string>();
    for (const v of here) {
      const name = baseName(v.path);
      if (!isVideoName(name) || identityOf(v)) continue;
      const f = factOf(v);
      if (!c?.certain && f.title === "mismatch") {
        skipped.otherTitles++;
        continue;
      }
      if (f.ep && knownDirOf(v, f.ep, c?.dir) !== null) {
        skipped.versions++;
        continue;
      }
      if (f.ep && isBefore(v, f.ep, c?.dir)) {
        noteOlder();
        continue;
      }
      if (c) {
        if (f.ep) {
          // 猜出来的集数只拿来对新旧，不拿去给人看（电影合集里 `疯狂动物城2` 的 2 不是第 2 集）
          if (take(v, c.dir, f.ep.loose ? null : f.ep)) newHere.set(episodeKey(f.ep), c.dir);
        } else if (c.certain) {
          // 同一个文件夹里没有季集的新文件（电影合集、花絮）：照原来追更的规矩，没见过这个名字就要
          take(v, c.dir);
        } else noteUnknown(name);
        continue;
      }
      // 哪个目录都没对上（只装新一集的分享）：要明写着季集，或者猜出来的集数正好接得上；片名要过得去
      const slots = titleFits(f.title) ? slotsOf(v) : null;
      const near = f.ep && slots && (!f.ep.loose || (f.ep.from > maxKnownEpisode(slots) && f.ep.from <= maxKnownEpisode(slots) + LOOSE_EPISODE_WINDOW));
      if (!f.ep || !slots || !near) {
        noteUnknown(name);
        continue;
      }
      const dir = latestEpisodeDir(f.ep.season, slots);
      if (take(v, dir, f.ep)) newHere.set(episodeKey(f.ep), dir);
    }
    for (const o of here) {
      const name = baseName(o.path);
      if (isVideoName(name) || identityOf(o)) continue;
      const ep = strictEpisode(name);
      if (ep) {
        const dir = newHere.get(episodeKey(ep));
        if (dir !== undefined) take(o, dir, ep);
        // 同一个文件夹里，新一集的附属文件（视频不在这一层、或者还没传上来）也要
        else if (c?.certain && knownDirOf(o, ep, c.dir) === null && !isBefore(o, ep, c.dir)) take(o, c.dir, ep);
        continue;
      }
      // 不跟哪一集的（tvshow.nfo、poster.jpg）：只在同一个文件夹里、没见过这个名字时要
      if (c?.certain && !idx.names.get(c.dir)?.has(name)) take(o, c.dir);
    }
  }

  /* ---- 范围：订阅只追某几个目录的，别的不要 ---- */
  const inScope = (path: string): boolean => scopeIsWhole(input.scope) || input.scope.some((s) => path === s || path.startsWith(`${s}/`));
  const picked = [...added.values()].filter((e) => inScope(e.path)).sort((a, b) => a.path.localeCompare(b.path));
  const pickedDirs = picked.filter((e) => e.isDir).map((e) => e.path);

  /* ---- 关系 ---- */
  const idHit = input.rootIsWatched || entries.some((e) => idx.byId.has(e.id) || (e.isDir && input.watchId !== undefined && e.id === input.watchId));
  const shaHits = videos.filter((v) => v.sha1 && idx.bySha.has(v.sha1)).length;
  const sameFiles = shaHits >= 3 || (videos.length > 0 && videos.length < 3 && shaHits * 2 > videos.length);
  const sharer = input.sharerId && input.sharerId !== "-" ? input.sharerId : "";
  // 片名对得上：分享标题 / 帖子标题、某个视频（它自己的名字，没写就看上级目录）、某个目录的名字，有一样对上就算；
  // 订阅自己拿不出片名的没法对，放行
  const titleOk =
    linkTitle === "match" ||
    idx.titles.size === 0 ||
    videos.some((v) => factOf(v).title === "match") ||
    entries.some((e) => e.isDir && titleVerdict(nameTitles(baseName(e.path)), idx.titles) === "match");
  const relation: FollowLinkRelation = idHit
    ? "same-folder"
    : sameFiles
      ? "same-files"
      : titleOk && sharer && input.link.ownerId === sharer
        ? "same-sharer"
        : titleOk
          ? "other-source"
          : "unrelated";

  if (relation === "unrelated") return { relation, evidence: RELATION_EVIDENCE[relation], added: [], covered: [], episodes: new Map(), skipped };
  return {
    relation,
    evidence: RELATION_EVIDENCE[relation],
    added: picked,
    covered: covered.filter((e) => pickedDirs.some((d) => e.path.startsWith(`${d}/`))),
    episodes,
    skipped,
  };
}

/* ------------------------------- 订阅补集 ------------------------------- */

/** 订阅认过的一个视频，和跟着它的附属文件（字幕、nfo、图） */
export interface SupplementItem {
  video: ListedEntry;
  attachments: readonly ListedEntry[];
}

export interface SupplementInput {
  known: readonly ShareFollowEntry[];
  sources: FollowTitleSources;
  /** 订阅订的那一季：文件名没写季的当成它 */
  season: number;
  /** 路径相对那条分享的根；id / token 是那条分享里的 */
  items: readonly SupplementItem[];
}

export interface SupplementPlan {
  /** 要转存的。path 是落到订阅里的位置，id / token 是那条分享里的；视频后面跟着它的附属文件 */
  added: ListedEntry[];
  /** added 里每个视频认出的季集 */
  episodes: Map<string, Episode>;
  /** 订阅见过的集（没再要）有几个 */
  seen: number;
  /** 认不出是哪一集的文件名：没法知道见没见过，不要 */
  unknown: string[];
}

/**
 * 订阅入库时从别的分享里补集（.claude/plans/subscribe.md「一季的几集分在几条分享里」）：一季的几集常常一集一条分享，
 * 订阅挑中一条入库以后，别的几条里追更没见过的集也要。
 * 这些文件订阅那边已经认过（是这部剧、订的那一季、版本挑好了），是不是同一个来源、片名对不对得上这里都不再看，只按季集对：
 * 见过这一集的不再存一份（换了版本的也是），没见过的落到这一季最后一集所在的目录。
 * 文件名里没有季集标记的（`繁花 01.mp4`）拿最后一个数字当集数：订阅已经认过片名，剩下的数字就是集数，和记快照时一个认法
 * （换链接那边不这么猜，是因为那边还说不准是不是这部剧）。一个数字都没有的、只剩一个年份的（`繁花.2023.2160p.mkv`）认不出，不要。
 * 一次给的几个文件里同一集有两份的只要头一份
 */
export function planSupplement(input: SupplementInput): SupplementPlan {
  const idx = buildKnownIndex(input.known, input.sources);
  const everything = mergeSlots([...idx.works.map((w) => w.slots), ...idx.untitled.values()]);
  const linkSeasons = new Set([input.season]);
  const added = new Map<string, ListedEntry>();
  const episodes = new Map<string, Episode>();
  const taken = new Set<string>();
  const unknown: string[] = [];
  let seen = 0;
  for (const item of input.items) {
    const name = baseName(item.video.path);
    const loose = looseEpisode(name);
    // 名字里只有一个数字时 looseEpisode 连年份也当集数：这里不认
    const found = strictEpisode(name) ?? (loose && !(loose.from >= 1900 && loose.from <= 2099) ? loose : null);
    if (!found) {
      if (unknown.length < UNKNOWN_KEEP && !unknown.includes(name)) unknown.push(name);
      continue;
    }
    const ep: Episode = found.date || found.season !== null ? found : { season: input.season, from: found.from, to: found.to };
    // 算哪部作品见过的集。追更里就这一部（订阅转过来的都是）：见过的集都是它的，不看片名——订阅认片用的是 TMDB 的各种写法，
    // 一条分享写中文名、另一条写英文名是常事，按片名分的话同一集会被当成没见过、多存一份。
    // 盯的目录里不止一部的（续到人建的追更）才按文件名里的片名分；写着追更里没有的片名的，就是都没见过
    const own = pathTitles(name);
    const slots = idx.works.length <= 1 ? everything : episodesFor(idx, own, titleVerdict(own, idx.titles));
    const keys = ep.date ? [`d:${ep.date}`] : Array.from({ length: ep.to - ep.from + 1 }, (_, i) => `${ep.season}:${ep.from + i}`);
    if ((slots && knownEpisodeDir(ep, slots, linkSeasons) !== null) || keys.every((k) => taken.has(k))) {
      seen++;
      continue;
    }
    const dir = latestEpisodeDir(ep.season, slots ?? everything);
    const path = joinPath(dir, name);
    // 落点上已经有同名的：不再来一份
    if (idx.byPath.has(path) || added.has(path)) {
      seen++;
      continue;
    }
    for (const k of keys) taken.add(k);
    added.set(path, { ...item.video, path });
    episodes.set(path, ep);
    for (const a of item.attachments) {
      const to = joinPath(dir, baseName(a.path));
      if (!idx.byPath.has(to) && !added.has(to)) added.set(to, { ...a, path: to });
    }
  }
  return { added: [...added.values()], episodes, seen, unknown };
}

/**
 * 只凭新链接的根目录（一次请求就有的东西）看一眼关系：打开一个分享时顺手判断它是不是哪条订阅的新一期，
 * 按片名找时决定值不值得把它整棵列出来。只看得到根这一层，所以结论只会偏弱不会偏强：
 * 往下列可能发现 id / sha1 对得上（新链接在外面多套了一层目录）。
 * 根下就是被盯的那个目录的（同一个文件夹再分享最常见的样子）凭 watchId 认得出
 */
export function quickRelation(input: QuickInput): FollowLinkRelation {
  return quickPlan(input).relation;
}

export type QuickInput = Pick<RelinkInput, "known" | "sharerId" | "sources" | "link" | "watchId"> & { rootEntries: ListedEntry[] };

/**
 * 同上，把根这一层当成全部做一遍计划。根下只有文件时（只装新一集的分享）这就是全部了：added 是空的就确定没有新集；
 * 根下有目录的，里面有什么要往下列才知道
 */
export function quickPlan(input: QuickInput): RelinkPlan {
  return planRelink({ ...input, scope: [""], entries: input.rootEntries, rootIsWatched: false });
}
