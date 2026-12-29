/**
 * 域名解析出几个地址时怎么连（connect-attempt.ts）：
 *   - 每个地址的连接等待从 Node 默认的 250 毫秒放宽到 2 秒；
 *   - 本机没有 IPv6 地址时，解析出来的公网 IPv6 地址不连（留着的话 Node 会给前面的 IPv4 挂限时）。
 * 为什么、在哪台机器上量出来的，见 .claude/plans/account-health.md 末尾两节。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/lib/connect-attempt.test.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import type os from "node:os";
import { afterEach, test } from "node:test";
import axios from "axios";
import {
  CONNECT_ATTEMPT_TIMEOUT_MS,
  createReachableLookup,
  dropUnreachableIPv6,
  installReachableLookup,
  isGlobalIPv6,
  localAddressFamilies,
  raiseConnectAttemptTimeout,
  reachableLookup,
} from "./connect-attempt.js";

const original = net.getDefaultAutoSelectFamilyAttemptTimeout();
const originalLookup = axios.defaults.lookup;
afterEach(() => {
  net.setDefaultAutoSelectFamilyAttemptTimeout(original);
  axios.defaults.lookup = originalLookup;
});

test("Node 默认每个地址只等 250 毫秒：放宽到 2 秒", () => {
  net.setDefaultAutoSelectFamilyAttemptTimeout(250);
  assert.equal(CONNECT_ATTEMPT_TIMEOUT_MS, 2000);
  assert.equal(raiseConnectAttemptTimeout(), 2000, "返回生效的值");
  assert.equal(net.getDefaultAutoSelectFamilyAttemptTimeout(), 2000);
});

test("启动 Node 时自己设了更大的（--network-family-autoselection-attempt-timeout），听他的", () => {
  net.setDefaultAutoSelectFamilyAttemptTimeout(5000);
  assert.equal(raiseConnectAttemptTimeout(), 5000);
  assert.equal(net.getDefaultAutoSelectFamilyAttemptTimeout(), 5000);
});

test("两个进程入口 import 的那个文件：一载入就放宽，axios 的解析也换上了；之后 create 出来的实例带着它", async () => {
  net.setDefaultAutoSelectFamilyAttemptTimeout(250);
  axios.defaults.lookup = undefined;
  const boot = await import("./connect-attempt.boot.js");
  assert.equal(net.getDefaultAutoSelectFamilyAttemptTimeout(), 2000);
  assert.equal(axios.defaults.lookup, reachableLookup);
  assert.equal(axios.create({ timeout: 1000 }).defaults.lookup, reachableLookup, "网盘客户端都是 axios.create 出来的");
  assert.ok(boot.reachableLookup.message === null || typeof boot.reachableLookup.message === "string", "留给入口记启动日志");
});

test("API 和 Emby 代理两个进程的入口都 import 了它（取直链的是代理进程，漏了它播放照样偶发失败）", () => {
  for (const entry of ["index.ts", "proxy.ts"]) {
    const source = fs.readFileSync(new URL(`../${entry}`, import.meta.url), "utf8");
    assert.match(source, /^import (\{ reachableLookup \} from )?"\.\/lib\/connect-attempt\.boot\.js";$/m, entry);
  }
});

test("启动日志只由 API 进程说一次", () => {
  const read = (entry: string) => fs.readFileSync(new URL(`../${entry}`, import.meta.url), "utf8");
  assert.match(read("index.ts"), /if \(reachableLookup\.message\) logger\.info\(reachableLookup\.message\);/);
  assert.doesNotMatch(read("proxy.ts"), /reachableLookup/);
});

// ── 本机没有 IPv6 地址时，解析出来的公网 IPv6 地址不连 ──────────────────────

type Interfaces = ReturnType<typeof os.networkInterfaces>;
type Address = { address: string; family: number };

const v4 = (address: string, internal = false): os.NetworkInterfaceInfo => ({
  address,
  netmask: "255.255.0.0",
  family: "IPv4",
  mac: "00:00:00:00:00:00",
  internal,
  cidr: `${address}/16`,
});
const v6 = (address: string, internal = false): os.NetworkInterfaceInfo => ({
  address,
  netmask: "ffff:ffff:ffff:ffff::",
  family: "IPv6",
  mac: "00:00:00:00:00:00",
  internal,
  cidr: `${address}/64`,
  scopeid: 0,
});
const LOOPBACK = [v4("127.0.0.1", true), v6("::1", true)];

/** Docker 默认的网络：网卡只有 IPv4，回环上有 ::1。服务器上量到的就是这个样子 */
const DOCKER_BRIDGE: Interfaces = { lo: LOOPBACK, eth0: [v4("172.17.0.2")] };
/** 家里没有 IPv6 的局域网：网卡上只有自己生成的链路本地地址 */
const LINK_LOCAL_ONLY: Interfaces = { lo: LOOPBACK, eth0: [v4("192.168.1.20"), v6("fe80::1c2d:3eff:fe4f:5a6b")] };
/** 只有内网的 IPv6 地址（ULA）：Docker 开了 IPv6 的网络给容器的就是这种，靠宿主机做地址转换上公网 */
const ULA_ONLY: Interfaces = { lo: LOOPBACK, eth0: [v4("172.18.0.2"), v6("fd12:3456:789a::2"), v6("fe80::1")] };
/** 有公网 IPv6 的机器 */
const DUAL_STACK: Interfaces = { lo: LOOPBACK, eth0: [v4("192.168.1.20"), v6("2001:db8:1::20"), v6("fe80::1")] };
/** 没拿到地址的网卡：169.254.* 是系统自己填的，出不了门 */
const NO_USABLE_IPV4: Interfaces = { lo: LOOPBACK, eth0: [v4("169.254.10.20")] };
/** 只有 IPv6 的机器 */
const IPV6_ONLY: Interfaces = { lo: LOOPBACK, eth0: [v6("2001:db8:1::20"), v6("fe80::1")] };

