import axios from "axios";
import type { TmdbCheckResult } from "@openstrm/shared";
import { messageOf } from "../lib/errors.js";

const TMDB_BASE = "https://api.themoviedb.org/3";
const IMAGE_BASE = "https://image.tmdb.org/t/p/w500";

export interface TmdbSearchResult {
  id: number;
  mediaType: "movie" | "tv" | "person";
  /** 按请求语言本地化的标题（zh-CN 下是译名） */
  title: string;
  /** 原名（original_title / original_name）：文件名多半是原名，识别打分要对它 */
  originalTitle?: string;
  year: string;
  posterUrl: string;
  overview: string;
  /** TMDB 的热度：两个候选分数差不多时挑热门的（同名的冷门短片、纪录片常常年份更「准」） */
  popularity?: number;
}

interface TmdbRawItem {
  id: number;
  media_type?: string;
  title?: string;
  name?: string;
  original_title?: string;
  original_name?: string;
  release_date?: string;
  first_air_date?: string;
  poster_path?: string | null;
  profile_path?: string | null;
  overview?: string;
  popularity?: number;
}

export async function searchMulti(
  apiKey: string,
  query: string,
  language = "zh-CN",
): Promise<TmdbSearchResult[]> {
  const q = query.trim();
  if (!q) return [];

  const resp = await axios.get(`${TMDB_BASE}/search/multi`, {
    params: { query: q, language, include_adult: false, page: 1 },
    headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
    timeout: 15000,
  });

  const results = (resp.data?.results ?? []) as TmdbRawItem[];
  return results
    .filter((r) => r.media_type !== "person")
    .slice(0, 10)
    .map<TmdbSearchResult>((r) => {
      const date = r.release_date || r.first_air_date || "";
      const poster = r.poster_path || r.profile_path || "";
      return {
        id: r.id,
        mediaType: (r.media_type as TmdbSearchResult["mediaType"]) ?? "movie",
        title: r.title || r.name || "",
        originalTitle: r.original_title || r.original_name || "",
        year: date ? date.slice(0, 4) : "",
        posterUrl: poster ? `${IMAGE_BASE}${poster}` : "",
        overview: r.overview ?? "",
        popularity: typeof r.popularity === "number" ? r.popularity : 0,
      };
    });
}

export async function searchTv(
  apiKey: string,
  query: string,
  year: string | undefined,
  language = "zh-CN",
): Promise<TmdbSearchResult[]> {
  const q = query.trim();
  if (!q) return [];

  const params: Record<string, string | number | boolean> = {
    query: q,
    language,
    include_adult: false,
    page: 1,
  };
  if (year && /^(19|20)\d{2}$/.test(year)) params.first_air_date_year = year;

  const resp = await axios.get(`${TMDB_BASE}/search/tv`, {
    params,
    headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
    timeout: 15000,
  });

  const results = (resp.data?.results ?? []) as TmdbRawItem[];
  return results.slice(0, 10).map<TmdbSearchResult>((r) => {
    const date = r.first_air_date || "";
    const poster = r.poster_path || "";
    return {
      id: r.id,
      mediaType: "tv",
      title: r.name || r.title || "",
      originalTitle: r.original_name || r.original_title || "",
      year: date ? date.slice(0, 4) : "",
      posterUrl: poster ? `${IMAGE_BASE}${poster}` : "",
      overview: r.overview ?? "",
      popularity: typeof r.popularity === "number" ? r.popularity : 0,
    };
  });
}

export async function searchMovie(
  apiKey: string,
  query: string,
  year: string | undefined,
  language = "zh-CN",
): Promise<TmdbSearchResult[]> {
  const q = query.trim();
  if (!q) return [];

  const params: Record<string, string | number | boolean> = {
    query: q,
    language,
    include_adult: false,
    page: 1,
  };
  if (year && /^(19|20)\d{2}$/.test(year)) params.year = year;

  const resp = await axios.get(`${TMDB_BASE}/search/movie`, {
    params,
    headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
    timeout: 15000,
  });

  const results = (resp.data?.results ?? []) as TmdbRawItem[];
  return results.slice(0, 10).map<TmdbSearchResult>((r) => {
    const date = r.release_date || "";
    const poster = r.poster_path || "";
    return {
      id: r.id,
      mediaType: "movie",
      title: r.title || r.name || "",
      originalTitle: r.original_title || r.original_name || "",
      year: date ? date.slice(0, 4) : "",
      posterUrl: poster ? `${IMAGE_BASE}${poster}` : "",
      overview: r.overview ?? "",
      popularity: typeof r.popularity === "number" ? r.popularity : 0,
    };
  });
}

