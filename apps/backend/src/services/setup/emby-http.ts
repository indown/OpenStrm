/**
 * 引导和体检要问 Emby 的几个接口。都带着存好的地址和 Key（emby/api.ts 的 embyConfigured），
 * 不跟着跳转：理由和 emby/check.ts 一样，会跳走的地址播放代理用不了。
 */
import { readAppSettings } from "../../db/repositories/settings.js";
import { messageOf } from "../../lib/errors.js";
import { HttpError, upstreamError } from "../../lib/http-error.js";
import { embyConfigured } from "../emby/api.js";

const TIMEOUT_MS = 10_000;

export interface EmbyReply {
  status: number;
  /** 回的是 JSON 就是解析好的，不是就是原文 */
  body: unknown;
  /** Emby 那台机器现在几点（毫秒）；没给就是这边的时间 */
  now: number;
}

export async function embyCall(
  target: { base: string; headers: Record<string, string> },
  path: string,
  init: { method?: "GET" | "POST"; body?: unknown; timeoutMs?: number } = {},
): Promise<EmbyReply> {
  const res = await fetch(`${target.base}${path}`, {
    method: init.method ?? "GET",
    headers: { Accept: "application/json", ...target.headers, ...(init.body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    redirect: "manual",
    signal: AbortSignal.timeout(init.timeoutMs ?? TIMEOUT_MS),
  });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* Emby 出错时回的是一句话 */
  }
  return { status: res.status, body, now: Date.parse(res.headers.get("date") ?? "") || Date.now() };
}

/** 用存着的地址和 Key 问。直接读库，不用 embyConfigured 默认的那份缓存：刚换一台 Emby 的那一秒里，缓存还是旧的那台 */
export async function emby(path: string, init?: Parameters<typeof embyCall>[2]): Promise<EmbyReply> {
  const cfg = embyConfigured(readAppSettings());
  if (!cfg) throw new HttpError(400, "还没连上 Emby");
  try {
    return await embyCall({ base: cfg.base, headers: { "X-Emby-Token": cfg.apiKey } }, path, init);
  } catch (err) {
    // fetch 的原话都是「fetch failed」，原因在 cause 里
    const cause = err instanceof Error ? (err.cause as { code?: string } | undefined)?.code : undefined;
    throw upstreamError(`Emby 没有回应：${cause ?? messageOf(err)}`);
  }
}

export const ok = (r: EmbyReply): boolean => r.status >= 200 && r.status < 300;
/** Emby 自己说的原因，给人看的：只要一句话，别把一整页 HTML 贴出来 */
export const saidBy = (r: EmbyReply): string =>
  typeof r.body === "string" && r.body.trim() && !r.body.trimStart().startsWith("<") ? r.body.trim().slice(0, 200) : `HTTP ${r.status}`;
