/**
 * 出站请求走环境变量里的代理：HTTP_PROXY / HTTPS_PROXY / NO_PROXY（大小写都认）。issue #15。
 *
 * axios 自己也认这几个变量，但它对 https 地址的做法是把整条 URL 当成路径、用明文 HTTP 发给代理
 * （`GET https://api.themoviedb.org/… HTTP/1.1`），不走 CONNECT 隧道。常见的代理（clash / mihomo / v2ray 的 HTTP 入口）
 * 只认 CONNECT，收到这种请求直接断开：照文档设了 HTTPS_PROXY，TMDB、Telegram、GitHub 一样连不上（ECONNRESET）。
 * 再加 NODE_USE_ENV_PROXY=1 让 Node 自己走代理，又和 axios 的处理撞在一起——axios 已经把请求改成发给代理的了，
 * Node 那边核对 Host 头对不上，报「Host in options.headers must match the request authority」。
 *
 * 这里把这件事交给 Node 自带的实现（24.5 起 http.Agent 的 proxyEnv：https 走 CONNECT 隧道，认 NO_PROXY）：
 * 给 axios 配上带 proxyEnv 的 agent，同时关掉 axios 自己的代理处理。
 *   - 只管 axios 发的请求，和原来 axios 认代理的范围一样。fetch（连本机 / 内网的 Emby）照旧直连：
 *     让它也走代理的话，设了 HTTP_PROXY、又没把 Emby 写进 NO_PROXY 的人播放代理就断了；
 *   - 用户自己设了 NODE_USE_ENV_PROXY=1 的（那是 Node 对全局 agent 和 fetch 的处理）两边不打架；
 *   - 没设代理变量的什么都不动；Node 太老（没有 proxyEnv）的也不动，留着 axios 原来的处理，说一声；
 *   - 只设了 ALL_PROXY 的（axios 原来也认它）当成 http 和 https 都走它；socks 代理两边都不支持。
 *
 * 要在别的模块用 axios 之前装好（axios.create 会把当时的默认值抄走）：两个进程入口的第一条 import 是 outbound-proxy.boot.ts。
 */
import http from "node:http";
import https from "node:https";
import axios from "axios";

type Env = Record<string, string | undefined>;

/** http.Agent 从这个版本起认 proxyEnv */
const MIN_NODE: readonly [number, number] = [24, 5];

/** 变量里的一个代理地址：没写协议的补上 http://（curl、axios 都这么认）；不是 http / https 代理的（socks）不要 */
function proxyUrl(raw: string): string {
  const text = raw.trim();
  if (!text) return "";
  const full = text.includes("://") ? text : `http://${text}`;
  try {
    return /^https?:$/i.test(new URL(full).protocol) ? full : "";
  } catch {
    return "";
  }
}

/**
 * 环境变量里的代理设置，整理成给 Agent 的 proxyEnv（只有大写的三个键）；一个能用的代理都没设是 null。
 * 小写的优先（和 curl、Node 自己的规矩一样）
 */
export function proxyEnvOf(env: Env = process.env): Record<string, string> | null {
  const pick = (name: string): string => env[name.toLowerCase()]?.trim() || env[name]?.trim() || "";
  const all = proxyUrl(pick("ALL_PROXY"));
  const httpProxy = proxyUrl(pick("HTTP_PROXY")) || all;
  const httpsProxy = proxyUrl(pick("HTTPS_PROXY")) || all;
  if (!httpProxy && !httpsProxy) return null;
  const noProxy = pick("NO_PROXY");
  return {
    ...(httpProxy ? { HTTP_PROXY: httpProxy } : {}),
    ...(httpsProxy ? { HTTPS_PROXY: httpsProxy } : {}),
    ...(noProxy ? { NO_PROXY: noProxy } : {}),
  };
}

/** 记日志用：代理地址里的用户名密码不往外写 */
export function maskProxyUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.username || u.password) {
      u.username = "***";
      u.password = "";
    }
    return u.toString().replace(/\/$/, "");
  } catch {
    return "（地址认不出）";
  }
}

function supportsProxyEnv(nodeVersion: string): boolean {
  const [major = 0, minor = 0] = nodeVersion.split(".").map(Number);
  return major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]);
}

export interface OutboundProxy {
  /** 装上了：axios 的请求由 Node 自带的代理支持带出去 */
  enabled: boolean;
  /** 给启动日志的一句：走哪个代理、哪些不走；没装上的说为什么。没设代理变量是空串 */
  message: string;
  /** 恢复原样（测试用） */
  uninstall(): void;
}

/** axios 默认配置里和代理有关的三项（测试里传一个 axios.create() 出来的实例的 defaults，不动全局的） */
type ProxyDefaults = Pick<typeof axios.defaults, "proxy" | "httpAgent" | "httpsAgent">;

/**
 * 环境变量里设了代理就装上：关掉 axios 自己的代理处理，换成带 proxyEnv 的 agent。
 * agent 的参数照 Node 的全局 agent（keepAlive、空闲 5 秒关）：没传 agent 时 axios 用的本来就是它
 */
export function installOutboundProxy(env: Env = process.env, defaults: ProxyDefaults = axios.defaults, nodeVersion: string = process.versions.node): OutboundProxy {
  const nothing = (message: string): OutboundProxy => ({ enabled: false, message, uninstall: () => {} });
  const proxyEnv = proxyEnvOf(env);
  if (!proxyEnv) {
    const set = ["ALL_PROXY", "HTTP_PROXY", "HTTPS_PROXY"].some((n) => env[n]?.trim() || env[n.toLowerCase()]?.trim());
    return nothing(set ? "环境变量里的代理不是 http:// 或 https:// 的（socks 代理用不了），出站请求不走代理" : "");
  }
  if (!supportsProxyEnv(nodeVersion)) {
    return nothing(`Node ${nodeVersion} 太老（要 ${MIN_NODE.join(".")} 以上），https 地址走不了常见的 HTTP 代理（它们只认 CONNECT）：升级 Node，或者用官方镜像`);
  }
  const before: ProxyDefaults = { proxy: defaults.proxy, httpAgent: defaults.httpAgent, httpsAgent: defaults.httpsAgent };
  const options = { keepAlive: true, scheduling: "lifo" as const, timeout: 5000, proxyEnv };
  const httpAgent = new http.Agent(options);
  const httpsAgent = new https.Agent(options);
  defaults.proxy = false;
  defaults.httpAgent = httpAgent;
  defaults.httpsAgent = httpsAgent;
  const parts = [
    proxyEnv.HTTPS_PROXY ? `https 地址走 ${maskProxyUrl(proxyEnv.HTTPS_PROXY)}` : "",
    proxyEnv.HTTP_PROXY ? `http 地址走 ${maskProxyUrl(proxyEnv.HTTP_PROXY)}` : "",
    proxyEnv.NO_PROXY ? `不走代理的：${proxyEnv.NO_PROXY}` : "",
  ].filter(Boolean);
  return {
    enabled: true,
    message: `出站请求按环境变量走代理：${parts.join("；")}`,
    uninstall: () => {
      Object.assign(defaults, before);
      httpAgent.destroy();
      httpsAgent.destroy();
    },
  };
}