/* ------------------------------- 检查连接 ------------------------------- */

/** 设置页的「检查连接」：令牌对不对、TMDB 连不连得上。不抛错，原因写在 message 里 */
export async function checkTmdb(token: string): Promise<TmdbCheckResult> {
  const value = token.trim();
  if (!value) return { ok: false, message: "还没填" };
  // 最常见的填错：TMDB 那一页上下挨着两串，32 位的是 v3 的
  if (/^[0-9a-f]{32}$/i.test(value)) return { ok: false, message: "这是 v3 的 API Key，要填它下面那串很长的 API 读访问令牌（eyJ 开头）" };
  try {
    await axios.get(`${TMDB_BASE}/authentication`, {
      headers: { Authorization: `Bearer ${value}`, Accept: "application/json" },
      timeout: 15000,
    });
    return { ok: true, message: "连上了，令牌可用" };
  } catch (err) {
    const status = axios.isAxiosError(err) ? err.response?.status : undefined;
    if (status === 401 || status === 403) return { ok: false, message: `令牌不对：TMDB 不认（HTTP ${status}）` };
    if (status !== undefined) return { ok: false, message: `TMDB 回了 HTTP ${status}，过一会儿再试` };
    const why = (axios.isAxiosError(err) && err.code) || messageOf(err);
    return { ok: false, message: `连不上 TMDB（${why}）。国内网络多半要走代理：给容器设 HTTPS_PROXY` };
  }
}

/* ------------------------------- 失败分类 ------------------------------- */

/**
 * 值得再试一次的 TMDB 失败：429（一批条目一起刮削很容易撞上）、5xx，
 * 以及压根没拿到响应的（超时、断网）。401（key 不对）和 404 换多少次都一样，别浪费配额。
 */
export function tmdbRetryable(err: unknown): boolean {
  if (!axios.isAxiosError(err) || axios.isCancel(err)) return false;
  const status = err.response?.status;
  if (status === undefined) return true;
  return status === 429 || status >= 500;
}

/** Retry-After 最多听到这么久；再长就不如早点记失败让人手动重刮，别把串行的刮削队列堵死 */
const RETRY_AFTER_CAP_MS = 2 * 60_000;

/**
 * 429 带的 Retry-After 换成毫秒；没有或读不懂返回 null，由调用方按自己的退避来。
 *
 * 太长的**截断**而不是丢掉：丢掉的话调用方会按自己那套一两秒就重试，正好撞在人家
 * 明说的冷却期里，几次之后条目就记成 failed 了——这正是这条链路要避免的结果。
 * 两种合法写法都认：秒数，和 HTTP-date（注意后者自带逗号，不能当成重复头去切）。
 */
export function tmdbRetryAfterMs(err: unknown): number | null {
  if (!axios.isAxiosError(err)) return null;
  const header = err.response?.headers?.["retry-after"] as unknown;
  const raw = (Array.isArray(header) ? header[0] : header)?.toString().trim();
  if (!raw) return null;
  // Node 会把重复的同名头用逗号拼起来；只有在它确实是数字打头时才按列表取第一个
  const first = /^\d+(\.\d+)?\s*(,|$)/.test(raw) ? raw.split(",")[0].trim() : raw;
  const sec = Number(first);
  const ms = Number.isFinite(sec) ? sec * 1000 : Date.parse(first) - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return Math.min(Math.ceil(ms), RETRY_AFTER_CAP_MS);
}

/* ------------------------------- 详情（整理用） ------------------------------- */

const MIN_INTERVAL_MS = 250;
let lastRequestAt = 0;
let chain: Promise<void> = Promise.resolve();

/** 全局节流：TMDB 约 40 req/10s，这里按 4 req/s 排队；影库刮削和整理共用一条时间线 */
export function throttleTmdb(): Promise<void> {
  const next = chain.then(async () => {
    const wait = lastRequestAt + MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastRequestAt = Date.now();
  });
  chain = next.catch(() => {});
  return next;
}

function headers(apiKey: string) {
  return { Authorization: `Bearer ${apiKey}`, Accept: "application/json" };
}

export interface TmdbSeasonSummary {
  season: number;
  episodeCount: number;
  name?: string;
}

