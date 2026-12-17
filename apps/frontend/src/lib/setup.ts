/**
 * 首次使用引导和播放体检（app/welcome）的判断：四站各自接没接通、写哪句话。都是纯函数，规则改动先过 setup.test.ts。
 * 接没接通只看实际数据，不看「走到第几步」，所以引导和体检用的是同一套。
 *
 * guiding 分开两处不一样的：引导是头一回接，没做完不算断；体检只认这一次查到的，以前放出来过不算数。
 */
import type { SetupEmby, SetupLibraryType, SetupOverview, SetupPlayState, SetupTask } from "@openstrm/shared";
import type { DriveKind } from "@/lib/api";
import { accountLabel } from "@/lib/drive";

export type StationKey = "drive" | "library" | "emby" | "play";
export const STATIONS: StationKey[] = ["drive", "library", "emby", "play"];
export const STATION_NAME: Record<StationKey, string> = { drive: "网盘", library: "片库目录", emby: "Emby", play: "播放器" };

/** todo：还没接上；broken：接过但断了，或者试了没成 */
export interface Station {
  state: "ok" | "todo" | "broken";
  summary: string;
}

const count = (n: number): string => n.toLocaleString("zh-CN");
/** 名字太多时只列前几个 */
const listed = (names: string[], max = 3): string => (names.length <= max ? names.join("、") : `${names.slice(0, max).join("、")}等 ${names.length} 个目录`);

const isBusy = (t: SetupTask): boolean => t.state === "running" || t.state === "queued";

/** 这根线上的账号：有任务用着的那些。存着没用的失效了，不影响看片 */
export function usedAccounts({ accounts, tasks }: SetupOverview): SetupOverview["accounts"] {
  return tasks.length === 0 ? accounts : accounts.filter((a) => tasks.some((t) => t.account === a.name));
}

export function driveStation(overview: SetupOverview): Station {
  if (overview.accounts.length === 0 && overview.tasks.length === 0) return { state: "todo", summary: "" };
  const orphan = overview.tasks.find((t) => !overview.accounts.some((a) => a.name === t.account));
  if (orphan) return { state: "broken", summary: `任务用的账号「${orphan.account}」不在了` };
  const accounts = usedAccounts(overview);
  const bad = accounts.find((a) => a.status === "auth" || a.status === "blocked");
  if (bad) return { state: "broken", summary: `${accountLabel(bad.name, bad.accountType)}${bad.status === "auth" ? "登录失效了" : "被网盘限制访问了"}` };
  const names = accounts.map((a) => accountLabel(a.name, a.accountType));
  return { state: "ok", summary: names.length > 3 ? `${names.slice(0, 3).join("、")}等 ${names.length} 个账号` : names.join("、") };
}

export function libraryStation({ tasks }: SetupOverview, guiding: boolean): Station {
  if (tasks.length === 0) return { state: "todo", summary: guiding ? "勾一下片子放在哪" : "还没有同步任务" };
  const failed = tasks.filter((t) => t.state === "failed");
  if (failed.length > 0) return { state: "broken", summary: `${listed(failed.map((t) => t.originPath))}没同步成` };
  const names = listed(tasks.map((t) => t.originPath));
  const done = tasks.reduce((n, t) => n + t.done, 0);
  if (tasks.some(isBusy)) return { state: "ok", summary: `${names}，正在同步${done > 0 ? `，已生成 ${count(done)} 个` : ""}` };
  if (tasks.every((t) => t.state === "never")) return { state: "todo", summary: `${names}，还没同步过` };
  return { state: "ok", summary: done > 0 ? `${names}，${count(done)} 个文件` : `${names}，已经是最新的` };
}

/** 要 Emby 自己去读、它却读不到（或者还没填）的任务：关了 302 的读不到就放不了；开着的照样能从 8091 播，不拦着 */
export function unreadableTasks({ tasks }: SetupOverview, emby: SetupEmby | null): SetupTask[] {
  return tasks.filter((t) => {
    const mount = emby?.tasks.find((x) => x.id === t.id)?.mount;
    return mount === "unset" || (mount === "missing" && !t.enable302);
  });
}

