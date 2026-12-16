/**
 * 网盘 Provider：同步任务、目录浏览、直链、分享转存、追更、变更监控都只认这组接口，
 * 具体网盘（115 / 夸克 / OpenList / CloudDrive2）各自实现一份放在 providers/ 下，registry 按账号类型分派。
 * 加一种网盘 = 写一个 Provider + 在 registry 登记；功能代码里不该再出现 `accountType === "..."`。
 *
 * 约定：
 *   - id 一律是字符串（115 的 id 超过 JS 安全整数）；根目录 id 见 provider.rootId。
 *   - 路径用 `/` 分段、不带尾斜杠；有没有前导 `/` 都认。
 *   - 找不到就返回 null 或抛 RemoteDirNotFoundError，绝不返回 "0" 之类的假 id（115 getid 对不存在的路径回 0）。
 *   - 账号级问题（cookie 失效、被风控、分享没了）由 classifyError 归类，功能代码不再用正则认各家的中文。
 */
import type { AccountInfo, LifePullMode, TaskDefinition } from "@openstrm/shared";
import { PermanentError } from "../../lib/errors.js";

export type DriveKind = AccountInfo["accountType"];

/**
 * 挂载层账号（OpenList / CloudDrive2）：把别的网盘挂在自己下面，不是网盘本身。转存、追更、云下载、监控都不会往它的任务里落新文件，
 * 挂载映射里也没有它自己的一行。前端 apps/frontend/src/lib/drive.ts 有一份同样的判断，加类型时两边一起动
 */
export const isMountLayerKind = (kind: string | undefined): boolean => kind === "openlist" || kind === "cd2";

/** 目录里的一项 */
export interface DriveEntry {
  id: string;
  name: string;
  isDir: boolean;
  size?: number;
  /** 内容哈希（115 sha1）；夸克没有 */
  hash?: string;
  /** 取直链时能省一次查询的凭据：115 pick_code，夸克 fid */
  token?: string;
  /** 毫秒 */
  modifiedAt?: number;
  /**
   * 内容最后一次变的时间（毫秒）。115 填 tp（上传时间）：文件不能原地改，内容变了就是新传一份；改名、移动刷新的是 te / tu，
   * tp 不变（2026-12-11 真机，drive-notes）。不复用 modifiedAt：对 115 来说它该是 te，而且清理归档弹框把它当修改时间显示。
   * 元数据双向同步「两边都变了比时间」时用；没填的网盘退回 modifiedAt
   */
  contentAt?: number;
  /** 目录的直接子项数（夸克 include_items）；别家不填 */
  items?: number;
}

/** listMetaFiles 给的一项：相对列的那个目录的路径 + 双向同步比对要用的元数据 */
export interface MetaFileEntry {
  path: string;
  id: string;
  size: number;
  /** 内容哈希（115 sha1，大写十六进制）；没有的网盘不填 */
  hash?: string;
  /** 见 DriveEntry.contentAt */
  contentAt?: number;
}

export interface ListMetaOptions extends ReadOptions {
  /**
   * 调用方手里的路径清单（同一轮的 listSubtree）。115 的搜索结果只有父目录 id，靠路径缓存还原成路径；
   * 还原出来不在清单里的，多半是缓存旧了，绕开缓存重新还原一次
   */
  knownPaths?: ReadonlySet<string>;
}

/** upload 的来源：本地文件 */
export interface UploadSource {
  /** 本地绝对路径 */
  path: string;
  size: number;
}

export interface DriveNode {
  id: string;
  isDir: boolean;
}

export interface DriveLink {
  url: string;
  /** 取文件时必须一起带的头（夸克直链和 cookie / UA 绑定） */
  headers?: Record<string, string>;
}

/** walkSubtree 给的一项：相对根的路径 + 元数据，快照对比用 */
export interface SubtreeEntry {
  path: string;
  id: string;
  isDir: boolean;
  size?: number;
  modifiedAt?: number;
  /** 见 DriveEntry.contentAt */
  contentAt?: number;
  /** 目录的直接子项数（夸克 include_items）；别家不填 */
  items?: number;
}