/** 电影 / 剧集详情里整理要用的那几项，两种类型统一成一个形状 */
export interface TmdbDetails {
  id: number;
  mediaType: "movie" | "tv";
  title: string;
  originalTitle: string;
  /** 英文名（translations 里的 en），没有就是空串 */
  enTitle: string;
  year: string;
  posterUrl: string;
  imdbId: string;
  genreIds: number[];
  countries: string[];
  originalLanguage: string;
  /** 各种别名：alternative_titles + translations 里的标题，识别时拿来对标题 */
  aliases: string[];
  seasons?: TmdbSeasonSummary[];
  /** 电影所属的系列（belongs_to_collection，名字按请求的语言）：电影总有这个键，不属于系列是 null；剧集没有 */
  collection?: { id: number; name: string } | null;
  /** 剧集最近播出的一集（last_episode_to_air）：剧集总有这个键，还没播过是 null；电影没有。算缺集时它之后的不算缺 */
  lastAired?: { season: number; episode: number } | null;
}

interface RawDetails {
  id: number;
  title?: string;
  name?: string;
  original_title?: string;
  original_name?: string;
  release_date?: string;
  first_air_date?: string;
  poster_path?: string | null;
  imdb_id?: string | null;
  genres?: Array<{ id: number }>;
  production_countries?: Array<{ iso_3166_1: string }>;
  origin_country?: string[];
  original_language?: string;
  seasons?: Array<{ season_number: number; episode_count: number; name?: string }>;
  external_ids?: { imdb_id?: string | null };
  alternative_titles?: { titles?: Array<{ title: string }>; results?: Array<{ title: string }> };
  translations?: { translations?: Array<{ iso_639_1: string; data?: { title?: string; name?: string } }> };
  belongs_to_collection?: { id: number; name: string } | null;
  last_episode_to_air?: { season_number: number; episode_number: number } | null;
}

function toDetails(raw: RawDetails, mediaType: "movie" | "tv"): TmdbDetails {
  const date = raw.release_date || raw.first_air_date || "";
  const translations = raw.translations?.translations ?? [];
  const en = translations.find((t) => t.iso_639_1 === "en")?.data;
  const altList = raw.alternative_titles?.titles ?? raw.alternative_titles?.results ?? [];
  const aliases = new Set<string>();
  for (const a of altList) if (a.title) aliases.add(a.title);
  for (const t of translations) {
    const v = t.data?.title || t.data?.name;
    if (v) aliases.add(v);
  }
  return {
    id: raw.id,
    mediaType,
    title: raw.title || raw.name || "",
    originalTitle: raw.original_title || raw.original_name || "",
    enTitle: en?.title || en?.name || "",
    year: date ? date.slice(0, 4) : "",
    posterUrl: raw.poster_path ? `${IMAGE_BASE}${raw.poster_path}` : "",
    imdbId: raw.imdb_id || raw.external_ids?.imdb_id || "",
    genreIds: (raw.genres ?? []).map((g) => g.id),
    countries: mediaType === "tv" ? (raw.origin_country ?? []) : (raw.production_countries ?? []).map((c) => c.iso_3166_1),
    originalLanguage: raw.original_language ?? "",
    aliases: [...aliases],
    seasons:
      mediaType === "tv"
        ? (raw.seasons ?? []).map((s) => ({ season: s.season_number, episodeCount: s.episode_count, name: s.name }))
        : undefined,
    ...(mediaType === "movie" ? { collection: raw.belongs_to_collection?.name ? { id: raw.belongs_to_collection.id, name: raw.belongs_to_collection.name } : null } : {}),
    ...(mediaType === "tv"
      ? { lastAired: raw.last_episode_to_air ? { season: raw.last_episode_to_air.season_number, episode: raw.last_episode_to_air.episode_number } : null }
      : {}),
  };
}

export async function getDetails(apiKey: string, mediaType: "movie" | "tv", id: number, language = "zh-CN"): Promise<TmdbDetails | null> {
  const append = mediaType === "movie" ? "alternative_titles,translations" : "external_ids,alternative_titles,translations";
  const resp = await axios.get(`${TMDB_BASE}/${mediaType}/${id}`, {
    params: { language, append_to_response: append },
    headers: headers(apiKey),
    timeout: 15000,
    validateStatus: (s) => s === 200 || s === 404,
  });
  if (resp.status === 404) return null;
  return toDetails(resp.data as RawDetails, mediaType);
}

