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
 *
 * 放宽以后还剩一种：那台机器上 2 秒内没连上的，约每 80 轮监控一次（握手路上连丢两个包，2.3 秒才连上）。
 * 那台机器根本用不了 IPv6，域名却照样解析出一个 IPv6 地址——Node 解析时带了 AI_ADDRCONFIG，本意是没配 IPv6 就别回，
 * 但官方镜像是 Alpine，musl 把回环上的 ::1 也算成「配了」（同一个网络里换 Debian 的镜像就只回 IPv4）。
 * Node 以为后面还有一个地址可试，才给前面的 IPv4 挂上限时；后面那个一连就被拒，整次请求当场失败。
 * 下半个文件管这件事：axios 解析域名时，本机除了回环和链路本地以外一个 IPv6 地址都没有的（Docker 默认的网络就是），
 * 结果里的公网 IPv6 地址直接去掉。只剩一个地址的 Node 直接连、不挂限时，握手慢只是慢；剩几个 IPv4 的照旧逐个试，
 * 坏一个换下一个。本机有内网 IPv6 地址（fd00:: 这些）的不动：Docker 开了 IPv6 的网络给容器的就是这种地址，
 * 靠宿主机做地址转换上公网，那里的 IPv6 是通的。
 * 没有去关 Node 的逐个尝试（setDefaultAutoSelectFamily(false)）：关了以后域名有几个 IPv4 地址的也只连头一个，
 * 头一个连不上就干等到请求超时。比过的几种做法在同一份方案的最后一节。
 * 只管 axios 发的请求（网盘接口、TMDB、PanSou 这些出公网的都是）；fetch 连的是本机 / 内网的 Emby，没有动。
 */
import dns from "node:dns";
import net from "node:net";
import os from "node:os";
import axios from "axios";

export const CONNECT_ATTEMPT_TIMEOUT_MS = 2000;

/** 放宽每个地址的连接等待；返回生效的值（毫秒） */
export function raiseConnectAttemptTimeout(): number {
  if (net.getDefaultAutoSelectFamilyAttemptTimeout() < CONNECT_ATTEMPT_TIMEOUT_MS) {
    net.setDefaultAutoSelectFamilyAttemptTimeout(CONNECT_ATTEMPT_TIMEOUT_MS);
  }
  return net.getDefaultAutoSelectFamilyAttemptTimeout();
}

type Interfaces = ReturnType<typeof os.networkInterfaces>;
type LocalFamilies = { ipv4: boolean; ipv6: boolean };
/** net.connect 的 lookup 选项要的那种函数，dns.lookup 带 options 的调用就是这个样子；测试里换成假的 */
type Resolve = net.LookupFunction;

/** 公网 IPv6 地址：IANA 分出来做全球单播的只有 2000::/3。回环、链路本地（fe80::）、内网地址（fc00::/7）都不在里面 */
export function isGlobalIPv6(address: string): boolean {
  if (!net.isIPv6(address)) return false;
  const head = Number.parseInt(address.split(":", 1)[0], 16);
  return head >= 0x2000 && head <= 0x3fff;
}

/** 链路本地的 IPv6 地址（fe80::/10）：网卡自己生成的，出不了这一段网线 */
function isLinkLocalIPv6(address: string): boolean {
  const head = Number.parseInt(address.split(":", 1)[0], 16);
  return head >= 0xfe80 && head <= 0xfebf;
}

/**
 * 本机有没有能出门的地址。回环的不算；IPv4 不算系统自己填的 169.254.*；IPv6 不算链路本地的。
 * 内网的 IPv6 地址（fc00::/7）算有：靠路由器或者宿主机做地址转换，它是上得了公网的，这里分不出来，就当它上得了
 */
export function localAddressFamilies(interfaces: Interfaces = os.networkInterfaces()): LocalFamilies {
  let ipv4 = false;
  let ipv6 = false;
  for (const list of Object.values(interfaces)) {
    for (const item of list ?? []) {
      if (item.internal) continue;
      if (item.family === "IPv4") ipv4 ||= !item.address.startsWith("169.254.");
      else ipv6 ||= !isLinkLocalIPv6(item.address);
    }
  }
  return { ipv4, ipv6 };
}