/**
 * 目录的指纹：夸克上直接子项新增 / 移入 / 改名会刷新目录的 updated_at（modifiedAt），删除 / 移出不刷新但子项数会变。
 * 两样合起来和上次一样，就说明这个目录的直接子项没变（刷新后约 5.5 秒内的改名会被节流吞掉，快照源另有兜底）
 */
export interface DirFingerprint {
  id: string;
  modifiedAt: number;
  items: number;
}

/** 读操作的附加选项。background：网盘监控这类后台轮询发的请求，走账号的 life 通道，不占界面和同步用的 normal 并发 */
export interface ReadOptions {
  signal?: AbortSignal;
  background?: boolean;
}

export type AccountIssue = "auth" | "blocked" | "gone";

export interface DriveCapabilities {
  share: boolean;
  changes: boolean;
  /** 能改名 / 移动 / 建目录：整理功能只对有这项能力的网盘开放 */
  write: boolean;
}

/** 写操作的对象：id + 当前绝对路径（带前导 /）。路径给各家维护自己的缓存用（115 的 path_cache、夸克的路径缓存） */
export interface WriteNode {
  id: string;
  path: string;
  isDir: boolean;
}

/**
 * 网盘写操作（整理用）。约定：
 *   - 改名 / 移动 / 建目录 / 删空目录；删文件只在用户对某个冲突明确选了删除 / 覆盖时才会调 remove，整理自己永远不删。
 *   - 返回改动后的 id：115 / 夸克的 id 不变，OpenList / CD2 的 id 就是路径（provider.pathIds），改名 / 移动后会变。
 *   - 各家自己更新缓存（115 的 path_cache 让监控之后还能认出旧路径）。
 */
export interface DriveWriteOps {
  mkdir(parent: { id: string; path: string }, name: string, signal?: AbortSignal): Promise<DriveNode>;
  rename(node: WriteNode, newName: string, signal?: AbortSignal): Promise<{ id: string }>;
  /** 批量改名（115 一次一批）；没实现就逐个 rename */
  renameMany?(items: Array<{ node: WriteNode; newName: string }>, signal?: AbortSignal): Promise<Array<{ id: string }>>;
  /**
   * 挪到另一个目录，名字不变；返回挪动后的 id，顺序同入参。
   * 一批里只成了一部分、而且说得清是哪些的（CD2 撞名的原地不动、别的照挪），抛 PartialMoveError 带上已经挪过去的那些
   */
  move(nodes: WriteNode[], to: { id: string; path: string }, signal?: AbortSignal): Promise<Array<{ id: string }>>;
  /** 目录空了才删；非空返回 false */
  rmdirIfEmpty(node: WriteNode, signal?: AbortSignal): Promise<boolean>;
  /**
   * 删掉一个文件：只有用户在整理的冲突上选了「删掉这一份」/「覆盖」才调。
   * 115 / 夸克进回收站，OpenList / CD2 看背后那家网盘（本地存储是直接删）
   */
  remove(node: WriteNode, signal?: AbortSignal): Promise<void>;
  /**
   * 把一个本地文件传到 parent 下，叫 name；回网盘上存下来的这一项。只有元数据双向同步用，实现了的网盘才给选双向同步。
   *   - 回的 name 是网盘上真存下来的名字：115 会把扩展名改成小写（X.JPG → X.jpg，2026-12-11 真机）。
   *   - 同名文件已经在了各家不一样（115 两份并存），调用方负责先查、要替换就先删，这里不管。
   */
  upload?(parent: { id: string; path: string }, name: string, source: UploadSource, signal?: AbortSignal): Promise<DriveEntry>;
}