/** Emby 看不到本地目录的任务：strm 目录没挂给它的是全部；一个一个子目录挂、漏了几个的是那几个 */
export function unseenTasks({ tasks }: SetupOverview, emby: SetupEmby | null): SetupTask[] {
  return tasks.filter((t) => emby?.tasks.some((x) => x.id === t.id && x.dir === ""));
}

/** 还没有媒体库收着的任务，包括说了自己去建、还没建的 */
export function unshelvedTasks({ tasks }: SetupOverview, emby: SetupEmby | null): SetupTask[] {
  return tasks.filter((t) => emby?.tasks.some((x) => x.id === t.id && x.dir !== "" && x.library === ""));
}

/** problem：核对的时候出的错（Emby 连得上、某个接口没回好） */
export function embyStation(overview: SetupOverview, emby: SetupEmby | null, guiding: boolean, problem = ""): Station {
  const unfinished = guiding ? "todo" : "broken";
  if (!overview.emby.hasKey) return { state: "todo", summary: guiding ? "地址会自己找" : "还没连上" };
  if (problem) return { state: "broken", summary: "没核对成" };
  if (!emby) return { state: "todo", summary: "正在核对…" };
  if (!emby.check.address.ok) return { state: "broken", summary: "连不上 Emby" };
  if (!emby.check.key.ok) return { state: "broken", summary: "API 密钥不能用了" };
  // 版本号第四段几乎总是 0，不显示。没起名字的只说版本，前面已经写着「Emby」了
  const { name = "", version = "" } = emby.check.server ?? {};
  const short = version.replace(/^(\d+\.\d+\.\d+)\.0$/, "$1");
  const server = name ? `${name}，${short}` : `版本 ${short}`;
  const unseen = unseenTasks(overview, emby);
  if (unseen.length > 0) return { state: unfinished, summary: `${server}，看不到${unseen.length < overview.tasks.length ? `「${listed(unseen.map((t) => t.originPath))}」的 strm` : " strm 目录"}` };
  if (unreadableTasks(overview, emby).length > 0) return { state: unfinished, summary: `${server}，读不到网盘` };
  const shelved = new Set(emby.tasks.map((t) => t.library).filter(Boolean)).size;
  if (unshelvedTasks(overview, emby).some((t) => !t.ownLibrary)) return { state: "todo", summary: `${server}，还差媒体库` };
  return { state: "ok", summary: shelved > 0 ? `${server}，${shelved} 个媒体库` : server };
}

/** Emby 那一站还有要人去别处动手的（改 compose、重启、把网盘挂上）：页面一直看着，好了自己往下走 */
export function embyUnsettled(overview: SetupOverview, emby: SetupEmby | null, problem: string): boolean {
  if (!overview.emby.hasKey) return false;
  if (problem !== "" || !emby || !emby.check.address.ok) return true;
  // 密钥不对的要重新连一次，看着没用
  if (!emby.check.key.ok) return false;
  return unseenTasks(overview, emby).length > 0 || unansweredTasks(overview, emby).length > 0 || emby.tasks.some((t) => t.mount === "missing" || t.mount === "unset");
}

/** 问了 Emby 读不读得到挂载目录，它没答上来的。写的是网址的不算：那种没法替它验，问多少遍都一样 */
export function unansweredTasks({ tasks }: SetupOverview, emby: SetupEmby | null): SetupTask[] {
  return tasks.filter((t) => !/^https?:/i.test(t.strmPrefix) && emby?.tasks.some((x) => x.id === t.id && x.mount === "unknown"));
}

/** 《iPhone 上的 Infuse》：设备和客户端名，有一个不知道就只说另一个 */
export function playerName({ client, device }: { client: string; device: string }): string {
  if (!client || !device) return client || device || "播放器";
  return `${device}${/\p{Script=Han}$/u.test(device) ? "" : " "}上的 ${client}`;
}

/**
 * 连错端口的设备。引导里正等着第一次播放，有动静的都算；体检时开着 Emby 网页的多半是在管理它，没在放片子就不算
 */
export const wrongDevices = (play: SetupPlayState | null, guiding: boolean): SetupPlayState["bypass"] =>
  (play?.bypass ?? []).filter((d) => guiding || d.playing !== "" || !/\bweb\b/i.test(d.client));