/**
 * 解析结果里本机用不上的地址去掉：本机有 IPv4、没有 IPv6 地址时，结果里的公网 IPv6 地址不要——
 * 连它只会当场被拒（没有路），留着的唯一作用是让 Node 给前面的 IPv4 挂限时。
 * 去掉以后得还剩 IPv4 才去（域名只有 IPv6 的不动）；内网的 IPv6 地址（::1、fd00:: 这些）不去，那是连得上的。
 * 没有可去的就原样返回同一个数组，也不去读网卡（local 只在用得着的时候才调）
 */
export function dropUnreachableIPv6<T extends { address: string; family: number }>(addresses: T[], local: () => LocalFamilies): T[] {
  const kept = addresses.filter((a) => !(a.family === 6 && isGlobalIPv6(a.address)));
  if (kept.length === addresses.length || !kept.some((a) => a.family === 4)) return addresses;
  const { ipv4, ipv6 } = local();
  return ipv4 && !ipv6 ? kept : addresses;
}

/**
 * 给 axios（也就是给 Node 的 net.connect）用的 lookup：照常解析，再过一遍 dropUnreachableIPv6。
 * 每次解析时现看网卡，不在启动时定死：启动以后才配上 IPv6 的机器不用重启（读一次几十微秒）
 */
export function createReachableLookup(deps: { resolve?: Resolve; interfaces?: () => Interfaces } = {}): Resolve {
  const resolve: Resolve = deps.resolve ?? dns.lookup;
  const interfaces = deps.interfaces ?? os.networkInterfaces;
  return function lookup(hostname, options, callback) {
    // 调用方指定了只要哪一族的：没有可挑的，原样交给系统
    if (options.family !== undefined && options.family !== 0) return resolve(hostname, options, callback);
    // 不管调用方要一个还是要全部，都先问全部：只要一个时系统回的头一个可能正好是用不上的那个
    resolve(hostname, { ...options, all: true }, (err, result, family) => {
      // 出错的，或者没按要求回一串的（有的库自带解析，只会回一个）：原样传出去
      if (err || !Array.isArray(result)) return callback(err, result, family);
      let usable = result;
      try {
        usable = dropUnreachableIPv6(result, () => localAddressFamilies(interfaces()));
      } catch {
        // 读不到网卡（受限的沙箱里会抛）：当成不知道，原样用
      }
      if (options.all) return callback(null, usable);
      // 一个地址都没有的（空主机名才会）让系统自己按它的规矩回
      if (usable.length === 0) return resolve(hostname, options, callback);
      callback(null, usable[0].address, usable[0].family);
    });
  };
}

export const reachableLookup = createReachableLookup();

/**
 * 把 reachableLookup 装成 axios 默认的解析。要在别的模块 axios.create 之前（它会把当时的默认值抄走）：
 * 由 connect-attempt.boot.ts 调。返回的 message 是给启动日志的：本机没有 IPv6 地址时说一声，别的情况是 null。
 * 那句话说的是启动这一刻；之后网卡变了，解析时自己会跟着变
 */
export function installReachableLookup(
  defaults: Pick<typeof axios.defaults, "lookup"> = axios.defaults,
  interfaces: () => Interfaces = os.networkInterfaces,
): { message: string | null } {
  // axios 的类型把地址族写死成 4 | 6，Node 的是 number，是同一个东西
  defaults.lookup = reachableLookup as typeof defaults.lookup;
  try {
    const { ipv4, ipv6 } = localAddressFamilies(interfaces());
    if (ipv4 && !ipv6) return { message: "本机没有 IPv6 地址（链路本地的不算）：域名解析出来的公网 IPv6 地址不连，只连 IPv4" };
  } catch {
    // 读不到网卡：不说
  }
  return { message: null };
}
