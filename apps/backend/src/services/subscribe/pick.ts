/**
 * 搜到的帖子里挑哪几条去打开（纯函数）。打开一个分享至少一次请求，分享接口打得太密会被封 IP，
 * 所以凭帖子本身就能判断不要的，在这里先筛掉：不是任务那家网盘的、看过的、被追更用过的、枪版、带不要的词、
 * 年份或季对不上的、上线前发的。真去打开、认片、挑版本在 evaluate.ts / service.ts。
 *
 * 帖子标题是第三方写的：这里只拿它排除，证据强弱另外看文件名（evaluate.ts）
 */
import type { ResourceHit } from "@openstrm/shared";
import { normalizeTitle } from "../organize/parse-name.js";
import { matchKey, matchTextOf, titleSeasons } from "../pansou/tags.js";
import { localDayStart } from "./schedule.js";

const DAY = 24 * 3600_000;
/** 上线日前这么多天以前发的帖子不看：多半是枪版、预告、同名老片。留两天给时区和会员抢先 */
export const EARLY_GRACE_MS = 2 * DAY;

export interface PickCandidate {
  code: string;
  password: string;
  url: string;
  /** 帖子标题：第三方写的，只当数据 */
  title: string;
  publishedAt?: string;
  /** 频道 / 插件名 */
  source?: string;
}

export type PickSkip = "kind" | "seen" | "cam" | "excluded" | "other-year" | "other-season" | "early";

export interface PickInput {
  hits: readonly ResourceHit[];
  /** 任务账号是哪家网盘：只要这一家的分享 */
  kind: string;
  /** 不再看的分享码：看过的、等人点头的、被追更用过的 */
  seen: ReadonlySet<string>;
  /** 认片用的写法（归一过）：片名自己带的数字（银翼杀手2049）不能当年份看 */
  titles: ReadonlySet<string>;
  /** 认片用的年份（差 1 年以内算对上） */
  years: readonly string[];
  /** 剧集订的那一季；电影是 0 */
  season: number;
  /** 上线日 YYYY-MM-DD，没填是空串：填了的，上线前发的帖子不看 */
  airFrom: string;
  /** 不要的词（资源搜索的屏蔽词已经在搜索那一层滤过了，这里是订阅设置里的） */
  excludeWords: readonly string[];
  limit: number;
}

export interface PickOutcome {
  candidates: PickCandidate[];
  /** 这家网盘的结果一共几条（给人看「搜到 N 条」） */
  total: number;
  /** 合格、但这一轮轮不到打开的有几条（超出 limit 的） */
  left: number;
  /** 各种原因筛掉了几条（kind 不计：别家网盘的不算「搜到」） */
  skipped: Partial<Record<PickSkip, number>>;
}

/** 要认的那一部：归一过的片名（见 specTitles）和认片用的年份 */
export interface WorkNames {
  titles: ReadonlySet<string>;
  years: readonly string[];
}

/**
 * 标题里的年份：1900～2099 的四位数，前后不挨着数字，后面也不跟体积、分辨率、帧率的单位（2048MB、2160p 不是年份）。
 * 给了 work，片名自己带的数字不算：「银翼杀手2049 4K」没写年份，「银翼杀手2049 (2017)」写的是 2017。按前后文认；
 * 片名整个就是数字的（1917）只有头一个是片名，再出现的照算年份。正好是这部的年份的不动：TMDB 的别名里常有「沙丘2021」这种
 */
export function yearsInText(text: string, work?: WorkNames): string[] {
  const clean = text.normalize("NFKC");
  const found = [...clean.matchAll(/(?<![0-9])((?:19|20)\d{2})(?![0-9])(?!\s*(?:[mgkt]b?|p|i|fps|帧|x\d)(?![a-z]))/gi)].map((m) => ({ year: m[1], at: m.index }));
  const inTitle = new Set<number>();
  for (const title of found.length > 0 ? (work?.titles ?? []) : []) {
    for (const m of title.matchAll(/(?<![0-9])(?:19|20)\d{2}(?![0-9])/g)) {
      if (work!.years.includes(m[0])) continue;
      const before = title.slice(0, m.index);
      const after = title.slice(m.index + 4);
      for (const f of found) {
        if (f.year !== m[0] || !normalizeTitle(clean.slice(0, f.at)).endsWith(before) || !normalizeTitle(clean.slice(f.at + 4)).startsWith(after)) continue;
        inTitle.add(f.at);
        if (!before && !after) break;
      }
    }
  }
  return [...new Set(found.filter((f) => !inTitle.has(f.at)).map((f) => f.year))];
}

