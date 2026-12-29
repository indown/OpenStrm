/**
 * issue #15：设了 HTTPS_PROXY，https 地址要走 CONNECT 隧道（常见的代理只认它）。
 * 对着本机一个假的代理真发请求，看它收到的是什么：隧道不用真打通，收到 CONNECT 就说明走对了。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/lib/outbound-proxy.itest.ts
 */
import assert from "node:assert/strict";
import dns from "node:dns";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import axios from "axios";
import { createReachableLookup } from "./connect-attempt.js";
import { installOutboundProxy } from "./outbound-proxy.js";

/** 代理收到的每个请求的首行 */
let seen: string[] = [];
let proxy: http.Server;
let proxyUrl: string;

before(async () => {
  proxy = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    // 明文的 http 地址：代理替它取回来（这里直接回一句）
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("via proxy");
  });
  // 只认 CONNECT 的代理就是在这里接 https 的；隧道那头不用真连，回 502 就行
  proxy.on("connect", (req, socket) => {
    seen.push(`CONNECT ${req.url}`);
    socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
});

after(() => new Promise<void>((resolve) => proxy.close(() => resolve())));

beforeEach(() => {
  seen = [];
});

/** 一个装了代理的 axios 实例（不动全局的） */
function client(env: Record<string, string>) {
  const c = axios.create({ timeout: 5000 });
  const installed = installOutboundProxy(env, c.defaults);
  assert.equal(installed.enabled, true);
  return { get: (url: string) => c.get(url, { validateStatus: () => true }), done: installed.uninstall };
}

test("https 地址：向代理要 CONNECT 隧道，不是把整条 URL 用明文发过去（axios 自己的做法，常见的代理收到就断开）", async () => {
  const c = client({ HTTPS_PROXY: proxyUrl });
  try {
    // .invalid 不会解析出地址：能到代理手上，说明没有自己去连目标
    await assert.rejects(c.get("https://tmdb.invalid/3/authentication"));
    assert.deepEqual(seen, ["CONNECT tmdb.invalid:443"]);
  } finally {
    c.done();
  }
});

test("http 地址照旧经代理转；小写的变量一样认", async () => {
  const c = client({ http_proxy: proxyUrl, https_proxy: proxyUrl });
  try {
    const r = await c.get("http://pansou.invalid:8888/api/search?kw=x");
    assert.deepEqual([r.status, r.data], [200, "via proxy"]);
    await assert.rejects(c.get("https://api.telegram.invalid/bot/getMe"));
    assert.deepEqual(seen, ["GET http://pansou.invalid:8888/api/search?kw=x", "CONNECT api.telegram.invalid:443"]);
  } finally {
    c.done();
  }
});

test("NO_PROXY 里的不走代理；只设了 HTTPS_PROXY 的，http 地址直连", async () => {
  const target = http.createServer((_req, res) => res.end("direct"));
  await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
  const local = `http://127.0.0.1:${(target.address() as AddressInfo).port}/x`;
  try {
    const skip = client({ HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, NO_PROXY: "127.0.0.1,tmdb.invalid" });
    try {
      assert.equal((await skip.get(local)).data, "direct");
      // 不走代理就是自己去解析 .invalid：连不上，代理那边一个请求都没有
      await assert.rejects(skip.get("https://tmdb.invalid/3/authentication"));
      assert.deepEqual(seen, []);
    } finally {
      skip.done();
    }
    const httpsOnly = client({ HTTPS_PROXY: proxyUrl });
    try {
      assert.equal((await httpsOnly.get(local)).data, "direct");
      assert.deepEqual(seen, []);
    } finally {
      httpsOnly.done();
    }
  } finally {
    await new Promise<void>((resolve) => target.close(() => resolve()));
  }
});

test("代理地址里带用户名密码的：CONNECT 时带上 Proxy-Authorization", async () => {
  let auth = "";
  proxy.prependOnceListener("connect", (req) => {
    auth = String(req.headers["proxy-authorization"] ?? "");
  });
  const c = client({ HTTPS_PROXY: proxyUrl.replace("http://", "http://user:pass@") });
  try {
    await assert.rejects(c.get("https://tmdb.invalid/3/authentication"));
    assert.equal(auth, `Basic ${Buffer.from("user:pass").toString("base64")}`);
  } finally {
    c.done();
  }
});

test("axios 的域名解析换成 connect-attempt.ts 的那个以后照样走代理：目标的域名交给代理，不在本机解析", async () => {
  const asked: string[] = [];
  const lookup = createReachableLookup({
    resolve: (hostname, options, callback) => {
      asked.push(hostname);
      dns.lookup(hostname, options, callback);
    },
  });
  const c = axios.create({ timeout: 5000 });
  const installed = installOutboundProxy({ HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl }, c.defaults);
  c.defaults.lookup = lookup as typeof c.defaults.lookup;
  try {
    const r = await c.get("http://pansou.invalid:8888/api/search?kw=x", { validateStatus: () => true });
    assert.deepEqual([r.status, r.data], [200, "via proxy"]);
    await assert.rejects(c.get("https://tmdb.invalid/3/authentication"));
    assert.deepEqual(seen, ["GET http://pansou.invalid:8888/api/search?kw=x", "CONNECT tmdb.invalid:443"]);
    assert.deepEqual(asked, [], ".invalid 解析不出来：到了代理手上，说明没有先在本机解析目标");
  } finally {
    installed.uninstall();
  }
});
