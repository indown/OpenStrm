/**
 * 打开一个分享以后：里面有没有订的这一部、挑哪一组文件、证据够不够强（纯函数，不碰网络和库；规则改动先过 evaluate.test.ts）。
 *
 * 订阅第一次入库时手里什么参照都没有（追更还能比快照、比分享者），只能凭名字认。所以规矩比追更严：
 *   - 片名要和订阅的某种写法整个一样。追更那边「短的是长的开头」的宽规矩在这里不用：《沙丘》会吃进《沙丘2》；
 *   - 写了年份就要对得上（差 1 年以内），同名老片、翻拍靠它挡；
 *   - 文件名里写着别的片名、别的 tmdbid 的不要；目录名只拿来做「对得上」的证据：目录名常是「4K」「更新至02集」这种，
 *     对不上不说明什么；
 *   - 预告、花絮、太小的、枪版、超过大小上限的、带不要的词的都不要。
 *
 * 合格的视频按所在目录分组（常见「4K」「1080P」两个子目录各一份），按偏好挑一组；附属文件（同名字幕、nfo、图）跟着视频走，
 * 广告文件、目录级的海报不带。
 *
 * 证据强（auto 订阅直接入库）：挑中的视频都有对得上的 tmdbid，或者片名在文件名 / 目录名里对上、年份也对上；
 * 剧集另外要季对上（没写季的只在订第 1 季时算对上）。其余是弱证据，要先问人。
 * 路径都相对分享根目录。
 */
import type { SubscriptionVerdict } from "@openstrm/shared";
import { isVideoName } from "../library/search-text.js";
import { isArtDirName, isExtrasDirName, normalizeTitle, parseMediaName, seasonDirNumber, titleCandidates, trailingNumber, type ParsedName } from "../organize/parse-name.js";
import { episodeLabel, strictEpisode, type Episode } from "../follow/relink.js";
import { baseName, parentOf, type ListedEntry } from "../follow/diff.js";
import { titleSeasons, titleTags } from "../pansou/tags.js";
import { hasExcludedWord, onlySeasonOf, yearsInText, yearsMismatch } from "./pick.js";

const MB = 1024 ** 2;

export const EVALUATE = {
  /** 正片的下限：比这小的多半是预告、花絮、广告 */
  MIN_MOVIE_BYTES: 700 * MB,
  MIN_EPISODE_BYTES: 100 * MB,
} as const;

export interface WorkSpec {
  mediaType: "movie" | "tv";
  tmdbId: number;
  /** 剧集订的那一季；电影是 0 */
  season: number;
  /** 认片用的写法（归一过，见 specTitles） */
  titles: ReadonlySet<string>;
  /** 片名原来的写法（中文名、原名）。归一过的写法没有空格和大小写（duneparttwo），说理由时换回这里的 */
  names?: readonly string[];
  /** 认片用的年份 */
  years: readonly string[];
}

export interface EvalPrefs {
  prefer: "2160p" | "1080p";
  hdr: "prefer" | "avoid" | "any";
  maxMovieBytes?: number;
  maxEpisodeBytes?: number;
  excludeWords: readonly string[];
}

export interface EvalInput {
  spec: WorkSpec;
  prefs: EvalPrefs;
  /** 分享里的全部条目（目录也在里面，带 id），路径相对分享根目录 */
  entries: readonly ListedEntry[];
  /** 分享自己的标题 */
  shareTitle: string;
  /** 帖子标题（搜到的才有）：第三方写的，只拿来补证据 */
  postTitle: string;
}

export interface EvalGroup {
  /** 这组视频所在的目录（相对分享根，"" 是根） */
  dir: string;
  /** 这个目录在分享里的 id（根是 "0"） */
  dirId: string;
  /** 要转存的：视频在前，附属文件在后 */
  files: ListedEntry[];
  videos: number;
  /** 视频的总大小（字节） */
  bytes: number;
  resolution?: string;
  hdr?: string;
  source?: string;
  /** 剧集认出的集（S01E01 …），按先后 */
  episodes: string[];
  strong: boolean;
  /** 凭什么认成这一部、为什么证据弱，给人看的一句 */
  evidence: string;
  score: number;
}

