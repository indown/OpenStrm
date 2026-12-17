/**
 * 设置页 Emby 一节的「检查连接」和「自动找」。
 *
 * 填错了当场看不出来：地址错了是 8091 打不开，Key 错了是刷新媒体库、入库通知悄悄不干活，都得等播不了才发现。
 * 所以地址和 Key 分开说，地址还要分清是连不上、那头不是 Emby，还是填成了我们自己的代理端口。
 *
 * 先不带 Key 问 /System/Info/Public（Emby 登录前就能问），认出是 Emby 才把 Key 发过去：
 * 地址手滑填成别的服务时，不把 Key 交给它。存着的 Key 更严：地址和存着的不是同一台就不发——
 * 公开信息谁都装得像，挡不住有意来套 Key 的。和保存设置、PanSou 的密码一个规矩。
 */
import type { EmbyCheckResult, EmbyFound } from "@openstrm/shared";
import { readAppSettings } from "../../db/repositories/settings.js";
import { messageOf } from "../../lib/errors.js";
import { isMasked } from "../../lib/secrets.js";
import { CHECK_HEADER, embyBaseOf, PROXY_HEADER, sameEmbyServer } from "./api.js";

const CHECK_TIMEOUT_MS = 8_000;
/** 自动找是几个地址一起试，多半都不通，不用等太久 */
const DETECT_TIMEOUT_MS = 3_000;

type Probe =
  | { kind: "emby"; id: string; name: string; version: string }
  | { kind: "jellyfin" }
  /** 我们自己的代理 */
  | { kind: "self" }
  /** 回了个跳转；to 是跳去的地址 */
  | { kind: "moved"; to: string }
  | { kind: "other"; status: number }
  | { kind: "down"; message: string };

/** 没起过名字的 Docker 版 Emby 拿容器 id 当服务器名。念出来只会让人纳闷，当它没有名字 */
const CONTAINER_ID = /^[0-9a-f]{12}$/;

/** 连不上的原因换成人话。fetch 的原话都是「fetch failed」，真正的原因在 cause 里 */
function downMessage(url: string, err: unknown, timeoutMs: number): string {
  if (err instanceof Error && err.name === "TimeoutError") return `${timeoutMs / 1000} 秒没有回应：地址不对，或者被防火墙挡住了`;
  const cause = err instanceof Error ? (err.cause as { code?: unknown; message?: unknown } | undefined) : undefined;
  const code = typeof cause?.code === "string" ? cause.code : "";
  const { hostname, host } = new URL(url);
  // OpenStrm 多半跑在容器里，这两个名字是最常填、也最常填不对的
  const hint =
    hostname === "host.docker.internal"
      ? "。Linux 上要给 OpenStrm 的容器加 extra_hosts 才认得这个名字"
      : ["localhost", "127.0.0.1", "[::1]"].includes(hostname)
        ? "。OpenStrm 跑在容器里的话，这个地址指的是容器自己，换成 Emby 那台机器的局域网地址"
        : "";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return `找不到 ${hostname} 这台机器${hint}`;
  if (code === "ECONNREFUSED") return `${host} 上没有程序在听：端口不对，或者 Emby 没开${hint}`;
  if (code === "UND_ERR_CONNECT_TIMEOUT") return `连不上 ${host}：地址不对，或者被防火墙挡住了${hint}`;
  return `连不上：${code || (typeof cause?.message === "string" && cause.message) || messageOf(err)}${hint}`;
}

