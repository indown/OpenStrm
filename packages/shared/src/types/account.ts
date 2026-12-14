export interface Account115 {
  accountType: "115";
  name: string;
  cookie: string;
}

export interface AccountOpenlist {
  accountType: "openlist";
  name: string;
  account: string;
  password: string;
  url: string;
  /** 登录换来的令牌和过期时间（unix 秒），由同步任务写回 */
  token?: string;
  expiresAt?: number;
}

/** 夸克网盘，Cookie 模式（同 OpenList 的 Quark 驱动）；服务端轮换的 __puus 会由客户端写回这里 */
export interface AccountQuark {
  accountType: "quark";
  name: string;
  cookie: string;
}

/**
 * CloudDrive2（CD2）：gRPC 地址 + API 令牌（推荐）或用户名口令。和 OpenList 账号一样能建同步任务、浏览目录、整理；
 * 设置页「网盘挂载」里 CloudDrive2 那块选中的那个账号还负责目录缓存刷新和复制引擎
 */
export interface AccountCd2 {
  accountType: "cd2";
  name: string;
  /** 如 http://192.168.1.10:19798（和 CD2 网页同一个端口） */
  url: string;
  /** CD2 设置页生成的 API 令牌；开了两步验证的账号只能用它 */
  apiToken?: string;
  /** 没有令牌就用登录 CD2 的用户名和口令换 */
  username?: string;
  password?: string;
}

export type AccountInfo = Account115 | AccountOpenlist | AccountQuark | AccountCd2;

/* ------------------------------- 账号状态 ------------------------------- */

/** 在哪撞上的：同步任务 / 网盘监控 / 追更 / 收藏夹 / 元数据上传 / 账户页的「检测」 */
export type AccountHealthArea = "task" | "monitor" | "follow" | "library" | "upload" | "check" | "subscribe";

/** 一处撞上的账号问题。同一个 area 只留最近的一条，那一处又访问成功了就清掉 */
export interface AccountHealthEntry {
  area: AccountHealthArea;
  /** auth = 登录失效（cookie / 密码 / 令牌），blocked = 被网盘风控 */
  issue: "auth" | "blocked";
  /** 那一处的具体对象：任务的「源 → 目标」、追更订阅名；没有就只看 area */
  source?: string;
  /** 网盘回的原话（截断过） */
  message: string;
  /** 这一处第一次 / 最近一次撞上的时间（毫秒） */
  since: number;
  at: number;
  /**
   * 撞在这一处的哪一步（追更：list 列分享 / receive 转存）。给了的话，只有同一步又成了才清：
   * 列分享不一定要登录态，不能拿它把转存撞上的失效抹掉。界面不显示
   */
  step?: string;
}

/**
 * 账号现在的状态：auth / blocked 看 entries（有 auth 就算登录失效）；ok = 没有失效记录、而且这次启动以来访问成功过；
 * unknown = 什么都不知道（重启后还没用到这个账号）
 */
export interface AccountHealth {
  status: "ok" | "unknown" | "auth" | "blocked";
  /** 最近撞上的在前 */
  entries: AccountHealthEntry[];
  /** 最近一次访问成功的时间（毫秒）和在哪。只在后端内存里，重启后要等下一次访问 */
  okAt?: number;
  okArea?: AccountHealthArea;
}

/** GET /api/account 的一项：掩码后的账号加上状态 */
export type AccountListItem = AccountInfo & { health: AccountHealth };

/** GET /api/account/health 的一项：只有有问题的账号，不带凭据 */
export interface AccountHealthItem {
  name: string;
  accountType: AccountInfo["accountType"];
  health: AccountHealth;
}

/**
 * POST /api/account/check：用存着的凭据真访问一次网盘。检测本身做成了就回 200，账号不行也是 ok: false 的正常结果；
 * issue 为 null 是网络这类不算账号的问题（不记进状态）
 */
export type AccountCheckResult =
  | { ok: true; health: AccountHealth }
  | { ok: false; issue: "auth" | "blocked" | null; message: string; health: AccountHealth };

/* ------------------------------- 115 扫码登录 ------------------------------- */

/**
 * 扫码时选的登录端。115 每个端同时只能有一个会话，再登一次就把前一个顶下线，
 * 所以默认给用户不常用的小程序端；网页（A1）不提供，那种 cookie 跑不了任务；桌面端 115 已停用。
 */
export type Qrcode115App = "alipaymini" | "wechatmini" | "tv" | "android" | "ios";

/** 生成的二维码：image 是 data URL，直接塞进 img；expiresAt 是服务端会话的到期时间（毫秒） */
export interface Qrcode115Start {
  uid: string;
  image: string;
  expiresAt: number;
}

/** 扫码状态；confirmed 那一次带 cookie，而且只给这一次 */
export type Qrcode115Status =
  | { status: "waiting" | "scanned" | "expired" | "cancelled" }
  | { status: "confirmed"; cookie: string; userName?: string };
