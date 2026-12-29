/**
 * 用例里要用的网络层错误，照真机上抓到的样子造。
 */
import { AxiosError, type InternalAxiosRequestConfig } from "axios";

/**
 * 域名解析出两个地址、Node 每个只等 250 毫秒（lib/connect-attempt.ts）：排在前面的 IPv4 没等到就被丢掉，
 * 后面的 IPv6 根本不通，抛 AggregateError，message 是空的，code 是 ETIMEDOUT。
 * axios 用 AxiosError.from 原样带出来，请求配置里带着 30 秒的超时——这里走的是同一条路。
 * 2026-12-28 在生产机上抓到的就是这个样子：name AggregateError、code ETIMEDOUT、message 空串、
 * cause.errors 两条（ETIMEDOUT/connect、ENETUNREACH/connect）。地址换成了文档专用的网段
 */
export function connectTimedOut(): AxiosError {
  const attempt = (message: string, code: string) => Object.assign(new Error(message), { code, syscall: "connect" });
  const tried = [attempt("connect ETIMEDOUT 192.0.2.1:443", "ETIMEDOUT"), attempt("connect ENETUNREACH 2001:db8::1:443", "ENETUNREACH")];
  const cause = Object.assign(new AggregateError(tried, ""), { code: "ETIMEDOUT" });
  return AxiosError.from(cause, undefined, { timeout: 30_000, headers: {} } as InternalAxiosRequestConfig);
}