const A1: Address = { address: "203.0.113.10", family: 4 };
const A2: Address = { address: "203.0.113.11", family: 4 };
const AAAA1: Address = { address: "2001:db8:aa::1", family: 6 };
const AAAA2: Address = { address: "2001:db8:aa::2", family: 6 };

test("哪些地址算公网 IPv6：只有 2000::/3；回环、链路本地、内网地址、IPv4 都不算", () => {
  for (const address of ["2001:db8::1", "2408:8000::1", "2a00:1450:4001::64", "3fff:ffff::1", "2000::"]) {
    assert.equal(isGlobalIPv6(address), true, address);
  }
  for (const address of ["::1", "::", "fe80::1", "fe80::1%eth0", "fd12:3456::1", "fc00::1", "::ffff:203.0.113.10", "64:ff9b::cb00:710a", "ff02::1", "1fff::1", "4000::1", "203.0.113.10", "", "not an address"]) {
    assert.equal(isGlobalIPv6(address), false, JSON.stringify(address));
  }
});

test("从网卡看本机有什么能出门的地址", () => {
  assert.deepEqual(localAddressFamilies(DOCKER_BRIDGE), { ipv4: true, ipv6: false }, "Docker 默认网络");
  assert.deepEqual(localAddressFamilies(LINK_LOCAL_ONLY), { ipv4: true, ipv6: false }, "只有链路本地");
  assert.deepEqual(localAddressFamilies({ lo: LOOPBACK, eth0: [v4("192.168.1.20"), v6("febf::1")] }), { ipv4: true, ipv6: false }, "fe80::/10 到 febf 为止");
  assert.deepEqual(localAddressFamilies(ULA_ONLY), { ipv4: true, ipv6: true }, "内网的 IPv6：可能经地址转换上得了公网，算有");
  assert.deepEqual(localAddressFamilies({ lo: LOOPBACK, eth0: [v4("192.168.1.20"), v6("fec0::1")] }), { ipv4: true, ipv6: true }, "链路本地以外的都算有");
  assert.deepEqual(localAddressFamilies(DUAL_STACK), { ipv4: true, ipv6: true }, "有公网 IPv6");
  assert.deepEqual(localAddressFamilies(NO_USABLE_IPV4), { ipv4: false, ipv6: false }, "169.254.* 不算有 IPv4");
  assert.deepEqual(localAddressFamilies(IPV6_ONLY), { ipv4: false, ipv6: true }, "只有 IPv6");
  assert.deepEqual(localAddressFamilies({ lo: LOOPBACK }), { ipv4: false, ipv6: false }, "回环不算");
  assert.deepEqual(localAddressFamilies({ lo: LOOPBACK, down: undefined }), { ipv4: false, ipv6: false }, "没有地址的网卡");
});

