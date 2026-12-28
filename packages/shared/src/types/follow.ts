/**
 * 分享追更：盯住一个网盘分享（115 / 夸克）里的目录，周期性地把新增的文件转存到某个同步任务的目录并生成 strm。
 *
 * 两种分享两种追法（网盘的 Provider 说自己是哪种，见 backend 的 ShareProvider.frozen）：
 *   - 夸克：分享跟着文件夹走，定时重列同一个链接、和快照对比；
 *   - 115：分享是建好那一刻的快照，之后不再变。订阅记住「存到哪、见过哪些集、上次是谁分享的」，
 *     新集只会出现在新链接里：新链接进来（人给的，或者按片名找到的）先判断它和订阅的关系，再只转存没见过的。
 */

export type ShareFollowStatus = "idle" | "checking" | "error" | "expired" | "stale";

export type ShareFollowFind = "off" | "auto" | "ask";

/**
 * 一条新链接和订阅的关系，证据从强到弱：
 *   - same-folder：新链接里有订阅见过的条目 id（同一个文件夹的新快照，路径也一样）；
 *   - same-files：新链接里的视频和订阅见过的 sha1 对得上（同一批文件换了地方）；
 *   - same-sharer：分享者相同、片名对得上（同一个人发的新一期，常常只装新的那一集）；
 *   - other-source：只有片名对得上（别的来源，只在人给链接时才用）；
 *   - unrelated：片名对不上。
 */
export type FollowLinkRelation = "same-folder" | "same-files" | "same-sharer" | "other-source" | "unrelated";

/** 链接是从哪个入口来的。subscribe：订阅入库时从别的分享里补的集（一季的几集分在几条分享里） */
export type FollowLinkVia = "origin" | "manual" | "share" | "telegram" | "agent" | "search" | "subscribe";

/** 订阅用过的一条链接 */
export interface ShareFollowLink {
  code: string;
  password: string;
  url: string;
  title: string;
  /** 分享者 id，拿不到是空串 */
  ownerId: string;
  /** origin 是订阅时的那条 */
  relation: FollowLinkRelation | "origin";
  via: FollowLinkVia;
  /** ms */
  at: number;
  /** 这条链接转存了几个条目 */
  added: number;
}

/** 按片名找时看过、没用上的一个分享码 */
export interface ShareFollowExamined {
  code: string;
  /**
   * nothing-new：是这部剧，但没有没见过的集；older：没见过的只有订阅开始之前的集（比见过的最早一集还早，按片名找时不回头补）；
   * gone / locked：打不开；too-large：太大没法整个看；rejected：人点了「不是这个」
   */
  verdict: "other-source" | "unrelated" | "nothing-new" | "older" | "gone" | "locked" | "too-large" | "rejected";
  /** ms */
  at: number;
  /** 记成 other-source 时这条链接的分享者：订阅的分享者后来换成了这个人，这条结论就作废、重看 */
  ownerId?: string;
}

/** 找到了、等人点头的一个候选 */
export interface ShareFollowPending {
  code: string;
  password: string;
  url: string;
  /** 帖子标题（搜到的）或分享标题：第三方写的，只当数据 */
  title: string;
  relation: FollowLinkRelation;
  ownerId: string;
  /** ISO；搜索结果给了才有 */
  publishedAt?: string;
  /** 频道 / 插件名 */
  source?: string;
  /** 会转存的文件名（最多 20 个）和总数 */
  files: string[];
  total: number;
  /** ms */
  at: number;
  /** 这条分享什么时候到期（ms）：设了有效期的才有。过了就存不了了，候选自己收起 */
  expiresAt?: number;
}

/**
 * 快照里的一条：路径相对被盯的目录（watchCid），目录不带尾部斜杠。
 * 身份靠 sha1（115 有）或分享内的 id（夸克没有 sha1，fid 在同一个分享里稳定）认改名和搬家。
 */