export type EvalOutcome = { ok: true; group: EvalGroup } | { ok: false; verdict: SubscriptionVerdict; note: string };

/* ------------------------------- 名字 ------------------------------- */

const ATTACHMENT_EXT = new Set(["nfo", "jpg", "jpeg", "png", "webp", "srt", "ass", "ssa", "vtt", "sup", "sub", "idx"]);
const SUBTITLE_EXT = new Set(["srt", "ass", "ssa", "vtt", "sup", "sub", "idx"]);

const extOf = (name: string): string => {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i + 1).toLowerCase() : "";
};

/** 去掉视频和附属文件的扩展名（目录名里的点不动），和整理那边一个口径 */
function stemOf(name: string): string {
  const i = name.lastIndexOf(".");
  if (i <= 0) return name;
  return isVideoName(name) || ATTACHMENT_EXT.has(extOf(name)) ? name.slice(0, i) : name;
}

const CJK = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}";
const RE_CJK_RUN = new RegExp(`[${CJK}][${CJK}0-9０-９]*`, "gu");
const RE_LATIN_RUN = /[A-Za-z][A-Za-z0-9'&]*(?:[\s.:_-]+[A-Za-z0-9'&]+)*/g;

/**
 * 一个片名的几种写法：整个、中文和英文连写的各自一段（「沙丘2-Dune Part Two」解析出来是一整段，
 * 拆开才对得上「沙丘2」「Dune: Part Two」）
 */
function scriptVariants(title: string): string[] {
  const out = [title];
  const cjk = title.match(RE_CJK_RUN) ?? [];
  const latin = title.match(RE_LATIN_RUN) ?? [];
  if (cjk.length > 0 && latin.length > 0) out.push(...cjk, ...latin);
  return out;
}

/** 当片名不算的词：「正片.mkv」「电影.mp4」不说明是哪一部 */
const NOISE_TITLES = new Set(["正片", "电影", "影片", "视频", "高清", "超清", "蓝光", "国语", "中字", "video", "movie", "main", "feature"]);

const usable = (list: string[]): string[] => [...new Set(list.map(normalizeTitle).filter((t) => t.length >= 2 && !NOISE_TITLES.has(t)))];

function titlesOfStem(stem: string, mediaType: "movie" | "tv"): string[] {
  if (!/\p{L}/u.test(stem)) return [];
  const p = parseMediaName(stem);
  const list = [p.title, ...p.titles].filter(Boolean).flatMap(scriptVariants);
  // 片名自己带的数字会被解析成年份（Blade.Runner.2049 → Blade Runner + 2049）：拼回去的写法也算
  if (p.title && p.year) list.push(`${p.title}${p.year}`);
  if (mediaType === "tv") list.push(...(trailingNumber(p)?.titles ?? []));
  return list;
}

/**
 * 一个文件名 / 目录名里写的片名（归一过的几种写法）。剧集的片名末尾粘着数字（凡人 138）多半是集数，去掉数字的写法也算；
 * 电影的是续集编号（流浪地球2），不去。名字里带「预告」这类词的（「沙丘2 预告」解析出来片名连着它），去掉再认一遍：
 * 认出是这一部，才好报「是预告」而不是「是别的片」
 */
export function namedTitles(name: string, mediaType: "movie" | "tv"): string[] {
  const stem = stemOf(name);
  const list = titlesOfStem(stem, mediaType);
  const cleaned = stem.replace(RE_EXTRA_CN_ALL, " ").replace(/\s+/g, " ").trim();
  if (cleaned && cleaned !== stem) list.push(...titlesOfStem(cleaned, mediaType));
  return usable(list);
}

/**
 * 订阅这边认片用的写法：中文名、原名、英文名、别名，各自再加冒号前的主片名（「碟中谍8：最终清算」的文件常常只写「碟中谍8」）
 * 和解析器给的候选。建订阅时算一次存起来
 */
export function specTitles(titles: readonly string[]): string[] {
  const list: string[] = [];
  for (const t of titles) {
    const s = t.trim();
    if (!s) continue;
    list.push(s, ...titleCandidates(s));
    const head = /^(.+?)\s*[：:]\s*\S/.exec(s)?.[1];
    if (head) list.push(head);
  }
  return usable(list);
}