test("服务器上的样子（一个 IPv4 加一个公网 IPv6，本机没有 IPv6 地址）：只剩 IPv4，Node 就不再给它挂限时", () => {
  assert.deepEqual(dropUnreachableIPv6([A1, AAAA1], () => localAddressFamilies(DOCKER_BRIDGE)), [A1]);
  assert.deepEqual(dropUnreachableIPv6([A1, AAAA1], () => localAddressFamilies(LINK_LOCAL_ONLY)), [A1]);
});

test("几个 IPv4 夹着 IPv6：IPv4 都留着、顺序不变，坏一个还能换下一个", () => {
  const local = () => localAddressFamilies(DOCKER_BRIDGE);
  assert.deepEqual(dropUnreachableIPv6([A1, AAAA1, A2, AAAA2], local), [A1, A2]);
  assert.deepEqual(dropUnreachableIPv6([AAAA1, A2, A1], local), [A2, A1]);
});

test("这些情况原样返回，一个都不去", () => {
  const bridge = () => localAddressFamilies(DOCKER_BRIDGE);
  const unchanged = (addresses: Address[], local: () => ReturnType<typeof localAddressFamilies>, why: string) =>
    assert.equal(dropUnreachableIPv6(addresses, local), addresses, why);
  unchanged([A1, AAAA1], () => localAddressFamilies(DUAL_STACK), "本机有公网 IPv6");
  unchanged([A1, AAAA1], () => localAddressFamilies(ULA_ONLY), "本机有内网的 IPv6：经地址转换上得了公网的就是这个样子，IPv4 不通时还指望它");
  unchanged([A1, AAAA1], () => localAddressFamilies(IPV6_ONLY), "本机没有 IPv4：去掉 IPv6 就没路了");
  unchanged([A1, AAAA1], () => localAddressFamilies(NO_USABLE_IPV4), "本机的 IPv4 出不了门");
  unchanged([AAAA1, AAAA2], bridge, "域名只有 IPv6：去掉就没地址了");
  unchanged([A1, A2], bridge, "域名只有 IPv4");
  unchanged([{ address: "::1", family: 6 }, { address: "127.0.0.1", family: 4 }], bridge, "localhost：只听 ::1 的服务还得连得上");
  unchanged([{ address: "192.168.1.5", family: 4 }, { address: "fd12:3456::5", family: 6 }], bridge, "内网的 IPv6 地址");
  unchanged([{ address: "192.168.1.5", family: 4 }, { address: "fe80::5", family: 6 }], bridge, "链路本地的 IPv6 地址");
  unchanged([], bridge, "空的");
});

test("结果里没有可去的地址就不去读网卡", () => {
  const never = () => assert.fail("不该读网卡");
  dropUnreachableIPv6([A1, A2], never);
  dropUnreachableIPv6([AAAA1], never);
  dropUnreachableIPv6([{ address: "::1", family: 6 }, { address: "127.0.0.1", family: 4 }], never);
});

