/**
 * 网盘监控页上一个账号的状态怎么说、能点什么（纯函数，页面只管画）。
 * 后端：services/life/monitor.ts——监控整体启停之外，开着的时候能单独启动 / 停止一个账号；
 * 启动时没起来的（cookie 失效、那一刻网络不通）隔一阵自己再试。
 */
import type { LifeAccountStatus } from "./api";

export type AccountRun =
  /** 在跑 */
  | "running"
  /** 没起来，等着自己再试 */
  | "retrying"
  /** 人单独停掉的 */
  | "stopped"
  /** 没在跑：监控整体没开，或者监控开着以后才勾进配置、还没带上 */
  | "idle";

export function accountRun(a: Pick<LifeAccountStatus, "running" | "retryAt" | "stopped">): AccountRun {
  if (a.running) return "running";
  if (a.stopped) return "stopped";
  return a.retryAt ? "retrying" : "idle";
}

/** 多久以后：「马上」「40 秒后」「3 分钟后」 */
export function inText(at: number, now = Date.now()): string {
  const secs = Math.round((at - now) / 1000);
  if (secs <= 1) return "马上";
  return secs < 60 ? `${secs} 秒后` : `${Math.round(secs / 60)} 分钟后`;
}

/** 这个账号现在能点什么。监控整体没开着的时候一个都没有：先整体启动 */
export function accountActions(a: Pick<LifeAccountStatus, "running" | "retryAt" | "stopped">, monitorActive: boolean): Array<"start" | "restart" | "stop"> {
  if (!monitorActive) return [];
  switch (accountRun(a)) {
    case "running":
      return ["restart", "stop"];
    // 等着自己再试的：可以现在就试一次，也可以让它别再试了
    case "retrying":
      return ["start", "stop"];
    default:
      return ["start"];
  }
}

/** 账号行下面那句提示：最近错误优先（带上什么时候自己再试）；单独停掉的、监控跑着时才勾上的各说一句 */
export function accountNotice(
  a: Pick<LifeAccountStatus, "running" | "retryAt" | "stopped" | "lastError" | "backlog" | "syncing">,
  monitorActive: boolean,
  now = Date.now(),
): { tone: "danger" | "muted"; text: string } | null {
  if (a.lastError) {
    const retry = !a.running && a.retryAt ? `（${inText(a.retryAt, now)}自己再试）` : "";
    return { tone: "danger", text: `最近错误：${a.lastError}${retry}` };
  }
  if (a.stopped) return { tone: "muted", text: "单独停掉了：点「启动」再起来；重启整个监控也会带上它" };
  if (a.backlog > 0) {
    // 监控停着就没人补；在跑的话要么等同步结束，要么下一轮接着补（上次补失败了）
    const text = !a.running
      ? `还有 ${a.backlog} 条同步期间记下的变化没补上，监控启动后补上`
      : a.syncing.length > 0
        ? `同步任务在跑（${a.syncing.join("、")}）：这里面的 ${a.backlog} 条变化先记下了，跑完自动补上`
        : `还有 ${a.backlog} 条同步期间记下的变化没补上，下一轮接着补`;
    return { tone: "muted", text };
  }
  if (monitorActive && !a.running) return { tone: "muted", text: "监控启动以后才勾上的：点「启动」带上它" };
  return null;
}