export interface DriveProvider {
  readonly kind: DriveKind;
  readonly account: AccountInfo;
  readonly capabilities: DriveCapabilities;
  /** 根目录 id：115 / 夸克是 "0"，OpenList / CD2 是 "/" */
  readonly rootId: string;
  /** id 就是路径（OpenList / CD2）：改名 / 移动后 id 跟着变，「id 不一样」不能当成「换了一个文件」 */
  readonly pathIds: boolean;
  resolvePath(path: string, signal?: AbortSignal): Promise<DriveNode | null>;
  /**
   * fresh：绕过网盘客户端自己的目录缓存（115 进程内缓存 5 分钟），整理动手前看目标目录有没有同名文件时用。
   * background：后台监控发的（夸克走 life 通道）；别家忽略
   */
  listDir(id: string, signal?: AbortSignal, opts?: { fresh?: boolean; background?: boolean }): Promise<DriveEntry[]>;
  /**
   * 子树里的文件 + 没有文件的顶层空目录，相对 path（同步任务对照、重生成、转存后建 strm 都用它）。
   * 目录不存在抛 RemoteDirNotFoundError。已知目录 id 时传 id 省一次解析。
   */
  listSubtree(path: string, opts?: { id?: string; signal?: AbortSignal }): Promise<string[]>;
  /** 子树里的每一个节点（目录也在）及其元数据；只有能做快照监控的网盘实现 */
  walkSubtree?(path: string, opts?: { id?: string } & ReadOptions): Promise<SubtreeEntry[]>;
  /**
   * 子树里扩展名在 exts 里的文件（exts 小写带点）：元数据双向同步比对用。路径相对 path，暂存区（归档 / 重复文件）里的不回。
   * 目录不存在抛 RemoteDirNotFoundError。115 按后缀递归搜索（一次一个后缀，不分大小写）
   */
  listMetaFiles?(path: string, exts: readonly string[], opts?: ListMetaOptions): Promise<MetaFileEntry[]>;
  /**
   * 按绝对路径批量取目录的指纹（夸克 path_list，一次 50 个，这里内部分批）。只回找得到的目录，键是传进来的路径；
   * 文件、不存在的路径不回。只有能做指纹增量监控的网盘实现，没有它快照源每轮整棵列
   */
  dirFingerprints?(paths: string[], opts?: ReadOptions): Promise<Map<string, DirFingerprint>>;
  downloadLink(path: string, opts?: { token?: string; signal?: AbortSignal }): Promise<DriveLink>;
  classifyError(err: unknown): AccountIssue | null;
  /**
   * 账户页的「检测」：发一次最便宜的、要登录态的请求，确认凭据还能用；失败原样抛（classifyError 认）。
   * 不能落在本地缓存上（不然刚换的凭据碰都没碰网盘就「通过」），也别让挂载层刷新（OpenList 的 refresh 要写权限，
   * 只读账号会被当成登录失效）。没实现的由调用方列一下根目录（listDir(rootId)，不带 fresh）
   */
  probe?(signal?: AbortSignal): Promise<void>;
  /** 列过某个目录后把结果告诉网盘（115 借它维护 id → 路径缓存，变更监控靠它找移动前的旧路径）；别家不用实现 */
  rememberListing?(dirPath: string, entries: DriveEntry[]): void;
  /** 给界面看的提示：校验页那句「115 目录信息有几分钟缓存」 */
  readonly notes?: { verify?: string };
  readonly share?: ShareProvider;
  readonly changes?: ChangeSource;
  readonly write?: DriveWriteOps;
}

/* ------------------------------- 分享 ------------------------------- */

export interface ShareRef {
  kind: DriveKind;
  /** 115 share_code / 夸克 pwd_id */
  code: string;
  /** 提取码，没有就是空串 */
  password: string;
  /** 原始链接（没有就按 code 拼一个） */
  url: string;
}

export interface ShareEntry {
  id: string;
  name: string;
  isDir: boolean;
  size?: number;
  hash?: string;
  /** 转存凭据：夸克 share_fid_token；115 没有 */
  token?: string;
  modifiedAt?: number;
}

export interface ShareSession {
  ref: ShareRef;
  /** 夸克 stoken；115 没有 */
  token?: string;
}

export interface ShareInfo {
  title: string;
  fileCount?: number;
}

export interface ReceiveItem {
  id: string;
  token?: string;
  /**
   * 条目所在的目录。夸克的 share_fid_token 跟着会话（stoken）走，stoken 缓存半小时：影库里记下的、弹框开了很久的
   * token 已经不是这次会话的了。给了这个，夸克就在这次会话里把那一层重新列一遍换新的
   */
  parentId?: string;
}

export interface ReceiveResult {
  /** 转存进网盘后的顶层 id：夸克 save_as_top_fids；115 没有 */
  topIds?: string[];
}

