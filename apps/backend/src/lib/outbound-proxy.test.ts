/**
 * 环境变量里的代理怎么认（outbound-proxy.ts 的纯函数部分）；真发请求、看代理收到什么在 outbound-proxy.itest.ts。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/lib/outbound-proxy.test.ts
 */
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import { test } from "node:test";
import { installOutboundProxy, maskProxyUrl, proxyEnvOf } from "./outbound-proxy.js";

test("环境变量里的代理：大小写都认、小写优先；没写协议的补上 http://；NO_PROXY 原样带上；一个都没设是 null", () => {
  assert.equal(proxyEnvOf({}), null);
  assert.equal(proxyEnvOf({ NO_PROXY: "localhost" }), null, "只有 NO_PROXY 等于没设代理");
  assert.deepEqual(proxyEnvOf({ HTTPS_PROXY: "http://10.0.0.2:7890" }), { HTTPS_PROXY: "http://10.0.0.2:7890" });
  assert.deepEqual(proxyEnvOf({ https_proxy: "http://a:1", HTTPS_PROXY: "http://b:2", HTTP_PROXY: " http://c:3 ", no_proxy: "pansou,192.168.0.0/16" }), {
    HTTP_PROXY: "http://c:3",
    HTTPS_PROXY: "http://a:1",
    NO_PROXY: "pansou,192.168.0.0/16",
  });
  assert.deepEqual(proxyEnvOf({ HTTPS_PROXY: "10.0.0.2:7890" }), { HTTPS_PROXY: "http://10.0.0.2:7890" });
  assert.deepEqual(proxyEnvOf({ HTTPS_PROXY: "", https_proxy: "  " }), null);
});

test("只设了 ALL_PROXY 的 http 和 https 都走它；socks 代理用不了，不要", () => {
  assert.deepEqual(proxyEnvOf({ ALL_PROXY: "http://10.0.0.2:7890" }), { HTTP_PROXY: "http://10.0.0.2:7890", HTTPS_PROXY: "http://10.0.0.2:7890" });
  assert.deepEqual(proxyEnvOf({ all_proxy: "http://a:1", HTTPS_PROXY: "http://b:2" }), { HTTP_PROXY: "http://a:1", HTTPS_PROXY: "http://b:2" }, "单独设了的那一种用它自己的");
  assert.equal(proxyEnvOf({ ALL_PROXY: "socks5://10.0.0.2:7891" }), null);
  assert.deepEqual(proxyEnvOf({ HTTPS_PROXY: "socks5h://10.0.0.2:7891", HTTP_PROXY: "http://10.0.0.2:7890" }), { HTTP_PROXY: "http://10.0.0.2:7890" });
});

test("记日志时代理地址里的用户名密码不往外写", () => {
  assert.equal(maskProxyUrl("http://10.0.0.2:7890"), "http://10.0.0.2:7890");
  assert.equal(maskProxyUrl("http://user:p%40ss@10.0.0.2:7890/"), "http://***@10.0.0.2:7890");
  assert.equal(maskProxyUrl("not a url"), "（地址认不出）");
});

test("装上：关掉 axios 自己的代理处理，换成带代理的 agent；没设代理、Node 太老、只有 socks 的不动，各说各的", () => {
  const fresh = () => ({ proxy: undefined, httpAgent: undefined, httpsAgent: undefined }) as Parameters<typeof installOutboundProxy>[1] & object;

  const none = fresh();
  const off = installOutboundProxy({}, none, "24.19.0");
  assert.deepEqual([off.enabled, off.message], [false, ""]);
  assert.deepEqual(none, fresh(), "没设代理：什么都不动，也没什么可说的");

  const on = fresh();
  const r = installOutboundProxy({ HTTPS_PROXY: "http://user:secret@10.0.0.2:7890", HTTP_PROXY: "http://10.0.0.2:7890", NO_PROXY: "pansou" }, on, "24.5.0");
  assert.equal(r.enabled, true);
  assert.equal(on.proxy, false, "axios 不再自己把 https 请求改成明文发给代理");
  assert.ok(on.httpAgent instanceof http.Agent && on.httpsAgent instanceof https.Agent);
  assert.equal(r.message, "出站请求按环境变量走代理：https 地址走 http://***@10.0.0.2:7890；http 地址走 http://10.0.0.2:7890；不走代理的：pansou");
  assert.equal(r.message.includes("secret"), false);
  r.uninstall();
  assert.deepEqual(on, fresh(), "恢复原样");

  const old = fresh();
  const tooOld = installOutboundProxy({ HTTPS_PROXY: "http://10.0.0.2:7890" }, old, "24.4.1");
  assert.equal(tooOld.enabled, false);
  assert.match(tooOld.message, /^Node 24\.4\.1 太老（要 24\.5 以上）/);
  assert.deepEqual(old, fresh(), "老 Node 没有带代理的 agent：留着 axios 原来的处理，别把代理整个弄没了");
  assert.equal(installOutboundProxy({ HTTPS_PROXY: "http://10.0.0.2:7890" }, fresh(), "25.0.0").enabled, true);

  const socks = installOutboundProxy({ ALL_PROXY: "socks5://10.0.0.2:7891" }, fresh(), "24.19.0");
  assert.deepEqual([socks.enabled, socks.message], [false, "环境变量里的代理不是 http:// 或 https:// 的（socks 代理用不了），出站请求不走代理"]);
});