/** tmdbid 标签：`[tmdbid=1]`、`(tmdbid=1)`、`{tmdb-1}`、`tmdbid-1` 都认（整理那边只认方括号 / 花括号，发布组常用圆括号） */
export function idTagIn(name: string): number | null {
  const m = /(?:^|[^a-z0-9])tmdb(?:id)?\s*[=:-]\s*(\d{1,9})(?!\d)/i.exec(name);
  return m ? Number(m[1]) : null;
}

/** 预告、花絮这类：解析器认得出的英文标记之外，中文资源常见的几个词 */
const EXTRA_WORDS = "预告片?|先导片?|片花|花絮|特辑|彩蛋|幕后|trailer|teaser|featurette";
const RE_EXTRA_CN = new RegExp(EXTRA_WORDS, "i");
const RE_EXTRA_CN_ALL = new RegExp(EXTRA_WORDS, "gi");

/** 枪版：发布组写法的整个词，加上中文的说法。光秃秃的 TS / TC 不认（TC 也是繁体字幕的写法），带「版」字的才算 */
const RE_CAM = /(?<![a-z0-9])(?:hd-?cam|hq-?cam|cam-?rip|cam|hd-?ts|telesync|ts-?rip|hd-?tc|telecine|tc-?rip|dvd-?scr|scr|screener)(?![a-z0-9])|枪版|抢先版|(?<![a-z])(?:tc|ts|hc)版/i;

/**
 * 一个附属文件（字幕、nfo、图）是哪个视频的：同一个目录里的视频中，名字（去扩展名、不分大小写）和它一样、
 * 或者是它的开头且后面紧跟分隔符（`.chs`、`-thumb`、`_sc`、空格、括号）的，取最长的那个。
 * 不能只看开头：`1.mp4` 会认领 `10.chs.ass`，`Movie.mkv` 会认领另一个版本 `Movie.Extended.chs.ass`
 */