/** 服务端「相对上次转存有没有新增」的信号：none = 明确没有；some = 有；unknown = 认不出（这个账号没转存过、接口不通） */
export type ShareUpdateSignal = "none" | "some" | "unknown";

/** 夸克才有：追更先问一句，明确没更新就不用整棵列目录（services/follow/service.ts 只信有限次） */
export interface ShareUpdates {
  check(session: ShareSession, signal?: AbortSignal): Promise<ShareUpdateSignal>;
}

export interface ShareListPage {
  entries: ShareEntry[];
  /** 没有就是列完了 */
  next?: string;
  total?: number;
  /** 分享的标题：顺路拿得到才给（夸克在 stoken 里，115 在同一个响应里），拿不到的调用方再调 info */
  title?: string;
  /** 分享者的 id：顺路拿得到才给（115 的每个列表响应都带）。同一个人的几次分享一致，追更靠它认「同一个人发的新一期」 */
  ownerId?: string;
  /** 分享是什么时候建的（ms）：顺路拿得到才给 */
  createdAt?: number;
  /**
   * 这个分享还列得出来、但已经存不了了：原因的原话（115 过了有效期的分享照样能列，转存才被拒；2026-11-29 真机，见 drive-notes）。
   * 能存的不带这一项。要转存、要拿它续追更的地方先看它
   */
  forbidden?: string;
  /** 分享什么时候到期（ms）：设了有效期的才有 */
  expiresAt?: number;
}

export interface ShareProvider {
  /**
   * 分享建好之后内容不再变（115：分享是那一刻的快照，之后往文件夹里加的文件不会出现在这个链接里；
   * 2026-11-27 真机核实，见 .claude/plans/drive-notes.md）。追更对这种分享不定时重列，新集靠新链接续
   */
  readonly frozen?: boolean;
  /** 只认自家的链接；认不出返回 null，registry 据此挑账号 */
  parseLink(text: string): ShareRef | null;
  /** 夸克换 stoken（按 pwd_id + 提取码缓存）；115 空操作 */
  open(ref: ShareRef, signal?: AbortSignal): Promise<ShareSession>;
  info(session: ShareSession, signal?: AbortSignal): Promise<ShareInfo>;
  /** 翻页游标不透明：115 是 offset，夸克是页码。limit 只是上限建议，各家按自己的页大小来 */
  list(session: ShareSession, dirId: string, cursor?: string, opts?: { limit?: number; signal?: AbortSignal }): Promise<ShareListPage>;
  /** 按分享内路径逐级找（影库条目转存用）；空路径返回 null（就是根） */
  resolvePath(session: ShareSession, path: string, signal?: AbortSignal): Promise<ShareEntry | null>;
  /** 转存到我的网盘目录，阻塞到完成 */
  receive(session: ShareSession, items: ReceiveItem[], toDirId: string, signal?: AbortSignal): Promise<ReceiveResult>;
  /** 分享内文件的直链；只有 115 有 */
  downloadUrl?(session: ShareSession, fileId: string): Promise<string>;
  readonly updates?: ShareUpdates;
}

/* ------------------------------- 变更监控 ------------------------------- */

export type ChangeKind = "create" | "remove" | "move" | "rename" | "folder";

export interface ChangeEvent {
  /** 全局唯一：115 用事件 id，夸克合成 `q:<账号>:<扫描时间>:<kind>:<fid>` */
  id: string;
  kind: ChangeKind;
  /** 网盘绝对路径（新路径），带前导 / */
  path: string;
  /** move / rename 的旧路径；不知道就是 null，处理时退化成新增 */
  oldPath: string | null;
  isDir: boolean;
  nodeId: string;
  size?: number;
  hash?: string;
  /** 取直链用的凭据：115 pick_code，夸克 fid */
  token?: string;
  /** unix 秒 */
  at: number;
  /** 来源没法把它变成完整事件（115 的父目录解析不出来之类）：监控只记一笔 skipped，不处理 */
  problem?: string;
  /** 只有删除事件带：删的是同名几份里的一份（115 允许并存），这个路径上还有别的。目录照样变了，本地不动 */
  twinRemains?: boolean;
  /** 来源自己的事件类型码（115 的 behavior type），只用于展示 */
  rawType?: number;
}

