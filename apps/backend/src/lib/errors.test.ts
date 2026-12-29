/**
 * isAbortError 要认得中止的三种样子：signal.throwIfAborted() 的 DOMException、
 * timers/promises 的 AbortError、axios 的 CanceledError；普通错误、PermanentError、超时不算。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/lib/errors.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { AxiosError, CanceledError, type AxiosResponse, type InternalAxiosRequestConfig } from "axios";
import axios from "axios";
import { connectTimedOut } from "../test/network-errors.js";
import { isAbortError, isConnectTimeout, isTimeoutError, messageOf, networkErrorText, PermanentError } from "./errors.js";

test("throwIfAborted 的 DOMException、timers/promises 的 AbortError、axios 的 CanceledError 都算中止", async () => {
  const ac = new AbortController();
  ac.abort();
  assert.equal(isAbortError(ac.signal.reason), true, "DOMException AbortError");
  const fromSleep = await sleep(1000, undefined, { signal: ac.signal }).then(() => null, (e: unknown) => e);
  assert.equal(isAbortError(fromSleep), true, "timers/promises 的 AbortError");
  assert.equal(isAbortError(new CanceledError("canceled")), true, "axios CanceledError");
});

test("普通错误、PermanentError、axios 超时不算中止", () => {
  assert.equal(isAbortError(new Error("boom")), false);
  assert.equal(isAbortError(new PermanentError("not found")), false);
  assert.equal(isAbortError(new AxiosError("timeout of 30000ms exceeded", "ECONNABORTED")), false);
  assert.equal(isAbortError(null), false);
  assert.equal(isAbortError("AbortError"), false);
});

test("networkErrorText：超时说几秒没回应、连不上说连不上，原话留在括号里；接口回了话的、不是网络层的回 null", () => {
  const config = { timeout: 30_000, headers: {} } as InternalAxiosRequestConfig;
  const timeout = new AxiosError("timeout of 30000ms exceeded", "ECONNABORTED", config);
  assert.equal(networkErrorText(timeout), "网盘接口 30 秒没有回应，稍后再试（timeout of 30000ms exceeded）");
  assert.equal(networkErrorText(new AxiosError("timeout of 30000ms exceeded", "ECONNABORTED")), "网盘接口没有回应，稍后再试（timeout of 30000ms exceeded）", "不知道超时设了多久就不说秒数");
  assert.equal(networkErrorText(new AxiosError("socket hang up", "ECONNRESET")), "连不上网盘接口（ECONNRESET），稍后再试");
  // 系统自己会再试的地方只要原因本身：不叫人「稍后再试」，也不带英文原话
  assert.equal(networkErrorText(timeout, { brief: true }), "网盘接口 30 秒没有回应");
  assert.equal(networkErrorText(new AxiosError("socket hang up", "ECONNRESET"), { brief: true }), "连不上网盘接口（ECONNRESET）");
  const res = { status: 500, statusText: "", headers: {}, config, data: "" } as AxiosResponse;
  assert.equal(networkErrorText(new AxiosError("Request failed with status code 500", "ERR_BAD_RESPONSE", config, null, res)), null, "接口回了话：不是网络层的事");
  assert.equal(networkErrorText(new CanceledError("canceled")), null, "自己掐的不算");
  assert.equal(networkErrorText(new Error("timeout")), null, "不是 axios 的错误不猜");
});

test("networkErrorText：连接没建起来的 ETIMEDOUT 是连不上，不套 axios 的超时秒数（生产机：当秒就失败，说的却是「30 秒没有回应」）", () => {
  const config = { timeout: 30_000, headers: {} } as InternalAxiosRequestConfig;
  // 域名解析出两个地址，Node 每个只等 250 毫秒：排在前面的没等到就被丢掉，后面的不通，抛 AggregateError，message 是空的。
  // 造出来的和生产机上抓到的一样（test/network-errors.ts）
  const aggregate = connectTimedOut();
  assert.deepEqual([aggregate.name, aggregate.code, aggregate.message, aggregate.config?.timeout], ["AggregateError", "ETIMEDOUT", "", 30_000], "和抓到的一个样子");
  assert.equal(networkErrorText(aggregate, { brief: true }), "连不上网盘接口（ETIMEDOUT）");
  assert.equal(networkErrorText(aggregate), "连不上网盘接口（ETIMEDOUT），稍后再试");
  // 只有一个地址的：系统自己的连接超时，一样是没连上
  const single = AxiosError.from(Object.assign(new Error("connect ETIMEDOUT 192.0.2.1:443"), { code: "ETIMEDOUT", syscall: "connect" }), undefined, config);
  assert.equal(networkErrorText(single, { brief: true }), "连不上网盘接口（ETIMEDOUT）");
  assert.equal(networkErrorText(single), "连不上网盘接口（ETIMEDOUT），稍后再试");
  // axios 把自己的计时到点也标成 ETIMEDOUT 的（transitional.clarifyTimeoutError）：那是真等满了，照旧说秒数
  const clarified = new AxiosError("timeout of 30000ms exceeded", "ETIMEDOUT", config);
  assert.equal(networkErrorText(clarified, { brief: true }), "网盘接口 30 秒没有回应");
  // 连接建起来之后才超时的（read ETIMEDOUT）不是连不上：请求多半已经到了那头（转存、删除可能已经生效），
  // 照旧说没有回应；等了多久是系统说了算，不是配置里的 30 秒，不报秒数
  const midway = AxiosError.from(Object.assign(new Error("read ETIMEDOUT"), { code: "ETIMEDOUT", syscall: "read" }), undefined, config);
  assert.equal(isConnectTimeout(midway), false);
  assert.equal(networkErrorText(midway, { brief: true }), "网盘接口没有回应");
  assert.equal(networkErrorText(midway), "网盘接口没有回应，稍后再试（read ETIMEDOUT）");
  assert.deepEqual([aggregate, single, clarified, new AxiosError("socket hang up", "ECONNRESET")].map(isConnectTimeout), [true, true, false, false]);
  // 算不算超时的判断不跟着变：115 扫码的长轮询靠它把这种当成「没变化」接着等
  assert.equal(isTimeoutError(aggregate), true);
  // 没走 networkErrorText 的地方至少拿得到错误码，不会是空的
  assert.equal(messageOf(aggregate), "ETIMEDOUT");
});

test("isTimeoutError：超时码、只在文案里说 timeout 的都算；回了话的、被取消的、连不上的不算", () => {
  const mk = (over: Record<string, unknown>) => Object.assign(new axios.AxiosError("x"), over);
  assert.equal(isTimeoutError(mk({ code: "ECONNABORTED", message: "timeout of 30000ms exceeded" })), true);
  assert.equal(isTimeoutError(mk({ code: "ETIMEDOUT" })), true);
  assert.equal(isTimeoutError(mk({ code: "ERR_BAD_RESPONSE", message: "request timeout" })), true);
  assert.equal(isTimeoutError(mk({ code: "ECONNREFUSED" })), false);
  assert.equal(isTimeoutError(mk({ code: "ECONNABORTED", response: { status: 500 } })), false);
  assert.equal(isTimeoutError(new axios.CanceledError("canceled")), false);
  assert.equal(isTimeoutError(new Error("timeout")), false);
});
