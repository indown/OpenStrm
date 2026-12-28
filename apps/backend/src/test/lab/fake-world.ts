/**
 * 假网盘的 lab（scripts/lab.mjs up --fake）：赶在后端启动之前跑的预加载。
 *
 * 一个 115、一个夸克假账号，配好一小套文件、分享、TMDB 作品和搜索结果，能把
 * 「搜 → 转存 → 生成 strm → 整理 → 追更 → 订阅」走通。网盘用 FakeDrive，放在内存里，重启就回到原样；
 * 库里的东西（任务、追更、订阅）照常留着。别的都是真代码。
 *
 * 日期按今天往前往后推，「还没上线」的过多久都还没上线。想加场景就往下面几张表里加。
 */
import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { crc32, deflateSync } from "node:zlib";
import axios, { type AxiosResponse, type InternalAxiosRequestConfig } from "axios";
import type { AccountInfo } from "@openstrm/shared";
import { initDb } from "../../db/migrate.js";
import { listAccounts, replaceAccounts } from "../../db/repositories/accounts.js";
import { patchAppSettings } from "../../db/repositories/settings.js";
import { replaceTasks } from "../../db/repositories/tasks.js";
import { moduleLogger } from "../../lib/logger.js";
import { setDriveProviderFactory } from "../../services/drive/registry.js";
import { FakeDrive } from "../fake-drive.js";
import { FakePansou, type FakeLink } from "../fake-pansou.js";
import { assertLab } from "./guard.js";

assertLab();
await initDb();

const GB = 1024 ** 3;
const day = (offset: number): string => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

/* ------------------------------- 账号、任务、设置 ------------------------------- */

const ACCOUNTS: AccountInfo[] = [
  { accountType: "115", name: "lab115", cookie: "lab" },
  { accountType: "quark", name: "labquark", cookie: "lab" },
];
// 只在全新的库里放一次：之后在界面上改过的别盖掉
if (listAccounts().length === 0) {
  replaceAccounts(ACCOUNTS);
  replaceTasks([
    { id: "lab-movies", account: "lab115", accountType: "115", originPath: "movies", targetPath: "movies", strmPrefix: "/lab", organize: { mode: "review", libraryType: "movie" } },
    { id: "lab-tv", account: "lab115", accountType: "115", originPath: "tv", targetPath: "tv", strmPrefix: "/lab", organize: { mode: "review", libraryType: "tv" } },
    { id: "lab-quark", account: "labquark", accountType: "quark", originPath: "影视", targetPath: "quark", strmPrefix: "/lab", organize: { mode: "review", libraryType: "mixed" } },
  ]);
  patchAppSettings({ tmdb: { apiKey: "lab", language: "zh-CN" } });
}

/* ------------------------------- 直链：海报、字幕、nfo ------------------------------- */

/** 按名字上色的竖版海报，海报墙要有图才看得出样子 */
function poster(seed: string): Buffer {
  const [r, g, b] = createHash("md5").update(seed).digest();
  const width = 200;
  const height = 300;
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    // 上亮下暗，底下一条浅色当片名；真海报也是深色占多数
    const k = y > 250 && y < 270 ? 1.6 : 0.9 - (y / height) * 0.7;
    for (let x = 0; x < width; x++) {
      const at = y * (width * 3 + 1) + 1 + x * 3;
      rows.set([r, g, b].map((c) => Math.min(255, Math.round((c * 0.7 + 40) * k))), at);
    }
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 2], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

const files = http.createServer((req, res) => {
  const name = decodeURIComponent(req.url ?? "/");
  res.end(/\.(png|jpe?g|webp)$/i.test(name) ? poster(name) : name.endsWith(".nfo") ? "<movie></movie>\n" : "lab\n");
});
await new Promise<void>((resolve) => files.listen(0, "127.0.0.1", resolve));
const linkBase = `http://127.0.0.1:${(files.address() as AddressInfo).port}`;

/* ------------------------------- 网盘和分享 ------------------------------- */

const cloud115 = new FakeDrive("115", ACCOUNTS[0], { share: true, linkBase });
const quark = new FakeDrive("quark", ACCOUNTS[1], { share: true, linkBase });
// 115 的分享是创建那一刻的快照，夸克的会接着长
cloud115.share!.frozen = true;

const put = (drive: { addFile: FakeDrive["tree"]["addFile"] }, path: string, gb: number): void => {
  drive.addFile(path, { size: Math.round(gb * GB) || 2048, hash: createHash("sha1").update(path).digest("hex").toUpperCase() });
};

