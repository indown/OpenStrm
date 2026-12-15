/**
 * 多步交互的中间状态：用户贴了链接、机器人问"下到哪里"、用户点按钮。
 * callback_data 最多 64 字节，装不下链接本身，所以把待处理的内容存在内存里，按钮只带一个短 token。
 * 进程重启就没了——十分钟内没点的按钮再点会提示"已过期，重新发一次链接"。
 */
import { randomBytes } from "node:crypto";
import type { SubscribePrepare, SubscriptionMediaType, SubscriptionMode } from "@openstrm/shared";
import type { CalendarState } from "./calendar.js";

/** 选完目的地后的目录浏览状态：往哪一层放、当前层有哪些子目录（按钮按序号引用，中文目录名塞不进 callback_data 的 64 字节） */
export interface BrowseState {
  /** 浏览任务目录时的任务 id；OpenList 目的地浏览（openlistBase 模式）下是空串 */
  taskId: string;
  /**
   * 「115 默认目录 + OpenList 复制走」的目的地浏览：根是进入浏览时设置页的 dstDir，
   * 冻结在这里；设上就代表在浏览 OpenList，segments 相对它
   */
  openlistBase?: string;
  /** 已进入的子目录段，相对 task.originPath / openlistBase */
  segments: string[];
  /** 当前层的子目录名 */
  dirs: string[];
  /** 当前显示的页码（0 起） */
  page: number;
}

/** 搜索结果里这里接得住的几类：分享去转存，磁力 / 电驴去云下载 */
export type SearchHitKind = "115" | "quark" | "magnet" | "ed2k";

export interface SearchHit {
  kind: SearchHitKind;
  url: string;
  title: string;
  /** 本机时区的年-月-日，没有就不给 */
  date?: string;
  /** 这个分享订过追更：active 还在追，stopped 停了（失效、停更或暂停） */
  followed?: "active" | "stopped";
}

/** 正在订的这一部：卡片上现在填着什么 */
export interface SubscribeDraft {
  prep: SubscribePrepare;
  season: number;
  airFrom: string;
  airTo: string;
  /** 日期从哪来，或者为什么没有；人自己点的是空串 */
  airSource: string;
  taskId: string;
  subPath: string;
  mode: SubscriptionMode;
  /** 续到哪条已有的追更；不续是空串 */
  followId: string;
  /** 要说一声的（要的那一季 TMDB 上还没有） */
  note?: string;
}

export type PendingAction =
  | { kind: "offline"; urls: string[]; browse?: BrowseState }
  | {
      kind: "share";
      /** 分享链接：转存时重新解析，账号和网盘类型都从它来 */
      link: string;
      name: string;
      /** 分享根目录下的条目；token 是夸克转存要的 share_fid_token */
      items: Array<{ id: string; name: string; isDir: boolean; token?: string }>;
      /** 这个分享是这几条追更的新一期（115 的分享不会更新，新集在新链接里）：「续到追更」按钮按序号认 */
      continues?: Array<{ id: string; name: string }>;
      browse?: BrowseState;
    }
  | {
      /** 资源搜索的结果列表：点序号再走转存 / 云下载那两条路（各自再建自己的 pending） */
      kind: "search";
      keyword: string;
      /** 每类只留了前几条；表头显示的是搜到的总数 */
      hits: SearchHit[];
      totals: Partial<Record<SearchHitKind, number>>;
      /** 设置里的屏蔽词藏了几条 */
      blocked?: number;
      /** 影库里的前几条，渲染好的几行（HTML 已转义），列表最上面带着 */
      library?: string[];
      /** 只看某一类；null 是全部 */
      filter: SearchHitKind | null;
      page: number;
      /** 搜索列表不浏览目录；写上是为了在联合类型上照样能读 .browse */
      browse?: undefined;
    }
  | {
      /** 订一部：选是哪一部 → 卡片上改 → 订 */
      kind: "subscribe";
      query: string;
      /** TMDB 上找到的，按钮按序号认 */
      works: Array<{ mediaType: SubscriptionMediaType; tmdbId: number; title: string; originalTitle: string; year: string }>;
      /** 片名里写了要哪一季 */
      season: number | null;
      draft?: SubscribeDraft;
      cal?: CalendarState;
      browse?: BrowseState;
    }
  | {
      /** 改一条已有订阅的上线时间 */
      kind: "subscribe-date";
      id: string;
      name: string;
      airFrom: string;
      airTo: string;
      cal: CalendarState;
      browse?: undefined;
    };

export interface Pending {
  token: string;
  chatId: string;
  userId: number;
  action: PendingAction;
  createdAt: number;
}

const TTL_MS = 10 * 60 * 1000;
const MAX_PENDING = 200;
const store = new Map<string, Pending>();

function prune(now = Date.now()): void {
  for (const [token, p] of store) if (now - p.createdAt > TTL_MS) store.delete(token);
  // 极端情况下（有人狂贴链接）只留最新的
  while (store.size > MAX_PENDING) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

export function createPending(chatId: string | number, userId: number, action: PendingAction): string {
  prune();
  const token = randomBytes(6).toString("base64url");
  store.set(token, { token, chatId: String(chatId), userId, action, createdAt: Date.now() });
  return token;
}

/** 取走：一个 token 只能用一次，连点两下不会重复提交 */
export function takePending(token: string): Pending | null {
  prune();
  const p = store.get(token) ?? null;
  if (p) store.delete(token);
  return p;
}

/** 看一眼但不取走：选任务 → 逐层进目录是多步交互，同一个 token 要用到「就放这里」 */
export function peekPending(token: string): Pending | null {
  prune();
  return store.get(token) ?? null;
}

/** 更新交互状态。createdAt 不刷新：整套操作限在 10 分钟内做完 */
export function updatePending(token: string, action: PendingAction): void {
  const p = store.get(token);
  if (p) p.action = action;
}

export function __test_clearPending(): void {
  store.clear();
}
