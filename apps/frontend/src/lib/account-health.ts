/**
 * 账号状态（后端 services/drive/account-health.ts 记的登录失效 / 风控）在界面上的说法：
 * 账户页的状态列、侧栏「账户」角标、任务页的账号徽标共用这一份，别各写各的。
 */
import type { AccountCheckResult, AccountHealth, AccountHealthArea, AccountHealthEntry } from "@openstrm/shared";
import type { StatusTone } from "@/components/status-badge";

export const HEALTH_AREA_LABEL: Record<AccountHealthArea, string> = {
  task: "同步任务",
  monitor: "网盘监控",
  follow: "追更",
  library: "收藏夹",
  upload: "元数据上传",
  check: "检测",
  subscribe: "订阅",
};

/** 「3 分钟前」。now 由调用方给，测试里钉住 */
export function ago(ms: number, now = Date.now()): string {
  const d = Math.max(0, Math.floor((now - ms) / 1000));
  if (d < 60) return "刚刚";
  if (d < 3600) return `${Math.floor(d / 60)} 分钟前`;
  if (d < 86400) return `${Math.floor(d / 3600)} 小时前`;
  return `${Math.floor(d / 86400)} 天前`;
}

/** 一处撞上的：「同步任务（/tv → tv）· 3 分钟前」 */
export function entryWhere(e: AccountHealthEntry, now = Date.now()): string {
  return `${HEALTH_AREA_LABEL[e.area]}${e.source ? `（${e.source}）` : ""} · ${ago(e.at, now)}`;
}

export interface HealthBadge {
  label: string;
  tone: StatusTone;
  /** 悬停看的全文：每一处在哪、什么时候、网盘原话 */
  title: string;
}

export function healthBadge(health: AccountHealth, now = Date.now()): HealthBadge {
  const lines = health.entries.map((e) => `${entryWhere(e, now)}：${e.message}`).join("\n");
  switch (health.status) {
    case "auth":
      return { label: "登录失效", tone: "danger", title: lines };
    case "blocked":
      return { label: "被风控", tone: "warning", title: lines };
    case "ok":
      return {
        label: "正常",
        tone: "success",
        title: health.okAt ? `最近一次访问网盘成功：${ago(health.okAt, now)}（${HEALTH_AREA_LABEL[health.okArea ?? "check"]}）` : "正常",
      };
    default:
      return { label: "未检测", tone: "neutral", title: "这次启动以来还没用这个账号访问过网盘；点「检测」试一下" };
  }
}

/** 状态标签下面那一行：最近撞上的那一处，多处的加「还有 n 处」；没问题回 null */
export function healthSummary(health: AccountHealth, now = Date.now()): string | null {
  const [top, ...rest] = health.entries;
  if (!top) return null;
  return `${entryWhere(top, now)}${rest.length > 0 ? `，还有 ${rest.length} 处` : ""}`;
}

/** 修好它的按钮叫什么：打开的都是编辑框，115 在那里扫码 */
export function fixLabel(accountType: string): string {
  switch (accountType) {
    case "115":
      return "重新扫码";
    case "quark":
      return "更新 cookie";
    case "openlist":
      return "更新密码";
    case "cd2":
      return "更新令牌";
    default:
      return "更新凭据";
  }
}

/** 别的页面上（任务行的账号徽标）说这个账号怎么了、去哪修 */
export function problemHint(name: string, health: AccountHealth, now = Date.now()): string {
  const top = health.entries[0];
  const head = health.status === "auth" ? "登录失效" : "被网盘风控";
  const where = top ? `（${entryWhere(top, now)}：${top.message}）` : "";
  const next = health.status === "auth" ? "点这里去「账户」页更新凭据" : "停一会再试；点这里看「账户」页";
  return `账号「${name}」${head}${where}。${next}`;
}

/** 「检测」的结果怎么提示：成了 success，账号问题 error，没检测成（网络）warning */
export function checkMessage(name: string, r: AccountCheckResult): { level: "success" | "error" | "warning"; text: string } {
  if (r.ok) return { level: "success", text: `账号「${name}」能正常访问网盘` };
  if (r.issue === "auth") return { level: "error", text: `账号「${name}」登录失效：${r.message}` };
  if (r.issue === "blocked") return { level: "error", text: `账号「${name}」被网盘风控：${r.message}` };
  return { level: "warning", text: `没检测成（不像是账号的问题，多半是网络）：${r.message}` };
}