export function playStation(overview: SetupOverview, play: SetupPlayState | null, guiding: boolean): Station {
  if (play && !play.proxy && overview.tasks.some((t) => t.enable302)) return { state: "broken", summary: "播放代理没有回应" };
  const wrong = guiding ? undefined : wrongDevices(play, guiding)[0];
  if (wrong) return { state: "broken", summary: `${playerName(wrong)} 没走 ${overview.playerPort}` };
  const last = play?.last ?? (guiding ? overview.firstPlay : null);
  if (last) return { state: "ok", summary: `${last.client || last.device || "播放器"}，${last.direct ? "走直链" : "经过 Emby"}` };
  return { state: "todo", summary: guiding ? "最后放一部片试试" : "最近没有放过，放一部试试" };
}

export type Stations = Record<StationKey, Station>;

export function stationsOf(overview: SetupOverview, emby: SetupEmby | null, play: SetupPlayState | null, guiding: boolean, embyProblem = ""): Stations {
  const stations = {
    drive: driveStation(overview),
    library: libraryStation(overview, guiding),
    emby: embyStation(overview, emby, guiding, embyProblem),
    play: playStation(overview, play, guiding),
  };
  // 网盘登不上、Emby 连不上，片子就放不了：播放器那一站查出什么都不作数
  if (!guiding && (stations.drive.state === "broken" || stations.emby.state === "broken")) stations.play = { state: "todo", summary: "前面没通，先不查" };
  return stations;
}

/** 引导接下来该做哪一站：排在前面、还没通的那个。都通了是 null */
export const nextStation = (stations: Stations): StationKey | null => STATIONS.find((k) => stations[k].state !== "ok") ?? null;

/** 体检查完先展开哪一站：断在最前面的那一处；没有断的，是还没接上、或者在等人放一部片的。都通了是 null */
export const checkupFocus = (stations: Stations): StationKey | null => STATIONS.find((k) => stations[k].state === "broken") ?? nextStation(stations);

/* ------------------------------- 片库目录 ------------------------------- */

const MOVIE = /电影|movie|film|影片|蓝光|原盘|4k/i;
const TV = /剧|番|动漫|动画|综艺|纪录|tv|series|show|anime/i;
const MIXED = /影视|影音|视频|媒体|片库|media|video/i;

/** 看名字猜里面是什么；不像放片子的是 null。两样都沾的（「电影电视剧」）按混合 */
export function guessLibraryType(name: string): SetupLibraryType | null {
  const movie = MOVIE.test(name);
  const tv = TV.test(name);
  if (movie && tv) return "mixed";
  if (movie) return "movie";
  if (tv) return "tv";
  return MIXED.test(name) ? "mixed" : null;
}

const TYPE_ORDER: SetupLibraryType[] = ["movie", "tv", "mixed"];

/** 像放片子的排前面（电影、剧集、混合），别的照原来的顺序跟在后面：根目录东西多的，不用在里面找 */
export function sortDirs(names: string[]): string[] {
  const likely = TYPE_ORDER.flatMap((type) => names.filter((n) => guessLibraryType(n) === type));
  return [...likely, ...names.filter((n) => guessLibraryType(n) === null)];
}

/**
 * 第一次进来先勾上哪些：电影一个、剧集一个，都没有才勾一个混合的。像片库的全勾上的话，头一次同步要跑很久才看得到结果。
 * 同一类有好几个时挑名字最短的，多半就是总目录；「动漫」「综艺」让着「剧集」
 */
export function presetDirs(names: string[]): Map<string, SetupLibraryType> {
  const pick = (type: SetupLibraryType): string | undefined => {
    const rank = (n: string): number => (type === "tv" && !/剧|tv|series/i.test(n) ? 100 : 0) + n.length;
    return names.filter((n) => guessLibraryType(n) === type).sort((a, b) => rank(a) - rank(b))[0];
  };
  const main = (["movie", "tv"] as const).flatMap((type) => (pick(type) ? [[pick(type)!, type] as const] : []));
  const mixed = pick("mixed");
  return new Map(main.length > 0 || !mixed ? main : [[mixed, "mixed"]]);
}

