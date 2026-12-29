/**
 * 域名解析出不止一个地址时（常见的是一个 IPv4 加一个 IPv6），Node 一个一个地址试：每个只等 250 毫秒，
 * 到点就丢掉这一个换下一个，排在最后的不限时；全都不成抛 AggregateError（message 是空的，code 是 ETIMEDOUT）。
 * 到接口的延迟挨着 250 毫秒时，本来连得上的那个地址也被丢掉：
 * 一台往返延迟 236 毫秒、没有 IPv6 的机器连 drive.quark.cn，新开的连接三到七成当秒失败，监控起不来、
 * 同步和取直链偶发失败；115 的域名只解析出一个地址，不走这一套，同一台机器上一直是好的。
 * 量的过程在 .claude/plans/account-health.md 末尾那一节，Node 那边是 nodejs/node#54359。
 *
 * 这里把每个地址的等待放宽到 2 秒：够一次握手再加一次 SYN 重传（Linux 上头一次重传在 1 秒后）。
 * 那台机器上量了 200 次建连接，223～279 毫秒，没有碰到重传，1 秒也够；多出来的 1 秒是留给丢包的——
 * 只有一个地址连得上的域名丢一个 SYN，1 秒的话这次请求就没了，2 秒还接得住。
 * 代价是排在前面的地址要是发过去没人理（不回拒绝，比如半坏的 IPv6），要等满 2 秒才换下一个；
 * 回了拒绝的（ENETUNREACH、ECONNREFUSED）照旧马上换。量过：这种网络里，预算只有 3 秒的探测
 * （Emby、PanSou 的「自动查找」）留给服务回话的时间从 2.5 秒上下降到 0.9 秒上下，回得快的照样找得到，只是慢 2 秒。
 * 写 IP 的地址（只有一个地址）不走这一套，不受影响。
 * 启动 Node 时自己用 --network-family-autoselection-attempt-timeout 设了更大的，听他的。
 *
 * 改的是 net 模块的默认值，axios、fetch、别的库都从它拿。两个进程入口各 import 一次 connect-attempt.boot.ts。
 */
import net from "node:net";

export const CONNECT_ATTEMPT_TIMEOUT_MS = 2000;

/** 放宽每个地址的连接等待；返回生效的值（毫秒） */
export function raiseConnectAttemptTimeout(): number {
  if (net.getDefaultAutoSelectFamilyAttemptTimeout() < CONNECT_ATTEMPT_TIMEOUT_MS) {
    net.setDefaultAutoSelectFamilyAttemptTimeout(CONNECT_ATTEMPT_TIMEOUT_MS);
  }
  return net.getDefaultAutoSelectFamilyAttemptTimeout();
}