/**
 * 年份对不上：写了年份，又没有一个和认片用的年份差 1 年以内。没写、认片这边没有年份都不算对不上。
 * floorOnly（订剧集的第 2 季以后）：新一季的文件、帖子常写新一季的年份，而那一季的首播年订的时候往往还不知道，
 * 所以只拒绝比开播还早的（早于最早那个年份 1 年以上）
 */
export function yearsMismatch(found: readonly string[], years: readonly string[], floorOnly = false): boolean {
  if (found.length === 0 || years.length === 0) return false;
  const want = years.map(Number).filter((y) => y > 0);
  if (want.length === 0) return false;
  if (floorOnly) {
    const floor = Math.min(...want) - 1;
    return !found.some((f) => Number(f) >= floor);
  }
  return !found.some((f) => want.some((y) => Math.abs(Number(f) - y) <= 1));
}

/**
 * 标题说的季里有没有第 season 季：没写季的算有，「第 1-3 季」「第一季+第三季」里的哪一季都算有。
 * 按标题原文认：标签只留第一个季，「第一季+第三季」的标签只有「第 1 季」
 */
export function seasonListed(title: string, season: number): boolean {
  const ranges = titleSeasons(title);
  return ranges.length === 0 || ranges.some(([from, to]) => season >= from && season <= to);
}

/** 标题只说了一季时的那一季；没写、写的是范围（第 1-3 季）、写了几季（第一季+第三季）都回 null */
export function onlySeasonOf(title: string): number | null {
  const ranges = titleSeasons(title);
  if (ranges.length === 0) return null;
  const [season] = ranges[0];
  return ranges.every(([from, to]) => from === season && to === season) ? season : null;
}

/** 文本里带不要的词（和资源搜索屏蔽词一个口径：中文按子串、ASCII 按整段） */
export function hasExcludedWord(text: string, words: readonly string[], tags: readonly string[] = []): string | null {
  if (words.length === 0) return null;
  const hay = matchTextOf({ title: text, tags });
  for (const w of words) {
    const key = matchKey(w);
    if (key && hay.includes(key)) return w;
  }
  return null;
}

export function pickCandidates(input: PickInput): PickOutcome {
  const prefix = `${input.kind}:`;
  const skipped: Partial<Record<PickSkip, number>> = {};
  const skip = (why: PickSkip) => {
    skipped[why] = (skipped[why] ?? 0) + 1;
  };
  const cutoff = input.airFrom ? localDayStart(input.airFrom) : null;
  const picked: Array<PickCandidate & { order: number }> = [];
  const taken = new Set<string>();
  let total = 0;
  input.hits.forEach((hit, order) => {
    if (hit.kind !== input.kind || !hit.key.startsWith(prefix)) return;
    const code = hit.key.slice(prefix.length);
    if (!code || taken.has(code)) return;
    taken.add(code);
    total += 1;
    if (input.seen.has(code)) return skip("seen");
    const tags = hit.tags ?? [];
    if (tags.includes("枪版")) return skip("cam");
    if (hasExcludedWord(hit.title, input.excludeWords, tags)) return skip("excluded");
    if (yearsMismatch(yearsInText(hit.title, input), input.years, input.season > 1)) return skip("other-year");
    if (input.season > 0 && !seasonListed(hit.title, input.season)) return skip("other-season");
    if (cutoff !== null && hit.publishedAt) {
      const at = Date.parse(hit.publishedAt);
      if (Number.isFinite(at) && at < cutoff - EARLY_GRACE_MS) return skip("early");
    }
    picked.push({
      code,
      password: hit.password ?? "",
      url: hit.url,
      title: hit.title,
      ...(hit.publishedAt ? { publishedAt: hit.publishedAt } : {}),
      ...(hit.source.name ? { source: hit.source.name } : {}),
      order,
    });
  });
  // 新发的在前；没有日期的排最后，同样新旧的保持搜索结果里的先后（PanSou 按它的分数排好了）
  picked.sort((a, b) => (b.publishedAt ?? "").localeCompare(a.publishedAt ?? "") || a.order - b.order);
  return { candidates: picked.slice(0, input.limit).map(({ order: _order, ...c }) => c), total, left: Math.max(0, picked.length - input.limit), skipped };
}

/** 筛掉的原因说成一句：「12 条上线前发的、3 条枪版」 */
export function describeSkipped(skipped: PickOutcome["skipped"]): string {
  const LABEL: Record<PickSkip, string> = {
    kind: "别家网盘的",
    seen: "看过的",
    cam: "枪版",
    excluded: "带不要的词",
    "other-year": "年份对不上",
    "other-season": "不是这一季",
    early: "上线前发的",
  };
  return (Object.keys(LABEL) as PickSkip[])
    .filter((k) => k !== "kind" && (skipped[k] ?? 0) > 0)
    .map((k) => `${skipped[k]} 条${LABEL[k]}`)
    .join("、");
}