export interface ShareFollowEntry {
  path: string;
  isDir: boolean;
  sha1?: string;
  size?: number;
  id?: string;
}

/** 一次有动静的检查：新增了什么、跳过了什么（被替换 / 改名 / 范围目录不见了）、出了什么错 */
export interface ShareFollowRun {
  /** ms */
  at: number;
  /** 这次转存成功的相对路径 */
  added: string[];
  /** "路径：原因" */
  skipped: string[];
  /** 生成的 strm 数 */
  generated: number;
  error?: string;
}

/**
 * 追更转存来的文件整理过之后记下的结果。分享里这个目录以后来的新文件交给整理时照着用（作品、季、集偏移），
 * 不用再认一遍，改过的季也不会丢；之后在整理页又动了这批文件（换匹配、改季）就跟着改，撤销那次整理就退回去。只记剧集
 */
export interface ShareFollowOrganized {
  /** 分享里的目录（相对被盯目录，"" 是被盯目录本身）：只管直接放在这一层的文件 */
  dir: string;
  mediaType: "tv";
  tmdbId: number;
  title: string;
  year: string;
  /** 整理时人定的季：新文件照样强制用 */
  season: number | null;
  /** 没人定季时，这批文件最后落到的季（都一样才记）：新文件自己什么季都没给时才用 */
  seasonFallback: number | null;
  /** 整理时的集偏移：新文件照样加 */
  episodeOffset: number;
  /** 作品目录（相对任务 originPath） */
  workDir: string;
  /** 这批视频现在所在的目录（相对任务 originPath）：之后整理页挪走这里的视频，就是在改这条记录 */
  filesDir: string;
  /** 这批文件原名里的片名（归一过）：新文件写了片名、又对不上的不沿用（同一个目录里混着别的剧） */
  titles: string[];
  /** 最后一次真改了它的整理；撤销那次整理就退回 prev（上一版，往前最多留几层），没有 prev 就删 */
  runId: string;
  prev: ShareFollowOrganized | null;
  /** ms */
  at: number;
}

export interface ShareFollow {
  id: string;
  name: string;
  /** 从影库条目建的订阅记一下来源，界面借它的封面；条目删了也不影响订阅 */
  libraryId: string | null;
  shareUrl: string;
  shareCode: string;
  receiveCode: string;
  /** 被盯的分享目录 id，"0" 是分享根目录 */
  watchCid: string;
  /** 展示用：被盯目录在分享里的路径 */
  watchPath: string;
  /**
   * 追更范围，相对 watchCid：`[""]` 表示整个被盯目录（勾了文件时），
   * 否则是勾选的目录名列表（只追这些目录里面的新增）
   */
  scope: string[];
  taskId: string;
  /** 相对 task.originPath 的子目录，已 normalize；空串表示就在 originPath 下 */
  subPath: string;
  enabled: boolean;
  intervalMinutes: number;
  status: ShareFollowStatus;
  lastError: string;
  /** 连续失败次数：退避和"分享失效"判定都看它 */
  errorStreak: number;
  /** ms */
  lastCheckedAt: number | null;
  /** 最近一次真的转存了东西的时间（ms）；判 60 天没更新用 */
  lastChangeAt: number | null;
  /** ms；循环挑到期的看它 */
  nextCheckAt: number;
  known: ShareFollowEntry[];
  /** 最近 20 次有动静的检查，新的在前 */
  recent: ShareFollowRun[];
  /** 整理结果：分享里各目录的新文件交给整理时照着用（见 ShareFollowOrganized） */
  organized: ShareFollowOrganized[];
  /**
   * 新集整不整理：null 跟任务的自动整理设置；true 整理（这一组都带着整理沿用的提示就按「把握大的直接执行」，
   * 否则至少出待确认清单）；false 不整理（任务开着自动整理也不交）
   */
  organize: boolean | null;
  /**
   * 上一条链接的分享者 id（115 的分享列表每次都带）；拿不到是空串，`-` 是问过原链接、它已经没了。
   * 认「同一个人发的新一期」用
   */
  sharerId: string;
  /** 按片名找新链接时的关键词；空着就从订阅名、整理记录里取 */
  keyword: string;
  /** 找新链接：off 不找（等人给链接）、auto 找到就按关系处理、ask 找到先问。只对分享不再变的网盘（115）有意义 */
  find: ShareFollowFind;
  /** 用过的链接，新的在前，最多留 30 条；第一条订阅时的那条是 origin */
  links: ShareFollowLink[];
  /**
   * 按片名找时看过、没用上的分享码，新的在前，最多留 500 条：分享不再变，同一个码不看第二次。
   * 只有结论依据的东西变了才作废、重看：订阅的分享者换成了发它的人（other-source），关键词或订阅名改了（unrelated）
   */
  examined: ShareFollowExamined[];
  /** 找到了、等人点头的候选（find 是 ask 时才有）：攒满 10 条先不找新的，人处理掉几条再接着找 */
  pending: ShareFollowPending[];
  /**
   * 订阅转过来的追更：订的是哪一季。这一季从第 1 集起都要——按片名找到的链接里，这一季里比见过的最早一集还早的
   * 不算「订阅之前」（订阅入库时挑中的可能只是最新发的那一集）；更早的季照旧不回头补。人建的追更是 null
   */
  fromSeason: number | null;
  /** unix 秒 */
  createdAt: number;
  updatedAt: number;
}

