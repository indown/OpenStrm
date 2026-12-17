/**
 * 首次使用引导和播放体检：同一页、同一套检查，网盘 → 片库目录 → Emby → 播放器四站。
 * 走到哪都从实际数据推，不存「第几步」。设计在 .claude/plans/onboarding.md「第二步的交互设计」
 */
import type { AccountHealth, AccountInfo } from "./account.js";
import type { EmbyCheckResult } from "./emby.js";

/** none：老库升级上来的，不给看引导；open：新装的还没走完；skipped：先不接，进了管理界面；done：播出来过了 */
export type SetupGuide = "none" | "open" | "skipped" | "done";

export type SetupLibraryType = "movie" | "tv" | "mixed";

/** 引导里建的一个目录、或者已有的一个任务，同步到哪了 */
export interface SetupTask {
  id: string;
  account: string;
  accountType: string;
  originPath: string;
  targetPath: string;
  strmPrefix: string;
  enable302: boolean;
  libraryType: SetupLibraryType;
  /** never：还没跑过；queued：排着队；idle：跑了，没有要处理的文件 */
  state: "never" | "queued" | "running" | "ok" | "idle" | "failed";
  done: number;
  total: number;
  /** 失败的原因；跑完了但有话要说（远端是空的）；running 时是在跑的不是同步（在改写 strm） */
  message: string;
  /** 用户说了它的媒体库自己去 Emby 里建，不再问 */
  ownLibrary: boolean;
}

/** 一次播放 */
export interface SetupPlay {
  at: number;
  client: string;
  device: string;
  item: string;
  /** true：302 到直链，不经过这台机器；false：Emby 中转或转码 */
  direct: boolean;
}

export interface SetupOverview {
  guide: SetupGuide;
  /** 引导期间第一次播成；老库没有 */
  firstPlay: SetupPlay | null;
  /** url：OpenList / CloudDrive2 账号自己的地址，别的是空串 */
  accounts: Array<{ name: string; accountType: AccountInfo["accountType"]; url: string; status: AccountHealth["status"]; message: string }>;
  tasks: SetupTask[];
  emby: { url: string; hasKey: boolean };
  /** strm 目录在宿主机上的路径，给媒体服务器的 compose 那一行用；看不出来是空串 */
  hostDir: string;
  /** 播放代理的 8091 在宿主机上是几号端口：给播放器的地址按它写 */
  playerPort: number;
  /** 一起装的那台 Emby 在宿主机上是几号端口；不是一起装的是 null */
  embyPort: number | null;
}

/**
 * Emby 怎么拿到片子，决定 strm 里写什么。
 * direct：播放器直接从网盘取，不用挂载，前缀自动生成（只有 115 给得了直链）。
 * path：prefix 是网盘在 Emby 那台机器上的挂载目录，或者 OpenList 的 /d/ 地址，空串是还不知道、连上 Emby 再找；
 * enable302 是播放时还走不走直链（只有 115）
 */
export type SetupSource = { mode: "direct" } | { mode: "path"; prefix: string; enable302: boolean };

export interface SetupLibraryInput {
  account: string;
  dirs: Array<{ path: string; libraryType: SetupLibraryType }>;
  source: SetupSource;
}

/** 连 Emby：拿管理员账号登录一次换密钥，或者直接给密钥。fresh：这台是全新的，先照着填的建好管理员 */
export type SetupEmbyInput = { url: string; username: string; password: string; fresh?: boolean } | { url: string; apiKey: string };

/**
 * strm 里写的网盘路径 Emby 读不读得到。direct：直接从网盘播，本来就不用它读；unset：还没填挂载目录；
 * unknown：没法替 Emby 验（写的是 http 地址，Emby 还没连上），或者问了它没答上来
 */
export type SetupMount = "direct" | "ok" | "missing" | "unset" | "unknown";

export interface SetupEmbyTask {
  id: string;
  /** 这个任务的本地目录在 Emby 里的路径；看不到是空串 */
  dir: string;
  /** 已经收着这个目录的媒体库；没有是空串 */
  library: string;
  mount: SetupMount;
}

export interface SetupEmby {
  check: EmbyCheckResult;
  /** strm 目录在 Emby 里的路径；看不到是空串。只挂了其中几个任务的目录时是找到的第一个，各任务的看 tasks */
  dir: string;
  tasks: SetupEmbyTask[];
  /** 有任务的挂载目录读不到、或者还没填时：Emby 现在有哪些挂载点。页面看它变了没有，变了就再去找一遍网盘挂在哪 */
  mountPoints: string[];
}

export interface SetupPlayState {
  /** 播放代理有没有回应 */
  proxy: boolean;
  /** 最近一次播放；从来没有是 null */
  last: SetupPlay | null;
  /** 连着 Emby、却没从播放代理走过的设备。playing 是它在放的片子，没在放是空串 */
  bypass: Array<{ client: string; device: string; playing: string }>;
  /** 媒体库里已经有几部（集） */
  items: number;
  /** 能直接打开试放的一部 */
  sample: { id: string; name: string; serverId: string } | null;
}