export function ownerOf(attachment: string, videos: readonly string[]): string | null {
  const stem = stemOf(attachment).toLowerCase();
  let best: string | null = null;
  let bestLen = -1;
  for (const v of videos) {
    const vs = stemOf(v).toLowerCase();
    const fits = stem === vs || (stem.startsWith(vs) && /^[.\-_\s[(（【]/.test(stem.slice(vs.length)));
    if (fits && vs.length > bestLen) {
      best = v;
      bestLen = vs.length;
    }
  }
  return best;
}

/** 附属文件的扩展名（字幕、nfo、图） */
export const isAttachmentName = (name: string): boolean => !isVideoName(name) && ATTACHMENT_EXT.has(extOf(name));

/** 片名本身就带这个词（《幕后玩家》《Cam Girl》）：别拿它当花絮、枪版的标记 */
function wordInTitles(word: string, titles: ReadonlySet<string>): boolean {
  const w = normalizeTitle(word);
  return w.length > 0 && [...titles].some((t) => t.includes(w));
}

/* ------------------------------- 一个视频 ------------------------------- */

type Identity = "id" | "title" | "hint";

interface Video {
  entry: ListedEntry;
  name: string;
  stem: string;
  parsed: ParsedName;
  /** 上级目录名，近的在前 */
  dirs: string[];
  identity: Identity;
  /** 对上的那种写法（归一过；给人看之前过一遍 nameOf） */
  matched: string;
  /** 文件名 / 目录名里写的年份 */
  year: string | null;
  /** 文件名 / 季目录里写的季 */
  season: number | null;
  episode: Episode | null;
  /** 2160 / 1080 / 720 / 0 */
  res: number;
  resolution?: string;
  hdr?: string;
  source?: string;
  score: number;
}

type Reject = Exclude<SubscriptionVerdict, "gone" | "locked" | "too-large" | "rejected" | "nothing-new" | "empty">;

/** 都不合格时报哪一个：越是「这一部、只是版本不对」的越先报，最后才是「写的是别的片」 */
const REJECT_ORDER: Reject[] = ["cam", "too-big", "other-season", "excluded", "extras", "other-year", "unrelated"];

function dirsOf(path: string): string[] {
  const out: string[] = [];
  for (let p = parentOf(path); p; p = parentOf(p)) out.push(baseName(p));
  return out;
}

function resolutionRank(resolution: string | undefined): number {
  const r = (resolution ?? "").toLowerCase();
  if (/2160|4k|uhd/.test(r)) return 2160;
  if (/1080/.test(r)) return 1080;
  if (/720/.test(r)) return 720;
  return 0;
}

const RES_LABEL: Record<number, string> = { 2160: "2160p", 1080: "1080p", 720: "720p" };

/** 帖子 / 分享标题里认出的标签换成文件名那一套：分辨率、HDR、片源 */
function tagsFromTitles(text: string): { resolution?: string; hdr?: string; source?: string } {
  const tags = titleTags(text);
  const resolution = tags.includes("4K") ? "2160p" : tags.includes("1080p") ? "1080p" : tags.includes("720p") ? "720p" : undefined;
  const hdr = tags.includes("杜比视界") ? "DV" : tags.includes("HDR") ? "HDR" : undefined;
  const source = tags.includes("原盘") || tags.includes("REMUX") ? "Remux" : tags.includes("蓝光") ? "BluRay" : tags.includes("WEB") ? "WEB" : undefined;
  return { ...(resolution ? { resolution } : {}), ...(hdr ? { hdr } : {}), ...(source ? { source } : {}) };
}

function sourceRank(source: string | undefined): number {
  const s = (source ?? "").toLowerCase();
  if (/remux|bluray|blu-ray/.test(s)) return 1;
  if (/web-?dl|^web$/.test(s)) return 0.8;
  if (/webrip/.test(s)) return 0.6;
  if (/hdtv|hdrip/.test(s)) return 0.3;
  return 0.4;
}

const isHdr = (hdr: string | undefined): boolean => !!hdr && !/^sdr$/i.test(hdr);

/** 版本打分：分辨率最要紧（偏好那一档 3、另一档 2、720p 1、不知道 0.5），HDR 按偏好加减，片源再细分 */
function versionScore(res: number, hdr: string | undefined, source: string | undefined, prefs: EvalPrefs): number {
  const order: Record<number, number> = prefs.prefer === "1080p" ? { 1080: 3, 2160: 2, 720: 1 } : { 2160: 3, 1080: 2, 720: 1 };
  let s = (order[res] ?? 0.5) * 10;
  if (isHdr(hdr)) s += prefs.hdr === "prefer" ? 3 : prefs.hdr === "avoid" ? -3 : 0;
  return s + sourceRank(source) * 2;
}

/* ------------------------------- 主流程 ------------------------------- */

export function evaluateShare(input: EvalInput): EvalOutcome {
  const { spec, prefs } = input;
  const tv = spec.mediaType === "tv";
  const files = input.entries.filter((e) => !e.isDir);
  const videos = files.filter((e) => isVideoName(baseName(e.path)));
  if (videos.length === 0) return { ok: false, verdict: "empty", note: "里面没有视频" };

  const hintText = `${input.shareTitle} ${input.postTitle}`;
  const hintNorm = normalizeTitle(hintText);
  const hintTitle = [...spec.titles].find((t) => {
    const ascii = [...t].every((ch) => ch.charCodeAt(0) < 128);
    return t.length >= (ascii ? 4 : 2) && hintNorm.includes(t);
  });
  // 两段分开认：片名整个是数字的（1917），每一段里头一个都是片名
  const hintYears = [...new Set([input.shareTitle, input.postTitle].flatMap((t) => yearsInText(t, spec)))];
  /** 文件名、目录名解析出来的年份；其实是片名里的数字就不算（正好是这部的年份的照算，同 yearsInText） */
  const yearOf = (p: ParsedName): string | null =>
    !p.year || (!spec.years.includes(p.year) && spec.titles.has(normalizeTitle(`${p.title}${p.year}`))) ? null : p.year;
  // 分享名写了季看分享名，没写看帖子标题；只说了一季才拿来补文件里没写的季，「第一季+第三季」说不准是哪一季
  const hintSeason = onlySeasonOf(titleSeasons(input.shareTitle).length > 0 ? input.shareTitle : input.postTitle);
  const hintTags = tagsFromTitles(hintText);
  const maxBytes = tv ? prefs.maxEpisodeBytes : prefs.maxMovieBytes;
  // 订剧集的第 2 季以后：比开播晚的年份都算对得上（见 yearsMismatch）
  const floorOnly = tv && spec.season > 1;
  const minBytes = tv ? EVALUATE.MIN_EPISODE_BYTES : EVALUATE.MIN_MOVIE_BYTES;

  const rejected = new Map<Reject, string>();
  const reject = (why: Reject, note: string) => {
    if (!rejected.has(why)) rejected.set(why, note);
  };
  const passed: Video[] = [];

  for (const entry of videos) {
    const name = baseName(entry.path);
    const stem = stemOf(name);
    const parsed = parseMediaName(stem);
    const dirs = dirsOf(entry.path);

    // 是不是这一部：tmdbid 标签最硬；其次文件名写的片名（写了别的就不是）；再其次上级目录名（只当正面证据）；最后分享 / 帖子标题
    let identity: Identity;
    let matched: string;
    const tag = [name, ...dirs].map(idTagIn).find((v) => v !== null) ?? null;
    if (tag !== null) {
      if (tag !== spec.tmdbId) {
        reject("unrelated", `「${name}」写着 tmdbid=${tag}`);
        continue;
      }
      identity = "id";
      matched = `tmdbid=${tag}`;
    } else {
      const own = namedTitles(name, spec.mediaType);
      const ownHit = own.find((t) => spec.titles.has(t));
      if (own.length > 0 && !ownHit) {
        reject("unrelated", `「${name}」写的是别的片名`);
        continue;
      }
      const dirHit = ownHit
        ? undefined
        : dirs
            .filter((d) => !(seasonDirNumber(d) !== null || isExtrasDirName(d) || isArtDirName(d)))
            .flatMap((d) => namedTitles(d, spec.mediaType))
            .find((t) => spec.titles.has(t));
      if (ownHit || dirHit) {
        identity = "title";
        matched = (ownHit ?? dirHit)!;
      } else if (hintTitle) {
        identity = "hint";
        matched = hintTitle;
      } else {
        reject("unrelated", "文件名、目录名、分享标题里都没写这部的片名");
        continue;
      }
    }

    // 年份：文件名 → 上级目录；写了又差 1 年以上的不是这一部（tmdbid 对上的不看）
    const year = yearOf(parsed) ?? dirs.map((d) => yearOf(parseMediaName(d))).find(Boolean) ?? null;
    if (identity !== "id") {
      if (year && yearsMismatch([year], spec.years, floorOnly)) {
        reject("other-year", `「${name}」是 ${year} 年的`);
        continue;
      }
      if (!year && yearsMismatch(hintYears, spec.years, floorOnly)) {
        reject("other-year", `分享标题里的年份（${hintYears.join("、")}）对不上`);
        continue;
      }
    }

    const excluded = hasExcludedWord(entry.path, prefs.excludeWords);
    if (excluded) {
      reject("excluded", `「${name}」带不要的词「${excluded}」`);
      continue;
    }
    const extraWord = RE_EXTRA_CN.exec(stem)?.[0];
    if (parsed.isExtra || parsed.isSample || dirs.some(isExtrasDirName) || (extraWord && !wordInTitles(extraWord, spec.titles))) {
      reject("extras", `「${name}」像是预告 / 花絮`);
      continue;
    }
    if (entry.size != null && entry.size < minBytes) {
      reject("extras", `「${name}」太小（${Math.round(entry.size / MB)} MB），不像正片`);
      continue;
    }
    const camWord = RE_CAM.exec(stem)?.[0] ?? (parsed.tags.source && /cam|hdts|screener|dvdscr/i.test(parsed.tags.source) ? parsed.tags.source : undefined);
    if (camWord && !wordInTitles(camWord, spec.titles)) {
      reject("cam", `「${name}」是枪版（${camWord}）`);
      continue;
    }
    if (maxBytes && entry.size != null && entry.size > maxBytes) {
      reject("too-big", `「${name}」超过大小上限（${(entry.size / 1024 ** 3).toFixed(1)} GB）`);
      continue;
    }

    // 剧集的季：文件名 → 季目录 / 带季的目录名；都没写的再看分享 / 帖子标题
    let season: number | null = null;
    let episode: Episode | null = null;
    if (tv) {
      episode = strictEpisode(name);
      season = episode?.season ?? null;
      for (const d of dirs) {
        if (season !== null) break;
        season = seasonDirNumber(d) ?? parseMediaName(d).season ?? null;
      }
      const effective = season ?? hintSeason;
      if (effective !== null && effective !== spec.season) {
        reject("other-season", `「${name}」是第 ${effective} 季`);
        continue;
      }
    }

    // 版本：文件名 → 上级目录名 → 分享 / 帖子标题
    const dirTags = dirs.map((d) => parseMediaName(d).tags);
    const resolution = parsed.tags.resolution ?? dirTags.find((t) => t.resolution)?.resolution ?? hintTags.resolution;
    const hdr = parsed.tags.hdr ?? dirTags.find((t) => t.hdr)?.hdr ?? hintTags.hdr;
    const source = parsed.tags.source ?? dirTags.find((t) => t.source)?.source ?? hintTags.source;
    const res = resolutionRank(resolution);
    passed.push({
      entry,
      name,
      stem,
      parsed,
      dirs,
      identity,
      matched,
      year,
      season,
      episode,
      res,
      ...(resolution ? { resolution } : {}),
      ...(hdr ? { hdr } : {}),
      ...(source ? { source } : {}),
      score: versionScore(res, hdr, source, prefs),
    });
  }

  if (passed.length === 0) {
    const why = REJECT_ORDER.find((r) => rejected.has(r)) ?? "unrelated";
    return { ok: false, verdict: why, note: rejected.get(why) ?? "" };
  }

  const dirIds = new Map(input.entries.filter((e) => e.isDir).map((e) => [e.path, e.id]));
  const groups = new Map<string, Video[]>();
  for (const v of passed) {
    const dir = parentOf(v.entry.path);
    groups.set(dir, [...(groups.get(dir) ?? []), v]);
  }

  let best: EvalGroup | null = null;
  for (const [dir, list] of groups) {
    const chosen = tv ? oneVersionPerEpisode(list) : oneMovie(list);
    const group = buildGroup(dir, dir ? (dirIds.get(dir) ?? "") : "0", chosen, files, input, hintYears, hintSeason);
    if (!group.dirId) continue;
    if (!best || group.score > best.score || (group.score === best.score && group.bytes > best.bytes)) best = group;
  }
  if (!best) return { ok: false, verdict: "unrelated", note: "认不出视频所在的目录" };
  return { ok: true, group: best };
}

/** 剧集：同一集有几个版本的只留分最高的；认不出集数的都留着 */
function oneVersionPerEpisode(list: Video[]): Video[] {
  const byKey = new Map<string, Video>();
  const loose: Video[] = [];
  for (const v of list) {
    if (!v.episode) {
      loose.push(v);
      continue;
    }
    const key = v.episode.date ? `d:${v.episode.date}` : `${v.episode.from}`;
    const cur = byKey.get(key);
    if (!cur || v.score > cur.score || (v.score === cur.score && (v.entry.size ?? 0) > (cur.entry.size ?? 0))) byKey.set(key, v);
  }
  return [...byKey.values(), ...loose];
}

/** 电影：一个目录里几个版本只挑一个；分段的（CD1 / CD2、上下部）同一套一起要 */
function oneMovie(list: Video[]): Video[] {
  const sorted = [...list].sort((a, b) => b.score - a.score || (b.entry.size ?? 0) - (a.entry.size ?? 0));
  const top = sorted[0];
  if (top.parsed.part === undefined) return [top];
  return sorted.filter((v) => v.parsed.part !== undefined && v.res === top.res);
}

function buildGroup(
  dir: string,
  dirId: string,
  chosen: Video[],
  files: readonly ListedEntry[],
  input: EvalInput,
  hintYears: string[],
  hintSeason: number | null,
): EvalGroup {
  const { spec, prefs } = input;
  const tv = spec.mediaType === "tv";
  const videos = [...chosen].sort((a, b) => a.entry.path.localeCompare(b.entry.path, "zh-CN", { numeric: true }));
  // 附属文件：同一个目录里归到挑中的视频名下的字幕 / nfo / 图（归属看目录里全部视频，没挑中的版本的字幕不带）
  const chosenNames = new Set(videos.map((v) => v.name));
  const allVideos = files.filter((e) => parentOf(e.path) === dir && isVideoName(baseName(e.path))).map((e) => baseName(e.path));
  const attachments = files.filter((e) => {
    if (parentOf(e.path) !== dir) return false;
    const name = baseName(e.path);
    if (!isAttachmentName(name)) return false;
    const owner = ownerOf(name, allVideos);
    return owner !== null && chosenNames.has(owner);
  });
  attachments.sort((a, b) => Number(!SUBTITLE_EXT.has(extOf(a.path))) - Number(!SUBTITLE_EXT.has(extOf(b.path))) || a.path.localeCompare(b.path));

  const floorOnly = tv && spec.season > 1;
  const yearOk = (v: Video) =>
    v.year ? !yearsMismatch([v.year], spec.years, floorOnly) : hintYears.length > 0 && !yearsMismatch(hintYears, spec.years, floorOnly);
  const seasonOk = (v: Video) => !tv || v.season === spec.season || (v.season === null && spec.season === 1);
  const strong = videos.every((v) => (v.identity === "id" || (v.identity === "title" && yearOk(v))) && seasonOk(v));
  const evidence = evidenceOf(videos, spec, strong, yearOk, hintSeason);

  const counts = new Map<number, number>();
  for (const v of videos) counts.set(v.res, (counts.get(v.res) ?? 0) + 1);
  const res = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0][0];
  const lead = videos.find((v) => v.res === res) ?? videos[0];
  const episodes = tv
    ? [...new Set(videos.filter((v) => v.episode).sort((a, b) => a.episode!.from - b.episode!.from).map((v) => episodeLabel({ ...v.episode!, season: v.episode!.season ?? v.season ?? spec.season })))]
    : [];
  const bytes = videos.reduce((n, v) => n + (v.entry.size ?? 0), 0);
  const score = versionScore(res, lead.hdr, lead.source, prefs) + (tv ? Math.min(videos.length, 100) * 0.05 : 0);
  return {
    dir,
    dirId,
    files: [...videos.map((v) => v.entry), ...attachments],
    videos: videos.length,
    bytes,
    ...(RES_LABEL[res] ? { resolution: RES_LABEL[res] } : lead.resolution ? { resolution: lead.resolution } : {}),
    ...(lead.hdr ? { hdr: lead.hdr } : {}),
    ...(lead.source ? { source: lead.source } : {}),
    episodes,
    strong,
    evidence,
    score,
  };
}

function evidenceOf(videos: Video[], spec: WorkSpec, strong: boolean, yearOk: (v: Video) => boolean, hintSeason: number | null): string {
  const tv = spec.mediaType === "tv";
  // 对上的是别名：TMDB 的写法没存，用文件名里那一段原样的（Dune Part One）
  const nameOf = (v: Video) => [...(spec.names ?? []), v.parsed.title].find((n) => n && normalizeTitle(n) === v.matched) ?? v.matched;
  const head = videos[0];
  const seasonText = (v: Video) => (v.season !== null ? `，第 ${v.season} 季` : hintSeason !== null ? `，标题写着第 ${hintSeason} 季` : "，没写是第几季");
  if (videos.every((v) => v.identity === "id")) return `文件名里写着 tmdbid=${spec.tmdbId}${tv ? seasonText(head) : ""}`;
  if (strong) {
    const v = videos.find((x) => x.identity === "title") ?? head;
    const year = v.year ? `年份 ${v.year} ` : "标题里的年份";
    return `片名「${nameOf(v)}」和${year}都对得上${tv ? seasonText(v) : ""}`;
  }
  const weak = videos.find((v) => v.identity === "hint");
  if (weak) return `文件名里没写片名，只有分享 / 帖子标题对得上「${nameOf(weak)}」`;
  const noYear = videos.find((v) => v.identity === "title" && !yearOk(v));
  if (noYear) return `片名「${nameOf(noYear)}」对得上，但没有年份可对`;
  return `片名对得上${tv ? `，但文件里没写是第几季（订的是第 ${spec.season} 季）` : ""}`;
}