// 带 tmdbid 的那部同步出来以后认得出「本地已经有了」（订阅弹框、搜索结果里会说）
for (const [title, res] of [["沙丘 (2021)", "2160p"], ["银翼杀手2049 (2017) [tmdbid=335984]", "1080p"], ["降临 (2016)", "2160p"]]) {
  put(cloud115.tree, `/movies/${title}/${title} - ${res}.mkv`, 12);
  put(cloud115.tree, `/movies/${title}/${title} - ${res}.zh-CN.ass`, 0);
  put(cloud115.tree, `/movies/${title}/movie.nfo`, 0);
  put(cloud115.tree, `/movies/${title}/poster.jpg`, 0);
}
// 一份没整理过的，给整理预览用
put(cloud115.tree, "/movies/Dune.Part.Two.2024.1080p.WEB-DL.DDP5.1.H.264-LAB/Dune.Part.Two.2024.1080p.WEB-DL.DDP5.1.H.264-LAB.mkv", 8);
for (const e of ["01", "02", "03"]) put(cloud115.tree, `/tv/繁花 (2023)/Season 1/繁花 - S01E${e}.mkv`, 3);
put(cloud115.tree, "/tv/繁花 (2023)/poster.jpg", 0);
for (const e of ["01", "02"]) put(quark.tree, `/影视/长夜将明/长夜将明.S01E${e}.1080p.mkv`, 1.5);

const share = (drive: FakeDrive, code: string, title: string, paths: Array<[string, number]>): void => {
  const tree = drive.share!.define(code, { title, password: "8023", ownerId: `u-${code}` });
  for (const [path, gb] of paths) put(tree, path, gb);
};
share(cloud115, "swlabdune2k4", "沙丘2 (2024) 4K", [
  ["/沙丘2.Dune.Part.Two.2024.2160p.WEB-DL.DDP5.1.Atmos.DV.H.265.mkv", 18],
  ["/沙丘2.Dune.Part.Two.2024.2160p.WEB-DL.DDP5.1.Atmos.DV.H.265.chs.ass", 0],
  ["/【更多资源】关注公众号.mp4", 0.02],
]);
share(cloud115, "swlabdune2hd", "沙丘2", [["/沙丘2.1080p.mkv", 3]]); // 没写年份：证据弱，会先问
share(cloud115, "swlabdune2ts", "沙丘2 抢先版", [["/沙丘2.2024.HDCAM.1080p.mkv", 2]]); // 枪版：订阅不要
share(cloud115, "swlabfanhua1", "繁花 4K 更新至05集", ["01", "02", "03", "04", "05"].map((e): [string, number] => [`/繁花 (2023)/繁花.S01E${e}.2160p.WEB-DL.mkv`, 3]));
// 一集一条的分享（115 上在播的剧常见的发法）：订阅入库了上面那一包，这几条里还有没存过的集，留着能接着补
for (const e of ["06", "07", "08"]) share(cloud115, `swlabfanhe${e}`, `繁花 第${e}集`, [[`/繁花.2023.S01E${e}.2160p.WEB-DL.mkv`, 3]]);
share(quark, "labchangye01", "长夜将明 更新至06集", ["01", "02", "03", "04", "05", "06"].map((e): [string, number] => [`/长夜将明/长夜将明.S01E${e}.1080p.mkv`, 1.5]));

setDriveProviderFactory((account) => ({ lab115: cloud115, labquark: quark })[account.name] ?? null);

/* ------------------------------- 资源搜索 ------------------------------- */

const post = (type: "115" | "quark" | "magnet", url: string, note: string, hoursAgo: number): [string, FakeLink] => [
  type,
  { url, password: type === "magnet" ? "" : "8023", note, datetime: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(), source: "tg:lab" },
];
const POSTS = [
  post("115", "https://115.com/s/swlabdune2ts?password=8023", "沙丘2 HDCAM 抢先版", 2),
  post("115", "https://115.com/s/swlabdune2hd?password=8023", "沙丘2 1080p", 3),
  post("115", "https://115.com/s/swlabdune2k4?password=8023", "沙丘2 (2024) 4K WEB-DL 杜比视界 内封简繁", 5),
  post("magnet", "magnet:?xt=urn:btih:B1CAF2A9C5CABC705B056C06DC5365F1EAF4C098&dn=Dune.Part.Two.2024.1080p", "沙丘2 Dune.Part.Two.2024.1080p.WEBRip[1.6G]", 30),
  post("115", "https://115.com/s/swlabfanhua1?password=8023", "繁花 (2023) 4K 更新至05集", 1),
  ...["06", "07", "08"].map((e, i) => post("115", `https://115.com/s/swlabfanhe${e}?password=8023`, `繁花 (2023) 4K 第${e}集`, 8 - i)),
  post("quark", "https://pan.quark.cn/s/labchangye01?pwd=8023", "长夜将明 1080p 更新至06集", 1),
];
const pansou = await new FakePansou().start();
pansou.health = { plugins: ["lab"], channels: ["lab"] };
pansou.onSearch = (body) => {
  const keyword = String(body.kw ?? "").trim();
  const out: Record<string, FakeLink[]> = {};
  for (const [type, link] of POSTS) if (keyword && link.note!.includes(keyword)) (out[type] ??= []).push(link);
  return out;
};
// 端口每次启动都换，所以每次都写
patchAppSettings({ pansou: { baseUrl: pansou.url } });