/** 假的解析：记下每次被问的参数，照 dns.lookup 的规矩回（all 回数组，否则回头一个） */
function fakeResolve(answer: Address[] | Error) {
  const calls: Array<{ hostname: string; options: Record<string, unknown> }> = [];
  const resolve = (hostname: string, options: { all?: boolean }, callback: (err: Error | null, address?: unknown, family?: number) => void) => {
    calls.push({ hostname, options: { ...options } });
    if (answer instanceof Error) return callback(answer);
    if (options.all) return callback(null, answer.map((a) => ({ ...a })));
    return callback(null, answer[0].address, answer[0].family);
  };
  return { resolve: resolve as never, calls };
}

/** 把回调式的 lookup 调一次，拿回它交给回调的东西 */
function ask(lookup: typeof reachableLookup, hostname: string, options: Record<string, unknown>) {
  return new Promise<{ err: Error | null; address: unknown; family: unknown }>((resolve) => {
    lookup(hostname, options, (err, address, family) => resolve({ err, address, family }));
  });
}

test("lookup：Node 要全部地址时（逐个尝试用的），回去掉以后的那一串", async () => {
  const { resolve, calls } = fakeResolve([A1, AAAA1]);
  const lookup = createReachableLookup({ resolve, interfaces: () => DOCKER_BRIDGE });
  const got = await ask(lookup, "drive.example.com", { family: 0, hints: 1024, all: true });
  assert.equal(got.err, null);
  assert.deepEqual(got.address, [A1]);
  assert.deepEqual(calls, [{ hostname: "drive.example.com", options: { family: 0, hints: 1024, all: true } }], "别的参数原样带给系统的解析");
});

test("lookup：只要一个地址时，回去掉以后的头一个（IPv6 排在前面也拿得到 IPv4）", async () => {
  const { resolve, calls } = fakeResolve([AAAA1, A1]);
  const lookup = createReachableLookup({ resolve, interfaces: () => DOCKER_BRIDGE });
  const got = await ask(lookup, "drive.example.com", { family: 0, hints: 1024 });
  assert.deepEqual(got, { err: null, address: A1.address, family: 4 });
  assert.equal(calls[0].options.all, true, "自己问全部，才挑得出能用的");
});

test("lookup：本机有 IPv6 地址的（公网的、内网的都算），结果和系统的解析一模一样", async () => {
  for (const interfaces of [DUAL_STACK, ULA_ONLY]) {
    const { resolve } = fakeResolve([AAAA1, A1]);
    const lookup = createReachableLookup({ resolve, interfaces: () => interfaces });
    assert.deepEqual((await ask(lookup, "drive.example.com", { all: true })).address, [AAAA1, A1]);
    assert.deepEqual(await ask(lookup, "drive.example.com", {}), { err: null, address: AAAA1.address, family: 6 });
  }
});

test("lookup：调用方指定了只要哪一族的，原样交给系统的解析", async () => {
  for (const family of [4, 6, "IPv4", "IPv6"]) {
    const { resolve, calls } = fakeResolve([AAAA1]);
    const lookup = createReachableLookup({ resolve, interfaces: () => assert.fail("不该读网卡") });
    const got = await ask(lookup, "drive.example.com", { family });
    assert.deepEqual(got, { err: null, address: AAAA1.address, family: 6 }, String(family));
    assert.deepEqual(calls, [{ hostname: "drive.example.com", options: { family } }], String(family));
  }
});

test("lookup：解析出错原样传出去", async () => {
  const failure = Object.assign(new Error("getaddrinfo EAI_AGAIN drive.example.com"), { code: "EAI_AGAIN" });
  const lookup = createReachableLookup({ resolve: fakeResolve(failure).resolve, interfaces: () => DOCKER_BRIDGE });
  assert.equal((await ask(lookup, "drive.example.com", { all: true })).err, failure);
  assert.equal((await ask(lookup, "drive.example.com", {})).err, failure);
});