export interface ChangeCursor {
  time: number;
  id: string;
}

export type ChangeLog = (level: "info" | "warn" | "error" | "debug", msg: string) => void;

export interface PrepareResult {
  ok: boolean;
  message: string;
  /** 值得告警的原因（cookie 失效 / 风控）；没有就不发通知 */
  reason?: string;
  /** 来源用网盘自己的规则认出的问题；不给就由通知那边从 reason 文案猜 */
  issue?: AccountIssue | null;
}

export interface ProbeResult {
  ok: boolean;
  message: string;
  events?: Array<{ id: string; kind: string; name: string; at: number }>;
}

export interface PullOptions {
  tasks: TaskDefinition[];
  signal: AbortSignal;
  log?: ChangeLog;
}

/**
 * pull 交出来的一条：id / at 先给监控做去重和推游标；resolve 在交给处理器前一刻才把它变成完整事件——
 * 115 在这里查旧路径、更新路径缓存，这样一轮中途被打断，没处理到的事件下轮重拉时缓存还是旧的
 */
export interface PendingChange {
  id: string;
  at: number;
  resolve(): Promise<ChangeEvent>;
  /** 这条处理完之后该存的游标；事件流来源（115）逐条给，快照来源不给（它的事件 id 不是游标） */
  cursor?: ChangeCursor;
}

/** 已经是完整事件的来源（夸克快照、测试桩）用它包一下 */
export function resolvedChange(ev: ChangeEvent): PendingChange {
  return { id: ev.id, at: ev.at, resolve: async () => ev };
}

export interface PullResult {
  changes: PendingChange[];
  cursor: ChangeCursor;
  /**
   * 这轮的事件全部处理完（没被中止）后由监控调用，带上处理失败的事件 id；
   * 快照式来源在这里才把新快照写库，失败的那些条目不记进去，下轮重新对比会再发一次
   */
  commit?(failedIds: string[]): void;
  /** 这轮有一部分没拉到（某个根列不了）的说明；监控记进 lastError 让人看见，但不按整轮失败退避 */
  warnings?: string[];
}

export interface ChangeSource {
  /** 状态页「接口」列：proapi / webapi / snapshot */
  readonly label: string;
  readonly minIntervalSeconds: number;
  /** 启动门禁：115 开生活事件开关并试拉一条；夸克列根目录验 cookie。被中止时原样抛出 */
  prepare(signal: AbortSignal, log?: ChangeLog): Promise<PrepareResult>;
  initialCursor(mode: LifePullMode, saved: ChangeCursor | null): ChangeCursor;
  pull(cursor: ChangeCursor, opts: PullOptions): Promise<PullResult>;
  /** 页面上「测试连接」：只看不处理 */
  probe?(limit: number, signal?: AbortSignal): Promise<ProbeResult>;
}

/* ------------------------------- 错误 ------------------------------- */

/** 网盘上没有这个目录 */
export class RemoteDirNotFoundError extends PermanentError {
  constructor(readonly dirPath: string) {
    super(`网盘上不存在目录：${dirPath}`);
    this.name = "RemoteDirNotFoundError";
  }
}

/**
 * 批量移动只成了一部分。整批当普通失败抛的话，调用方会以为一个都没动、再拿已经不在原处的源去重试。
 * moved：已经挪过去的，键是传进来的 node.path，值是挪动后的 id。message 说的是没挪成的那些为什么没成
 */
export class PartialMoveError extends Error {
  constructor(
    message: string,
    readonly moved: ReadonlyMap<string, string>,
  ) {
    super(message);
    this.name = "PartialMoveError";
  }
}

/** 分享已取消 / 过期、提取码不对：换多少次都一样，追更连续几次就判失效 */
export class ShareGoneError extends PermanentError {
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message);
    this.name = "ShareGoneError";
  }
}

/** 路径工具：去掉首尾斜杠后按 / 分段，段两边空白去掉 */
export function splitPath(path: string): string[] {
  return path
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 归一化成 `/a/b`（根是 `/`） */
export function normalizePath(path: string): string {
  const segs = splitPath(path);
  return segs.length === 0 ? "/" : `/${segs.join("/")}`;
}