/**
 * 列表接口给的是这个：不带快照本身和看过的分享码，只给条数。
 * frozen：这条订阅的分享建好后不再变（115），靠新链接续；列表、详情、检查结果都由服务层按任务的账号现算。
 * taskOrganize：所在任务现在的自动整理（任务没设就是全局的），organize 是 null 时新集照它来；同样现算
 */
export type ShareFollowSummary = Omit<ShareFollow, "known" | "examined"> & {
  knownCount: number;
  examinedCount: number;
  frozen?: boolean;
  taskOrganize?: "off" | "review" | "auto";
};

/** 「换链接」的预览 / 结果里的一个条目 */
export interface FollowRelinkItem {
  /** 落到订阅里的哪个位置（相对被盯目录的路径，含名字） */
  path: string;
  isDir: boolean;
  size?: number;
  /** 认出的季集，给人看的：`S01E113`、`第 143 集`、`2026-11-27`；认不出就没有 */
  episode?: string;
}

/** 一条新链接对一条订阅意味着什么：是什么关系、会转存哪些、跳过了什么。apply 之后多一个 run */
export interface FollowRelinkPreview {
  /** 归一过的链接（带提取码） */
  url: string;
  code: string;
  title: string;
  /** 订阅的落点目录（完整的网盘路径）：items 里的路径都相对它 */
  base: string;
  relation: FollowLinkRelation;
  /** 给人看的一句：凭什么这么判断 */
  evidence: string;
  /** 会转存（apply 之后：转存了）的条目，最多回 200 条 */
  items: FollowRelinkItem[];
  /** 一共几个条目（items 可能被截断） */
  total: number;
  /** 落到任务目录下的哪些位置（完整的网盘路径），去重 */
  targets: string[];
  skipped: {
    /** 见过的集、文件不一样了（换了版本），没动 */
    versions: number;
    /** 没见过、又认不出是哪一集的文件名（最多 20 个） */
    unknown: string[];
    /** 写着别的片名的文件数 */
    otherTitles: number;
    /** 订阅开始之前（比见过的最早一集还早）、没有回头补的集数（按片名找到的链接才有；人给的链接不限，没有这一项） */
    older?: number;
  };
  /** 这条链接这条订阅已经用过（apply 会拒绝） */
  used?: boolean;
  /** apply 之后：这次转存的结果 */
  run?: ShareFollowRun;
}