test("lookup：解析没按要求回一串、只回了一个地址的，原样传出去，地址族不能丢", async () => {
  const single = ((_hostname: string, _options: unknown, callback: (err: null, address: string, family: number) => void) =>
    callback(null, AAAA1.address, 6)) as never;
  const lookup = createReachableLookup({ resolve: single, interfaces: () => DOCKER_BRIDGE });
  assert.deepEqual(await ask(lookup, "drive.example.com", {}), { err: null, address: AAAA1.address, family: 6 });
});

test("lookup：读网卡出错当成不知道，原样返回，不能把请求弄丢", async () => {
  const { resolve } = fakeResolve([A1, AAAA1]);
  const lookup = createReachableLookup({
    resolve,
    interfaces: () => {
      throw new Error("uv_interface_addresses returned EPERM");
    },
  });
  assert.deepEqual(await ask(lookup, "drive.example.com", { all: true }), { err: null, address: [A1, AAAA1], family: undefined });
});

test("真发一次请求：解析出「一个 IPv4 加一个公网 IPv6」时，没装是逐个尝试（前面的挂限时），装了是直接连", async (t) => {
  const server = http.createServer((_req, res) => res.end("ok"));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const { port } = server.address() as net.AddressInfo;
  const answer = [{ address: "127.0.0.1", family: 4 }, AAAA1];
  const systemLookup = fakeResolve(answer).resolve;
  const attempted = async (lookup: unknown) => {
    const agent = new http.Agent({ keepAlive: false });
    try {
      const res = await axios.get(`http://slow.example.com:${port}/`, { lookup: lookup as never, httpAgent: agent, proxy: false, timeout: 5000 });
      assert.equal(res.data, "ok");
      // Node 只在逐个尝试时才给 socket 记这个属性；只有一个地址时直接连，没有它，也就没有那个限时
      return (res.request.socket as net.Socket).autoSelectFamilyAttemptedAddresses;
    } finally {
      agent.destroy();
    }
  };
  assert.deepEqual(await attempted(systemLookup), [`127.0.0.1:${port}`], "没装：两个地址，逐个尝试");
  const lookup = createReachableLookup({ resolve: systemLookup, interfaces: () => DOCKER_BRIDGE });
  assert.equal(await attempted(lookup), undefined, "装了：只剩一个地址，直接连");
  for (const interfaces of [DUAL_STACK, ULA_ONLY]) {
    const unchanged = createReachableLookup({ resolve: systemLookup, interfaces: () => interfaces });
    assert.deepEqual(await attempted(unchanged), [`127.0.0.1:${port}`], "本机有 IPv6 地址的不变");
  }
});

test("装上以后的启动日志：本机没有 IPv6 地址的说一声，别的不说", () => {
  const defaults: { lookup?: unknown } = {};
  assert.deepEqual(installReachableLookup(defaults as never, () => DOCKER_BRIDGE), {
    message: "本机没有 IPv6 地址（链路本地的不算）：域名解析出来的公网 IPv6 地址不连，只连 IPv4",
  });
  assert.equal(defaults.lookup, reachableLookup);
  assert.deepEqual(installReachableLookup({} as never, () => LINK_LOCAL_ONLY), { message: "本机没有 IPv6 地址（链路本地的不算）：域名解析出来的公网 IPv6 地址不连，只连 IPv4" });
  assert.deepEqual(installReachableLookup({} as never, () => DUAL_STACK), { message: null });
  assert.deepEqual(installReachableLookup({} as never, () => ULA_ONLY), { message: null });
  assert.deepEqual(installReachableLookup({} as never, () => IPV6_ONLY), { message: null });
  assert.deepEqual(installReachableLookup({} as never, () => NO_USABLE_IPV4), { message: null });
  const broken = {} as { lookup?: unknown };
  assert.deepEqual(
    installReachableLookup(broken as never, () => {
      throw new Error("EPERM");
    }),
    { message: null },
    "读不到网卡：不说，但照样装上",
  );
  assert.equal(broken.lookup, reachableLookup);
});
