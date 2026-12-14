/**
 * 账号状态：各功能用某个账号访问网盘时撞上的登录失效 / 风控，按「在哪撞上的」（area）各记一条。
 * 账户页的状态列、侧栏「账户」角标、任务页的账号徽标、智能体的 overview 都读这里（.claude/plans/account-health.md）。
 *
 *   - 只记、不发通知：Telegram 的账号告警照旧由各处自己发（同一账号同一原因一小时一条）。
 *   - 按 area 分开记，一处成功只清自己那条：115 网页版 cookie 监控走 webapi 能成、同步走 proapi 报「请重新登录」，
 *     只记一条的话会两边来回翻。账户页的「检测」通过、换了凭据才清全部。
 *   - 失效记录落 kv，重启后还在；「最近一次访问成功」只在内存：监控每轮都成功一次，每次写库不值。
 *   - 只有 API 进程在记。Emby 代理是单独的进程，它取直链撞上的这里看不到。
 */
import type { AccountHealth, AccountHealthArea, AccountHealthEntry } from "@openstrm/shared";
import { KEY } from "../../db/keys.js";
import { deleteKv, readKv, writeKv } from "../../db/repositories/life.js";
import { moduleLogger } from "../../lib/logger.js";
import type { AccountIssue } from "./types.js";

const log = moduleLogger("account-health");

export const AREA_LABEL: Record<AccountHealthArea, string> = {
  task: "同步任务",
  monitor: "网盘监控",
  follow: "追更",
  library: "收藏夹",
  upload: "元数据上传",
  check: "检测",
  subscribe: "订阅",
};

/** 网盘原话留多长：够看清是哪句，别把一整页 HTML（115 的风控页）存进库 */
const MESSAGE_MAX = 300;

type ByArea = Map<AccountHealthArea, AccountHealthEntry>;

/** 账号名 → 各处的记录。第一次用到时从 kv 读 */
let store: Map<string, ByArea> | null = null;
/** 账号名 → 最近一次访问成功（只在内存） */
const lastOk = new Map<string, { at: number; area: AccountHealthArea }>();

const isArea = (v: unknown): v is AccountHealthArea => typeof v === "string" && Object.hasOwn(AREA_LABEL, v);

function isEntry(v: unknown): v is AccountHealthEntry {
  if (!v || typeof v !== "object") return false;
  const e = v as Record<string, unknown>;
  return (
    isArea(e.area) &&
    (e.issue === "auth" || e.issue === "blocked") &&
    typeof e.message === "string" &&
    typeof e.since === "number" &&
    typeof e.at === "number" &&
    (e.source === undefined || typeof e.source === "string") &&
    (e.step === undefined || typeof e.step === "string")
  );
}

function loaded(): Map<string, ByArea> {
  if (store) return store;
  const map = new Map<string, ByArea>();
  const saved = readKv<Record<string, unknown>>(KEY.accountHealth);
  if (saved && typeof saved === "object") {
    for (const [name, list] of Object.entries(saved)) {
      if (!Array.isArray(list)) continue;
      const byArea: ByArea = new Map();
      for (const e of list) if (isEntry(e)) byArea.set(e.area, e);
      if (byArea.size > 0) map.set(name, byArea);
    }
  }
  store = map;
  return map;
}

function persist(map: Map<string, ByArea>): void {
  try {
    if (map.size === 0) {
      deleteKv(KEY.accountHealth);
      return;
    }
    // fromEntries 定义的是自有属性：账号叫「__proto__」也只是一个普通的键
    writeKv(KEY.accountHealth, Object.fromEntries([...map].map(([name, byArea]) => [name, [...byArea.values()]])));
  } catch (err) {
    // 记状态是顺带的：写库失败（磁盘满）别把调用方那一轮也带崩，内存里的照样给界面看
    log.warn({ err }, "账号状态写库失败");
  }
}

/**
 * 记下某个账号在某处撞上了账号问题。issue 不是 auth / blocked 的（null、分享没了的 gone）不记，
 * 调用方把 accountIssueOf 的结果原样传进来就行。同一处再撞上：第一次的时间留着，原话、对象、哪一步换成最新的。
 * step：这一处里分步骤、而且有的步骤不一定要登录态时给（追更的 list / receive），见 noteAccountOk
 */
export function recordAccountIssue(
  account: string,
  issue: AccountIssue | null | undefined,
  area: AccountHealthArea,
  detail: { message: string; source?: string; step?: string },
  now = Date.now(),
): void {
  if (issue !== "auth" && issue !== "blocked") return;
  const map = loaded();
  let byArea = map.get(account);
  if (!byArea) {
    byArea = new Map();
    map.set(account, byArea);
  }
  const prev = byArea.get(area);
  const message = detail.message.trim().slice(0, MESSAGE_MAX) || (issue === "auth" ? "登录失效" : "被网盘风控");
  byArea.set(area, {
    area,
    issue,
    ...(detail.source ? { source: detail.source } : {}),
    message,
    since: prev?.since ?? now,
    at: now,
    ...(detail.step ? { step: detail.step } : {}),
  });
  persist(map);
}

/**
 * 某处用这个账号访问网盘成了：清掉这一处的记录，记下最近一次成功。
 * area = check（账户页的「检测」通过）清掉全部：那是专门拿这份凭据去试的。
 * 给了 step 的只清同一步记下的（追更列分享成了，不清转存撞上的那条）；不给的这一处不论哪一步都清
 */
export function noteAccountOk(account: string, area: AccountHealthArea, opts: { step?: string; now?: number } = {}): void {
  lastOk.set(account, { at: opts.now ?? Date.now(), area });
  const map = loaded();
  const byArea = map.get(account);
  if (!byArea) return;
  if (area === "check") {
    map.delete(account);
  } else {
    const entry = byArea.get(area);
    if (!entry || (opts.step !== undefined && entry.step !== opts.step)) return;
    byArea.delete(area);
    if (byArea.size === 0) map.delete(account);
  }
  persist(map);
}

/** 换了凭据、删了账号：之前撞上的、之前成功的都不作数了 */
export function clearAccountHealth(account: string): void {
  lastOk.delete(account);
  const map = loaded();
  if (map.delete(account)) persist(map);
}

export function accountHealth(account: string): AccountHealth {
  const entries = [...(loaded().get(account)?.values() ?? [])].sort((a, b) => b.at - a.at);
  const ok = lastOk.get(account);
  const status: AccountHealth["status"] = entries.some((e) => e.issue === "auth") ? "auth" : entries.length > 0 ? "blocked" : ok ? "ok" : "unknown";
  return { status, entries, ...(ok ? { okAt: ok.at, okArea: ok.area } : {}) };
}

/** 有失效记录的账号名。账号表里已经没有的也可能在里面，调用方按账号表过滤 */
export function accountsWithIssues(): string[] {
  return [...loaded().keys()];
}

/** 仅供测试：丢掉内存里的那份（含最近一次成功），下次从库里重读 */
export function resetAccountHealth(): void {
  store = null;
  lastOk.clear();
}