async function probe(url: string, timeoutMs: number): Promise<Probe> {
  let res: Response;
  let body: Record<string, unknown> | null;
  try {
    res = await fetch(`${url}/System/Info/Public`, {
      headers: { Accept: "application/json", [CHECK_HEADER]: "1" },
      // 不跟着跳：播放代理不跟（会把 301 原样给播放器，播放器就绕过代理直连 Emby 了），刷新媒体库的 POST 跳一次会变成 GET。
      // 这里跟过去说「连上了」，实际用起来是坏的
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel();
      return { kind: "moved", to: new URL(location, res.url || url).href };
    }
    // 不是 JSON 的（别的网站的首页）也算有回应，只是那头不是 Emby
    body = await res.json().catch((err: unknown) => {
      if (err instanceof SyntaxError) return null;
      throw err;
    });
  } catch (err) {
    return { kind: "down", message: downMessage(url, err, timeoutMs) };
  }
  if (res.headers.get(PROXY_HEADER)) return { kind: "self" };
  const text = (key: string): string => (typeof body?.[key] === "string" ? (body[key] as string) : "");
  if (!res.ok || !text("Id") || !text("Version")) return { kind: "other", status: res.status };
  // Jellyfin 的同名接口长得一样，只多一个 ProductName
  if (/jellyfin/i.test(text("ProductName"))) return { kind: "jellyfin" };
  const name = text("ServerName");
  return { kind: "emby", id: text("Id"), name: CONTAINER_ID.test(name) ? "" : name, version: text("Version") };
}

function addressResult(url: string, found: Probe): EmbyCheckResult["address"] {
  switch (found.kind) {
    case "emby":
      return { ok: true, message: `连上了：${found.name || "Emby"}，版本 ${found.version}` };
    case "jellyfin":
      return { ok: false, message: "那头是 Jellyfin，不是 Emby：302 代理按 Emby 的接口写的，没在 Jellyfin 上验过" };
    case "self":
      return { ok: false, message: "这是 OpenStrm 自己的播放代理，填它会一直绕圈。要填 Emby 自己的地址，端口默认是 8096" };
    case "moved": {
      // 还是同一个接口，只是换了协议或主机：要填的就是它前面那一截
      const suffix = "/System/Info/Public";
      const { origin, pathname } = new URL(found.to);
      return pathname.endsWith(suffix)
        ? { ok: false, message: `这个地址会跳到 ${origin}${pathname.slice(0, -suffix.length)}，播放代理不跟着跳，地址直接填它` }
        : { ok: false, message: `这个地址会跳到 ${origin}${pathname}，多半是反代的登录页：OpenStrm 要能不登录直接访问到 Emby` };
    }
    case "down":
      return { ok: false, message: found.message };
    case "other": {
      // 从浏览器地址栏整段复制过来的
      const { origin, pathname } = new URL(url);
      const hint = /\/web(\/|$)/i.test(pathname) ? `。地址只填到端口为止：${origin}` : "";
      return { ok: false, message: `有回应，但那头不是 Emby（HTTP ${found.status}）${hint}` };
    }
  }
}

async function checkKey(url: string, apiKey: string): Promise<EmbyCheckResult["key"]> {
  try {
    const res = await fetch(`${url}/System/Info`, {
      headers: { Accept: "application/json", "X-Emby-Token": apiKey },
      redirect: "manual",
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    await res.body?.cancel();
    if (res.ok) return { ok: true, message: "API Key 可用" };
    if (res.status === 401 || res.status === 403) return { ok: false, message: `API Key 不对：Emby 不认（HTTP ${res.status}）` };
    return { ok: false, message: `验 API Key 时 Emby 回了 HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, message: downMessage(url, err, CHECK_TIMEOUT_MS) };
  }
}

/** 用表单里还没保存的值查；Key 没给、还是掩码的用存着的那个。不抛错，哪一段不行写在那一段的 message 里 */
export async function checkEmby(input: { url?: string; apiKey?: string } = {}): Promise<EmbyCheckResult> {
  const saved = readAppSettings().emby;
  const url = embyBaseOf(input.url ?? saved?.url);
  const useSaved = input.apiKey === undefined || isMasked(input.apiKey);
  const heldBack = useSaved && Boolean(saved?.apiKey?.trim()) && !sameEmbyServer(url, saved?.url);
  const apiKey = heldBack ? "" : ((useSaved ? saved?.apiKey : input.apiKey) ?? "").trim();
  const bad = (message: string): EmbyCheckResult => ({
    address: { ok: false, message },
    key: { ok: false, message: "地址还没通，API Key 先不验" },
  });
  if (!url) return bad("还没填 Emby 地址");
  if (!/^https?:\/\//i.test(url) || !URL.canParse(url)) return bad("地址要写全，比如 http://192.168.1.10:8096");
  const found = await probe(url, CHECK_TIMEOUT_MS);
  const address = addressResult(url, found);
  if (found.kind !== "emby") return bad(address.message);
  const server = { name: found.name, version: found.version };
  if (heldBack) return { address, server, key: { ok: false, message: "地址改了：存着的 Key 不会发给新地址，把 Key 重新填一遍再检查" } };
  if (!apiKey) return { address, server, key: { ok: false, message: "还没填 API Key：到 Emby 管理后台的「API 密钥」里新建一个" } };
  return { address, server, key: await checkKey(url, apiKey) };
}

/**
 * 「自动找」要试的地址，排前面的优先：同一份 compose 里的服务名、宿主机的两种写法，
 * 再是打开管理界面用的那个主机（Emby 多半和 OpenStrm 在同一台 NAS 上），最后是没跑在容器里时的本机
 */
export function embyCandidates(host?: string): string[] {
  const hosts = ["emby", "host.docker.internal", "172.17.0.1", ...(host ? [host] : []), "127.0.0.1"];
  return [...new Set(hosts)].map((h) => `http://${h}:8096`);
}

/** 几个地址一起试，认出来的列出来；同一个 Emby 从几个地址都通的只留排最前的那个 */
export async function detectEmby(urls: string[]): Promise<EmbyFound[]> {
  const probes = await Promise.all(urls.map((url) => probe(url, DETECT_TIMEOUT_MS)));
  const seen = new Set<string>();
  const found: EmbyFound[] = [];
  probes.forEach((p, i) => {
    if (p.kind !== "emby" || seen.has(p.id)) return;
    seen.add(p.id);
    found.push({ url: urls[i]!, name: p.name, version: p.version });
  });
  return found;
}
