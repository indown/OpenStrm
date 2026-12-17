/**
 * API 进程问播放代理进程时带的口令。两个进程读的是同一个库，用登录令牌的签名密钥算出来，不用另外配。
 * 只认来源地址不够：反代和我们装在同一台机器上时，外面进来的请求看着也像是本机发的
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { resolveJwtSecret } from "../db/repositories/auth.js";

export const INTERNAL_HEADER = "x-openstrm-internal";

export const internalToken = (): string => createHmac("sha256", resolveJwtSecret()).update("openstrm:proxy-activity").digest("base64url");

export function isInternalToken(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const [given, want] = [Buffer.from(value), Buffer.from(internalToken())];
  return given.length === want.length && timingSafeEqual(given, want);
}