export const LIBRARY_TYPE_LABEL: Record<SetupLibraryType, string> = { movie: "电影", tv: "剧集", mixed: "混合" };

/** 举一部片说明网盘上和本地各是什么 */
export function exampleFor(account: string, dir: string, type: SetupLibraryType): { remote: string; local: string } {
  const file = type === "tv" ? "繁花/Season 1/S01E01" : "沙丘 (2021)/沙丘";
  return { remote: `${dir}/${file}.mkv`, local: `data/${account}/${dir}/${file}.strm` };
}

/* ------------------------------- 账号 ------------------------------- */

const ACCOUNT_NAME: Record<DriveKind, string> = { "115": "115", quark: "夸克", openlist: "OpenList", cd2: "CloudDrive2" };

/** 新账号叫什么：按网盘起，重了往后排号。名字会变成本地目录名，不拿网盘昵称来当 */
export function newAccountName(kind: DriveKind, taken: string[]): string {
  const base = ACCOUNT_NAME[kind];
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base}-${n}`;
    if (!taken.includes(name)) return name;
  }
}

/** 换拿片子的办法时，挂载目录那一栏先填什么：OpenList 自己就能给下载地址，别的要看挂在哪 */
export function suggestedPrefix(kind: string, url?: string): string {
  return kind === "openlist" && url ? `${url.trim().replace(/\/+$/, "")}/d` : "";
}

/* ------------------------------- 播放器地址 ------------------------------- */

/** 只在容器里认得的：compose 里的服务名（叫什么的都有，没有点的都算）、Docker 的固定写法、本机。给播放器用要换成打开管理界面的那个主机 */
const insideOnly = (host: string): boolean => /^([^.:]+|host\.docker\.internal|172\.17\.0\.1|127(\.\d+){3}|\[::1\])$/i.test(host);

type Here = { protocol: string; hostname: string };

/**
 * 播放代理的地址。用 https 打开管理界面的是反代出来的域名，代理在外面是哪个地址这里不知道，回 null
 */
export const proxyAddress = (here: Here, port: number): string | null => (here.protocol === "http:" ? `http://${here.hostname}:${port}` : null);

/** 一起装的那台 Emby，和我们在同一份 compose 里，按服务名找到的 */
const bundled = (embyUrl: string): boolean => URL.canParse(embyUrl) && new URL(embyUrl).hostname === "emby";

/** 从浏览器、播放器打得开的 Emby 地址；看不出来的是 null，同上。一起装的那台知道映射成了几号端口 */
export function embyAddress(here: Here, embyUrl: string, embyPort: number | null): string | null {
  if (!URL.canParse(embyUrl)) return null;
  const url = new URL(embyUrl);
  if (!insideOnly(url.hostname)) return url.href.replace(/\/+$/, "");
  return here.protocol === "http:" ? `http://${here.hostname}:${(bundled(embyUrl) && embyPort) || url.port || 80}` : null;
}

/** 给出去的 Emby 端口是照容器里的写的，映射成别的端口就不对了 */
export const embyPortGuessed = ({ emby, embyPort }: SetupOverview): boolean =>
  URL.canParse(emby.url) && insideOnly(new URL(emby.url).hostname) && !(bundled(emby.url) && embyPort);

/** 播放器里该填的地址。有任务开着 302 的填播放代理的；一个都没开的，从代理绕一道没有好处，填 Emby 自己的 */
export const playerAddress = (here: Here, overview: SetupOverview): string | null =>
  overview.tasks.some((t) => t.enable302) ? proxyAddress(here, overview.playerPort) : embyAddress(here, overview.emby.url, overview.embyPort);

/** 从 localhost 打开管理界面的，给出来的地址只有这台电脑自己连得上。回要换掉的主机名，不用换的是 null */
export function loopbackHost(address: string): string | null {
  const { hostname } = new URL(address);
  return /^(localhost|127(\.\d+){3}|\[::1\])$/i.test(hostname) ? hostname : null;
}

/** 在浏览器里直接打开某一部的页面 */
export const itemPage = (server: string, item: { id: string; serverId: string }): string =>
  `${server}/web/index.html#!/item?id=${encodeURIComponent(item.id)}&serverId=${encodeURIComponent(item.serverId)}`;