/* ------------------------------- TMDB ------------------------------- */

const movie = (id: number, title: string, original: string, date: string, digital: string, country = "US") => ({
  id, media_type: "movie", title, original_title: original, release_date: date, status: date <= day(0) ? "Released" : "Post Production",
  overview: `${title}的简介。`, poster_path: null, genres: [], popularity: 50, imdb_id: "", belongs_to_collection: null,
  production_countries: [{ iso_3166_1: country }], original_language: country === "CN" ? "zh" : "en",
  alternative_titles: { titles: [] }, translations: { translations: [{ iso_639_1: "en", data: { title: original } }] },
  release_dates: { results: [{ iso_3166_1: country, release_dates: [{ type: 3, release_date: `${date}T00:00:00.000Z` }, { type: 4, release_date: `${digital}T00:00:00.000Z` }] }] },
});
const show = (id: number, name: string, original: string, seasons: Array<{ air: string; episodes: number }>, last: [season: number, episode: number], next: [number, number, string] | null) => ({
  id, media_type: "tv", name, original_name: original, first_air_date: seasons[0].air, status: next ? "Returning Series" : "Ended",
  overview: `${name}的简介。`, poster_path: null, genres: [], popularity: 40, external_ids: { imdb_id: "" }, origin_country: ["CN"], original_language: "zh",
  alternative_titles: { results: [] }, translations: { translations: [{ iso_639_1: "en", data: { name: original } }] },
  seasons: seasons.map((s, i) => ({ season_number: i + 1, name: `第 ${i + 1} 季`, air_date: s.air, episode_count: s.episodes })),
  last_episode_to_air: { season_number: last[0], episode_number: last[1] },
  next_episode_to_air: next ? { season_number: next[0], episode_number: next[1], air_date: next[2] } : null,
});
const WORKS = [
  movie(438631, "沙丘", "Dune", "2021-09-15", "2021-12-03"),
  movie(693134, "沙丘2", "Dune: Part Two", "2024-02-27", "2024-04-16"),
  movie(335984, "银翼杀手2049", "Blade Runner 2049", "2017-10-04", "2018-01-16"),
  movie(329865, "降临", "Arrival", "2016-11-10", "2017-01-31"),
  movie(990001, "星河远航", "Starward Voyage", day(-20), day(45), "CN"), // 已上映、还没上线：订阅用
  show(117552, "繁花", "Blossoms Shanghai", [{ air: "2023-12-27", episodes: 30 }], [1, 30], null),
  show(990002, "长夜将明", "Before Dawn", [{ air: day(-40), episodes: 12 }, { air: day(30), episodes: 0 }], [1, 6], [1, 7, day(2)]), // 更新中，下一季还没播
];

/** 回 null 是 404 */
function tmdb(path: string, params: Record<string, unknown>): unknown {
  const find = (type: string, id: string) => WORKS.find((w) => w.media_type === type && w.id === Number(id)) ?? null;
  if (path.startsWith("/search/")) {
    const type = path.slice("/search/".length);
    const query = String(params.query ?? "").toLowerCase();
    const names = (w: (typeof WORKS)[number]) => ("title" in w ? [w.title, w.original_title] : [w.name, w.original_name]).map((n) => n.toLowerCase());
    return { results: WORKS.filter((w) => (type === "multi" || w.media_type === type) && names(w).some((n) => n.includes(query) || query.includes(n))) };
  }
  const season = /^\/tv\/(\d+)\/season\/(\d+)$/.exec(path);
  if (season) {
    const work = find("tv", season[1]);
    const count = work && "seasons" in work ? (work.seasons.find((s) => s.season_number === Number(season[2]))?.episode_count ?? 0) : 0;
    return { episodes: Array.from({ length: count }, (_, i) => ({ episode_number: i + 1, name: `第 ${i + 1} 集` })) };
  }
  const details = /^\/(movie|tv)\/(\d+)$/.exec(path);
  return details ? find(details[1], details[2]) : null;
}

axios.interceptors.request.use((config: InternalAxiosRequestConfig) => {
  const url = URL.parse(axios.getUri(config));
  if (url?.hostname !== "api.themoviedb.org") return config;
  config.adapter = async (c): Promise<AxiosResponse> => {
    const data = tmdb(url.pathname.replace(/^\/3/, ""), Object.fromEntries(url.searchParams));
    return { data: data ?? {}, status: data ? 200 : 404, statusText: "", headers: {}, config: c, request: {} };
  };
  return config;
});

moduleLogger("lab").info("假网盘准备好了：lab115、labquark");
