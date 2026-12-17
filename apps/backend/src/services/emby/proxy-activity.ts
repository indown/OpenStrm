/**
 * 播放代理最近见过哪些设备、302 过什么。引导和体检靠它知道第一部片放出来了没有、谁连错了端口：
 * Emby 的会话列表里有、代理没见过的，就是直接连的 Emby。
 *
 * 记在代理进程的内存里，重启就没了。API 进程经 routes/proxy/activity.ts 那个只认自己人的地址来问。
 */
import { LRUCache } from "lru-cache";
import { clientContext } from "../resolve/route-rules.js";
import { safeDecode } from "../strm/naming.js";
import { clientApiKey } from "./api.js";

export interface ProxyDevice {
  id: string;
  client: string;
  name: string;
}

export interface ProxyPlay extends ProxyDevice {
  at: number;
  itemId: string;
}

export interface ProxyActivity {
  /** 起来多久了（毫秒）。比这更早的它不记得，不能拿「没见过」说事 */
  upMs: number;
  devices: ProxyDevice[];
  /** 最近的在前 */
  plays: ProxyPlay[];
}

export const ACTIVITY_PATH = "/_openstrm/activity";

/** Fastify 请求里用得上的那一点 */
interface RequestLike {
  query?: unknown;
  headers: Record<string, string | string[] | undefined>;
}

const DAY_MS = 24 * 60 * 60_000;
const PLAYS_MAX = 20;

const devices = new LRUCache<string, ProxyDevice>({ max: 500, ttl: DAY_MS });
/** 取流的请求常常只带令牌、不说自己是谁：同一个令牌之前报过的设备就是它 */
const deviceByToken = new LRUCache<string, string>({ max: 1000, ttl: DAY_MS });
let plays: ProxyPlay[] = [];
let startedAt = Date.now();

const text = (value: unknown): string => {
  const raw = Array.isArray(value) ? value[0] : value;
  return typeof raw === "string" ? safeDecode(raw) : "";
};

/** 记下这个请求是哪台设备发的；看不出来是 null */
export function noteDevice(request: RequestLike): ProxyDevice | null {
  const query = (request.query ?? {}) as Record<string, unknown>;
  const token = clientApiKey(query, request.headers);
  const said = clientContext(query, request.headers);
  const id = text(said.deviceId ?? query.DeviceId ?? query.deviceId ?? request.headers["x-emby-device-id"]) || (token && deviceByToken.get(token)) || "";
  if (!id) return null;
  const known = devices.get(id);
  const device = {
    id,
    client: text(said.client ?? request.headers["x-emby-client"]) || known?.client || "",
    name: text(said.deviceName ?? request.headers["x-emby-device-name"]) || known?.name || "",
  };
  devices.set(id, device);
  if (token) deviceByToken.set(token, id);
  return device;
}

/** 302 给了一个直链。拖进度条、分段取流每次都会来：同一台设备放同一部只留一条，时间往后挪 */
export function notePlay(request: RequestLike, itemId: string): void {
  const device = noteDevice(request) ?? { id: "", client: "", name: text(request.headers["user-agent"]).slice(0, 80) };
  const rest = plays.filter((p) => p.itemId !== itemId || p.id !== device.id);
  plays = [{ ...device, at: Date.now(), itemId }, ...rest].slice(0, PLAYS_MAX);
}

export const proxyActivity = (): ProxyActivity => ({ upMs: Date.now() - startedAt, devices: [...devices.values()], plays });

/** 仅供测试。upMs：当作已经起来了这么久 */
export function resetProxyActivity(upMs = DAY_MS): void {
  devices.clear();
  deviceByToken.clear();
  plays = [];
  startedAt = Date.now() - upMs;
}
