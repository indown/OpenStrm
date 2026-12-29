import axios from "axios";

/**
 * 换多少次都一样的失败：远端明确回答"没有这个对象"、凭据缺失、账号类型不支持之类。
 * 重试策略（取直链、下载）见到它就直接放弃，别再拿同一个请求白等几轮。
 */
export class PermanentError extends Error {
  /** cause：包着的网盘错误（比如 OpenList 取文件信息回的 401），分类器要看它的状态码 */
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "PermanentError";
  }
}

/**
 * 错误的文本：Error 取 message，其它转成字符串。
 * message 是空的也有：域名解析出几个地址（v4 + v6）、一个都连不上时 Node 抛的是 AggregateError，message 是空串，
 * axios 原样带出来（2026-12-28：监控页上的「网盘不可用：，请检查 cookie」）。这种取错误码（生产机上抓到的是 ETIMEDOUT），再没有取名字
 */
export function messageOf(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  if (err.message) return err.message;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" && code ? code : err.name || "Error";
}

/** 连不上的几种：DNS 查不到、被拒、被重置、网络不通。和超时一样是网络层的事，过一会儿多半就好 */
const CONNECT_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EPIPE", "ENETUNREACH", "EHOSTUNREACH", "ERR_NETWORK"]);

/**
 * 等到超时都没回话：不是回了错误码、不是被取消。axios 的超时码，或者只在文案里说了 timeout 的那种。
 * 系统给的 ETIMEDOUT（连接没建起来）这里也算：115 扫码的长轮询靠它把这种当成「没变化」接着等。
 * 给人看的话在 networkErrorText 里分开说
 */
export function isTimeoutError(err: unknown): boolean {
  if (!axios.isAxiosError(err) || err.response || axios.isCancel(err)) return false;
  const code = err.code ?? "";
  return code === "ECONNABORTED" || code === "ETIMEDOUT" || /timeout/i.test(err.message);
}

/**
 * 连接没建起来就超时了：系统给的 ETIMEDOUT，出在 connect 那一步，请求没发出去。和 axios 自己计时到点不是一回事，
 * 往往当秒就失败，和请求配置里的超时没有关系。两种样子（axios 把原来的错误放在 cause 里）：
 *   - 只有一个地址的：cause 的 syscall 是 connect，message 是「connect ETIMEDOUT 地址:端口」；
 *   - 域名解析出几个地址、每个只等一小会儿的（connect-attempt.ts）：cause 是 AggregateError，message 是空的。
 * 连接建起来之后才超时的（read ETIMEDOUT）不算：请求多半已经到了那头，不能说成连不上
 */
export function isConnectTimeout(err: unknown): boolean {
  if (!axios.isAxiosError(err) || err.response || err.code !== "ETIMEDOUT") return false;
  const cause = err.cause as { syscall?: unknown; errors?: unknown } | undefined;
  return cause?.syscall === "connect" || Array.isArray(cause?.errors) || /^connect ETIMEDOUT\b/.test(err.message);
}

/**
 * 网络层的失败换成给人看的话：axios 的原话是英文，「timeout of 30000ms exceeded」原样给用户看不懂。
 * 超时说几秒没回应，连不上说连不上；接口回了话的（有响应）、不是 axios 的错误回 null，调用方照旧用 messageOf。
 * 默认带「稍后再试」、原话放括号里留底（给要人自己重试的报错用）；brief 只要原因本身（系统自己会再试的地方，比如复制后的去向）
 */
export function networkErrorText(err: unknown, opts: { brief?: boolean } = {}): string | null {
  if (!axios.isAxiosError(err) || err.response || axios.isCancel(err)) return null;
  const code = err.code ?? "";
  const unreachable = (): string => (opts.brief ? `连不上网盘接口（${code}）` : `连不上网盘接口（${code}），稍后再试`);
  // 生产机上，当秒就失败的连接被说成过「网盘接口 30 秒没有回应」
  if (isConnectTimeout(err)) return unreachable();
  if (isTimeoutError(err)) {
    // 秒数只在 axios 自己计时到点时才说（那是真等满了）；系统给的超时（read ETIMEDOUT）等了多久不是配置里那个数
    const own = code === "ECONNABORTED" || /timeout/i.test(err.message);
    const ms = err.config?.timeout;
    const secs = own && typeof ms === "number" && ms > 0 ? ` ${Math.round(ms / 1000)} 秒` : "";
    return opts.brief ? `网盘接口${secs}没有回应` : `网盘接口${secs}没有回应，稍后再试（${err.message}）`;
  }
  if (CONNECT_CODES.has(code)) return unreachable();
  return null;
}

/**
 * 是不是被 AbortSignal 中止的。取消任务后它会以三种样子落到调用方手里：
 * 排在限流器里的请求是 `signal.throwIfAborted()` 抛的 DOMException，timers/promises 的 sleep
 * 抛 Node 自己的 AbortError（都叫 AbortError），正在飞的请求则是 axios 翻译成的 CanceledError。
 * 这些都是调用方自己掐的：不值得重试，也不该按错误记日志。
 */
export function isAbortError(err: unknown): boolean {
  if (axios.isCancel(err)) return true;
  return typeof err === "object" && err !== null && (err as { name?: unknown }).name === "AbortError";
}