export interface TmdbEpisode {
  episode: number;
  name: string;
}

export async function getSeasonEpisodes(apiKey: string, tvId: number, season: number, language = "zh-CN"): Promise<TmdbEpisode[]> {
  const resp = await axios.get(`${TMDB_BASE}/tv/${tvId}/season/${season}`, {
    params: { language },
    headers: headers(apiKey),
    timeout: 15000,
    validateStatus: (s) => s === 200 || s === 404,
  });
  if (resp.status === 404) return [];
  const eps = (resp.data?.episodes ?? []) as Array<{ episode_number: number; name?: string }>;
  return eps.map((e) => ({ episode: e.episode_number, name: e.name ?? "" }));
}

/**
 * 上线时间（订阅弹框预填、认片用的年份）：电影带上各地区的上映日期（release_dates），剧集带上各季首播日和下一集。
 * 不进缓存：只在建订阅、打开订阅弹框时问一次，要的就是最新的
 */
export interface TmdbAirInfo {
  /** TMDB 的状态原文（Released / Post Production / Returning Series …） */
  status: string;
  overview: string;
  /** 电影的主上映日（release_date，多半是首映 / 院线）；剧集是空串 */
  releaseDate: string;
  /** 电影：各地区各类上映日期（type：1 首映、2 小范围院线、3 院线、4 数字版、5 实体、6 电视），日期 YYYY-MM-DD */
  releases: Array<{ country: string; type: number; date: string }>;
  /** 剧集：首播日 */
  firstAirDate: string;
  /** 剧集：各季（含特别篇 0 季），首播日 YYYY-MM-DD，没有是空串 */
  seasons: Array<{ season: number; name: string; airDate: string; episodeCount: number }>;
  /** 剧集：下一集 */
  nextEpisode: { season: number; episode: number; airDate: string } | null;
}

interface RawAirInfo {
  status?: string;
  overview?: string;
  release_date?: string;
  first_air_date?: string;
  release_dates?: { results?: Array<{ iso_3166_1?: string; release_dates?: Array<{ type?: number; release_date?: string }> }> };
  seasons?: Array<{ season_number?: number; name?: string; air_date?: string | null; episode_count?: number }>;
  next_episode_to_air?: { season_number?: number; episode_number?: number; air_date?: string | null } | null;
}

const dayOf = (s: string | null | undefined): string => (s && /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : "");

export function toAirInfo(raw: RawAirInfo, mediaType: "movie" | "tv"): TmdbAirInfo {
  const releases: TmdbAirInfo["releases"] = [];
  if (mediaType === "movie") {
    for (const r of raw.release_dates?.results ?? []) {
      for (const d of r.release_dates ?? []) {
        const date = dayOf(d.release_date);
        if (date && typeof d.type === "number") releases.push({ country: r.iso_3166_1 ?? "", type: d.type, date });
      }
    }
    releases.sort((a, b) => a.date.localeCompare(b.date));
  }
  const next = raw.next_episode_to_air;
  return {
    status: raw.status ?? "",
    overview: raw.overview ?? "",
    releaseDate: mediaType === "movie" ? dayOf(raw.release_date) : "",
    releases,
    firstAirDate: mediaType === "tv" ? dayOf(raw.first_air_date) : "",
    seasons:
      mediaType === "tv"
        ? (raw.seasons ?? [])
            .filter((s) => typeof s.season_number === "number")
            .map((s) => ({ season: s.season_number!, name: s.name ?? "", airDate: dayOf(s.air_date), episodeCount: s.episode_count ?? 0 }))
        : [],
    nextEpisode:
      mediaType === "tv" && next && typeof next.season_number === "number" && typeof next.episode_number === "number"
        ? { season: next.season_number, episode: next.episode_number, airDate: dayOf(next.air_date) }
        : null,
  };
}

export async function getAirInfo(apiKey: string, mediaType: "movie" | "tv", id: number, language = "zh-CN"): Promise<TmdbAirInfo | null> {
  await throttleTmdb();
  const resp = await axios.get(`${TMDB_BASE}/${mediaType}/${id}`, {
    params: { language, ...(mediaType === "movie" ? { append_to_response: "release_dates" } : {}) },
    headers: headers(apiKey),
    timeout: 15000,
    validateStatus: (s) => s === 200 || s === 404,
  });
  if (resp.status === 404) return null;
  return toAirInfo(resp.data as RawAirInfo, mediaType);
}
