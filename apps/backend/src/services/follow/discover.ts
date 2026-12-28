/**
 * 按片名找新链接时，从搜索结果里挑哪几条去看。纯函数；真去打开分享、判断关系、转存在 service.ts。
 *
 * 分享不再变（115），所以一个分享码看过一次就不用再看：用过的、看过的、等人点头的都跳过
 * （订阅这边的依据变了——换了分享者、改了关键词——service 会把对应的结论去掉，它们就又是没看过的）。
 * 每轮只看前几条，剩下的下一轮再说——打开一个分享至少一次请求，分享接口打得太密会被封 IP。
 */
import type { ResourceHit } from "@openstrm/shared";
import { titleSeasons } from "../pansou/tags.js";

export interface Candidate {
  code: string;
  password: string;
  url: string;
  /** 帖子标题：第三方写的，只当数据 */
  title: string;
  publishedAt?: string;
  /** 频道 / 插件名 */
  source?: string;
}

export interface PickInput {
  hits: readonly ResourceHit[];
  /** 订阅是哪家网盘的：只要这一家的分享 */
  kind: string;
  /** 不再看的分享码：用过的、看过的、等人点头的 */
  seen: ReadonlySet<string>;
  /** 上一条链接的分享码：后 4 位相同的排前面（同一个分享者的码后 4 位相同，只是个排序线索，不当证据） */
  lastCode: string;
  /** 订阅见过的最后一季和那一季的最大集数：标题里写着「更新至 N 集」、N 又不超过它的，不用看 */
  topSeason: number | null;
  maxEpisode: number;
  /** 订阅缺的第一集（没有缺的是 null / 不给）：N 不小于它的帖子里可能正好有缺的那一集，照看 */
  firstGap?: number | null;
  limit: number;
}

const tail = (code: string): string => code.slice(-4).toLowerCase();

/** 标题标签里的集数（更新至 12 集 / 全 30 集 / 1-30 集 / 30 集）：取说到的最大那一集 */
function taggedEpisode(tags: readonly string[]): number | null {
  for (const t of tags) {
    const m = /^(?:更新至|全)\s*(\d+)\s*集$/.exec(t) ?? /^\d+-(\d+)\s*集$/.exec(t) ?? /^(\d+)\s*集$/.exec(t);
    if (m) return Number(m[1]);
  }
  return null;
}

/** 标题标签里的季：「第 2 季」是 2；「第 1-3 季」这种合集回最大的那一季 */
function taggedSeason(tags: readonly string[]): number | null {
  for (const t of tags) {
    const m = /^第\s*(?:\d+-)?(\d+)\s*季$/.exec(t);
    if (m) return Number(m[1]);
  }
  return null;
}

/** 帖子说到的最大那一季：标签只留第一个季（「第一季+第三季」只标「第 1 季」），标题原文也看 */
function topSeasonOf(hit: ResourceHit): number | null {
  const top = Math.max(taggedSeason(hit.tags ?? []) ?? 0, ...titleSeasons(hit.title).map(([, to]) => to));
  return top > 0 ? top : null;
}

/**
 * 标题自己就说明了没有新集：写了集数、不超过见过的最大集数，而且不是更后面的季。
 * 没写集数的、写了更后面的季的都说不准，留着去看。
 * 订阅前面有缺的集（firstGap）时，「更新至 N 集」、N 不小于缺的那一集的帖子里可能正好有它，也留着去看：
 * 原来只和最大集数比，见过第 2 集、缺第 1 集的订阅，「更新至 02 集」的整包永远不会被打开
 */
function staleByTitle(hit: ResourceHit, topSeason: number | null, maxEpisode: number, firstGap: number | null): boolean {
  if (maxEpisode <= 0) return false;
  const tags = hit.tags ?? [];
  const episode = taggedEpisode(tags);
  if (episode === null || episode > maxEpisode) return false;
  if (firstGap !== null && episode >= firstGap) return false;
  const season = topSeasonOf(hit);
  return season === null || (topSeason !== null && season <= topSeason);
}

export function pickCandidates(input: PickInput): Candidate[] {
  const prefix = `${input.kind}:`;
  const last = tail(input.lastCode);
  const picked: Array<Candidate & { sameTail: boolean; order: number }> = [];
  const taken = new Set<string>();
  input.hits.forEach((hit, order) => {
    if (hit.kind !== input.kind || !hit.key.startsWith(prefix)) return;
    const code = hit.key.slice(prefix.length);
    if (!code || input.seen.has(code) || taken.has(code)) return;
    if (staleByTitle(hit, input.topSeason, input.maxEpisode, input.firstGap ?? null)) return;
    taken.add(code);
    picked.push({
      code,
      password: hit.password ?? "",
      url: hit.url,
      title: hit.title,
      ...(hit.publishedAt ? { publishedAt: hit.publishedAt } : {}),
      ...(hit.source.name ? { source: hit.source.name } : {}),
      sameTail: last.length === 4 && tail(code) === last,
      order,
    });
  });
  picked.sort(
    (a, b) =>
      Number(b.sameTail) - Number(a.sameTail) ||
      // 新的在前；没有日期的排最后，同样新旧的保持搜索结果里的先后
      (b.publishedAt ?? "").localeCompare(a.publishedAt ?? "") ||
      a.order - b.order,
  );
  return picked.slice(0, input.limit).map(({ sameTail: _sameTail, order: _order, ...c }) => c);
}
