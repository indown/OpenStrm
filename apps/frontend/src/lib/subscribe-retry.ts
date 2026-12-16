/**
 * 「等你处理」里「都再找一次」：同一个原因没找成的几部，一部部重新找。
 * 怎么找、怎么看最新的样子由调用方给（app/follow/use-subscriptions.ts），这里只管什么时候接着找、什么时候停、最后怎么说
 */
import type { SubscriptionSummary } from "@openstrm/shared";
import { isFailing, subscriptionName } from "./subscribe";

export interface RetryDeps {
  /** 这一部现在的样子；删了的是 undefined */
  latest: (id: string) => SubscriptionSummary | undefined;
  /** 找一次，回找完的样子。后台循环正好在找它的回 null；接口报错照抛 */
  find: (s: SubscriptionSummary) => Promise<SubscriptionSummary | null>;
  /** 接口报的错说成一句 */
  describe: (err: unknown) => string;
  /** 找到第几部了（从 1 数） */
  onProgress: (at: number) => void;
}

export interface RetryResult {
  /** 点下去时第一部的名字、一共几部 */
  name: string;
  total: number;
  /** 真去找了几部；0 是后台循环都替它们找过了 */
  tried: number;
  landed: number;
  found: number;
  /** 换了别的原因没找成、接着往下找了的 */
  failed: number;
  /** 停在哪一部、为什么、后面还有几部没找 */
  stopped?: { name: string; message: string; left: number };
}

/**
 * 先拿一部试。同一个错碰到第二回就停：是共同的毛病（PanSou 还没好），后面的一部部去等超时没有意义。
 * 只有这一部自己的毛病（换了个没见过的错）不停，别的该找还得找
 */
export async function retryFailing(subs: readonly SubscriptionSummary[], deps: RetryDeps): Promise<RetryResult> {
  const result: RetryResult = { name: subs[0] ? subscriptionName(subs[0]) : "", total: subs.length, tried: 0, landed: 0, found: 0, failed: 0 };
  const shared = new Set(subs.map((s) => s.lastError));
  /** 这一串里新冒出来的错，各见过一回 */
  const fresh = new Set<string>();
  for (const [i, s] of subs.entries()) {
    const before = deps.latest(s.id);
    // 等前面几部的工夫，后台循环可能已经替它找过了；也可能被删了、停了
    if (!before || !isFailing(before) || before.status === "checking") continue;
    deps.onProgress(i + 1);
    const stop = (message: string) => ({ ...result, stopped: { name: subscriptionName(s), message, left: subs.length - i - 1 } });
    let after: SubscriptionSummary | null;
    try {
      after = await deps.find(before);
    } catch (err) {
      result.tried += 1;
      return stop(deps.describe(err));
    }
    if (!after) continue;
    result.tried += 1;
    if (isFailing(after)) {
      if (fresh.has(after.lastError)) {
        // 新冒出来的错碰到第二回：也是共同的毛病，前面那一部不是「别的原因」
        result.failed -= 1;
        return stop(after.lastError);
      }
      // 只有一部的没有「接着找」可言，直接说它为什么没成
      if (shared.has(after.lastError) || subs.length === 1) return stop(after.lastError);
      fresh.add(after.lastError);
      result.failed += 1;
    } else if (after.status === "done") result.landed += 1;
    else if (after.pending.length > before.pending.length) result.found += 1;
  }
  return result;
}

/** 找完说一句 */
export function retryOutcome(r: RetryResult): { tone: "success" | "error" | "info"; text: string } {
  const one = r.total === 1;
  const got = [
    r.landed > 0 ? (one ? "入库了" : `${r.landed} 部入库了`) : "",
    r.found > 0 ? (one ? "找到了、等你确认" : `${r.found} 部找到了、等你确认`) : "",
    r.failed > 0 ? `${r.failed} 部换了别的原因没找成` : "",
  ].filter(Boolean);
  if (r.stopped) {
    const { name, message, left } = r.stopped;
    return { tone: "error", text: `${got.length > 0 ? `${got.join("，")}；` : ""}「${name}」还是没找成：${message}${left > 0 ? `。剩下 ${left} 部先不找了` : ""}` };
  }
  const head = one ? `「${r.name}」重新找过了` : `${r.total} 部都重新找过了`;
  if (got.length === 0) return { tone: "info", text: `${head}，这次没找到合格的` };
  return { tone: r.landed + r.found > 0 ? "success" : "error", text: `${head}：${got.join("，")}` };
}
