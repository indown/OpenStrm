/**
 * 设置页 Emby 一节的「检查连接」和「自动找」对着本地假服务：连不上、不是 Emby、Jellyfin、填成我们自己的代理、Key 不对各有各的说法；
 * 认出是 Emby 之前不把 Key 发出去；掩码的 Key 换回存着的；两个接口都不对智能体令牌开放。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/routes/emby/check.itest.ts
 */
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import type { AppSettings, EmbyCheckResult } from "@openstrm/shared";
import { buildDefaultAppSettings, DEFAULT_AUTH } from "../../db/defaults.js";
import { createApiToken, deleteAllApiTokens } from "../../db/repositories/api-tokens.js";
import { writeAuthPassword } from "../../db/repositories/auth.js";
import { patchAppSettings, readAppSettings, replaceAppSettings } from "../../db/repositories/settings.js";
import { MASK } from "../../lib/secrets.js";
import { authPlugin } from "../../plugins/auth.js";
import { registerErrorHandling } from "../../plugins/error-handler.js";
import { configuredApiKey, embyConfigured, embyUpstream } from "../../services/emby/api.js";
import { detectEmby, embyCandidates } from "../../services/emby/check.js";
import { resetSettingsMemo } from "../../services/settings-safe.js";
import { FakeEmby } from "../../test/fake-emby.js";
import proxyPlugin from "../proxy/index.js";
import checkRoute from "./check.js";

const KEY = "good-key-0001";
type Seen = { url: string; token?: string };

/** 一个假的媒体服务器：reply 决定 /System/Info/Public 回什么，/System/Info 认不认 Key 照真 Emby 来 */
async function startServer(publicInfo: (res: http.ServerResponse) => void) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const token = req.headers["x-emby-token"];
    seen.push({ url: req.url ?? "", ...(typeof token === "string" ? { token } : {}) });
    if (req.url === "/System/Info/Public") return publicInfo(res);
    res.writeHead(token === KEY ? 200 : 401, { "content-type": "application/json" });
    res.end(token === KEY ? "{}" : "Access token is invalid or expired.");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, close: () => new Promise((r) => server.close(r)) };
}
const json = (body: unknown) => (res: http.ServerResponse) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

let emby: Awaited<ReturnType<typeof startServer>>;
let jellyfin: typeof emby;
let website: typeof emby;
let app: FastifyInstance;
let auth: Record<string, string>;
let baseline: AppSettings;

before(async () => {
  baseline = readAppSettings();
  emby = await startServer(json({ LocalAddresses: [], ServerName: "客厅", Version: "4.9.3.0", Id: "e1" }));
  jellyfin = await startServer(json({ ServerName: "jf", Version: "10.10.0", ProductName: "Jellyfin Server", Id: "j1" }));
  website = await startServer((res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<h1>别的网站</h1>");
  });
  await writeAuthPassword("emby-check-pw");
  app = Fastify();
  registerErrorHandling(app);
  await app.register(authPlugin);
  await app.register(checkRoute);
  await app.ready();
  auth = { authorization: `Bearer ${await app.signJwt({ username: DEFAULT_AUTH.username })}` };
});
beforeEach(() => {
  for (const s of [emby, jellyfin, website]) s.seen.length = 0;
  patchAppSettings({ emby: { url: "", apiKey: "" } });
});
after(async () => {
  await app.close();
  for (const s of [emby, jellyfin, website]) await s.close();
  deleteAllApiTokens();
  replaceAppSettings(baseline);
  await writeAuthPassword(DEFAULT_AUTH.password);
});

const check = async (payload: Record<string, unknown>): Promise<EmbyCheckResult> => {
  const res = await app.inject({ method: "POST", url: "/api/emby/check", headers: auth, payload });
  assert.equal(res.statusCode, 200, res.body);
  return res.json();
};

test("地址和 Key 都对：说出服务器名和版本；地址末尾的斜杠不碍事", async () => {
  const r = await check({ url: `${emby.url}/`, apiKey: KEY });
  assert.deepEqual(r, {
    address: { ok: true, message: "连上了：客厅，版本 4.9.3.0" },
    key: { ok: true, message: "API Key 可用" },
    server: { name: "客厅", version: "4.9.3.0" },
  });
  assert.ok(!JSON.stringify(r).includes(KEY));
});

test("服务器名是 Docker 的容器 id：当没有名字，不念出来", async () => {
  const unnamed = await startServer(json({ ServerName: "6d3c7dc1eac1", Version: "4.9.3.0", Id: "e2" }));
  try {
    const r = await check({ url: unnamed.url, apiKey: KEY });
    assert.equal(r.address.message, "连上了：Emby，版本 4.9.3.0");
    assert.deepEqual(r.server, { name: "", version: "4.9.3.0" });
    assert.deepEqual((await detectEmby([unnamed.url])).found, [{ url: unnamed.url, name: "", version: "4.9.3.0", fresh: false }]);
  } finally {
    await unnamed.close();
  }
});

test("Key 填错、没填：地址那段照样是通的", async () => {
  const wrong = await check({ url: emby.url, apiKey: "nope" });
  assert.equal(wrong.address.ok, true);
  assert.match(wrong.key.message, /API Key 不对.*401/);
  const empty = await check({ url: emby.url, apiKey: "" });
  assert.equal(empty.address.ok, true);
  assert.match(empty.key.message, /还没填 API Key/);
});

test("那头不是 Emby（别的网站、Jellyfin）：各说各的，而且 Key 一次都没发过去", async () => {
  const other = await check({ url: website.url, apiKey: KEY });
  assert.match(other.address.message, /有回应，但那头不是 Emby/);
  assert.match(other.key.message, /先不验/);
  const jf = await check({ url: jellyfin.url, apiKey: KEY });
  assert.equal(jf.address.ok, false);
  assert.match(jf.address.message, /Jellyfin/);
  for (const s of [website, jellyfin]) assert.deepEqual(s.seen, [{ url: "/System/Info/Public" }]);
});

test("从浏览器地址栏整段复制过来的：提醒只填到端口", async () => {
  const r = await check({ url: `${website.url}/web/index.html`, apiKey: KEY });
  assert.match(r.address.message, new RegExp(`地址只填到端口为止：${website.url}$`));
});

test("填成了 OpenStrm 自己的 8091：认得出来，不会真绕一圈（这时代理的上游就是它自己）", async () => {
  const proxy = Fastify();
  await proxy.register(proxyPlugin);
  await proxy.listen({ port: 0, host: "127.0.0.1" });
  try {
    const url = `http://127.0.0.1:${(proxy.server.address() as AddressInfo).port}`;
    patchAppSettings({ emby: { url, apiKey: KEY } });
    const r = await check({ url, apiKey: KEY });
    assert.equal(r.address.ok, false);
    assert.match(r.address.message, /OpenStrm 自己的播放代理.*8096/);
  } finally {
    await proxy.close();
  }
});

test("连不上：没人在听、地址没写全、没填，说法不一样", async () => {
  const gone = await startServer(json({}));
  await gone.close();
  const refused = await check({ url: gone.url, apiKey: KEY });
  assert.match(refused.address.message, /没有程序在听.*局域网地址/, "127.0.0.1 在容器里指的是容器自己，提醒一句");
  assert.match((await check({ url: "192.168.1.10:8096" })).address.message, /地址要写全/);
  assert.match((await check({})).address.message, /还没填 Emby 地址/);
});

test("地址会跳走（http 跳 https、反代的登录页）：当场说跳去哪，不算连上——代理和刷新都不跟着跳", async () => {
  const moved = await startServer((res) => {
    res.writeHead(301, { location: `${emby.url}/System/Info/Public` });
    res.end();
  });
  const login = await startServer((res) => {
    res.writeHead(302, { location: "https://sso.example.com/login?next=%2F" });
    res.end();
  });
  try {
    const r = await check({ url: moved.url, apiKey: KEY });
    assert.equal(r.address.ok, false);
    assert.match(r.address.message, new RegExp(`会跳到 ${emby.url}，.*直接填它`));
    assert.equal(emby.seen.length, 0, "没有跟着跳过去");
    const sso = await check({ url: login.url, apiKey: KEY });
    assert.match(sso.address.message, /会跳到 https:\/\/sso\.example\.com\/login/);
    assert.deepEqual(await detectEmby([moved.url]), { found: [], starting: false });
  } finally {
    await moved.close();
    await login.close();
  }
});

test("地址改了、Key 还是掩码：存着的 Key 不发给新地址，说明要重新填；重新填了的、还是同一台的照常验", async () => {
  patchAppSettings({ emby: { url: "http://old:8096", apiKey: KEY } });
  const r = await check({ url: emby.url, apiKey: `${MASK}0001` });
  assert.equal(r.address.ok, true, "地址照样查");
  assert.equal(r.key.ok, false);
  assert.match(r.key.message, /存着的 Key 不会发给新地址/);
  assert.deepEqual(emby.seen, [{ url: "/System/Info/Public" }], "只问了不用 Key 的那个接口");
  assert.equal((await check({ url: emby.url, apiKey: KEY })).key.ok, true);
  patchAppSettings({ emby: { url: emby.url, apiKey: KEY } });
  assert.equal((await check({ url: `${emby.url}/`, apiKey: `${MASK}0001` })).key.ok, true);
  patchAppSettings({ emby: { url: "http://old:8096", apiKey: "" } });
  assert.match((await check({ url: emby.url, apiKey: "" })).key.message, /还没填 API Key/, "本来就没存过 Key 的不说这句");
});

test("老版本存进去的值带着空白：取用的地方也去掉，和检查时验的是同一个", async () => {
  patchAppSettings({ emby: { url: ` ${emby.url}/ `, apiKey: ` ${KEY}\n` } });
  resetSettingsMemo();
  assert.deepEqual([embyUpstream(), configuredApiKey()], [emby.url, KEY]);
  assert.deepEqual(embyConfigured(), { base: emby.url, apiKey: KEY });
  assert.equal((await check({})).key.ok, true);
  patchAppSettings({ emby: { url: emby.url, apiKey: "  " } });
  resetSettingsMemo();
  assert.equal(embyConfigured(), null, "只有空白等于没填");
});

test("Key 还是掩码：换成存着的那个去验；不带参数就验存着的那份", async () => {
  patchAppSettings({ emby: { url: emby.url, apiKey: KEY } });
  assert.equal((await check({ url: emby.url, apiKey: `${MASK}0001` })).key.ok, true);
  const saved = await check({});
  assert.deepEqual([saved.address.ok, saved.key.ok], [true, true]);
});

test("自动找：认出来的列出来，同一个 Emby 只留排最前的地址，Jellyfin 和不通的不算；找的时候不带 Key", async () => {
  const same = emby.url.replace("127.0.0.1", "localhost");
  const found = await detectEmby(["http://127.0.0.1:1", jellyfin.url, emby.url, same, website.url]);
  assert.deepEqual(found, { found: [{ url: emby.url, name: "客厅", version: "4.9.3.0", fresh: false }], starting: false });
  assert.ok(emby.seen.every((s) => s.token === undefined));
});

test("刚起来还在加载的：检查时说正在启动，不说成「不是 Emby」；自动找报一声有一台在启动", async (t) => {
  const fake = await new FakeEmby().start();
  t.after(() => fake.stop());
  fake.state = "loading";
  const r = await check({ url: fake.base, apiKey: KEY });
  assert.deepEqual([r.address.ok, r.key.ok], [false, false]);
  assert.match(r.address.message, /正在启动/);
  assert.deepEqual(await detectEmby([fake.base, website.url]), { found: [], starting: true });
});

test("一起装的那台还没开始听：容器在跑、连不上或者回 5xx，也是正在启动；别的地址连不上就是没有", async (t) => {
  // 起过又关掉的端口：真的没人听。端口 1 这种是 fetch 自己拦下的，不算
  const gone = await startServer((res) => res.end());
  await gone.close();
  const refused = gone.url;
  assert.deepEqual(await detectEmby([refused, website.url], refused), { found: [], starting: true });
  assert.deepEqual(await detectEmby([refused, website.url], "http://emby:8096"), { found: [], starting: false });
  const early = await startServer((res) => res.writeHead(500).end());
  t.after(() => early.close());
  assert.equal((await detectEmby([early.url], early.url)).starting, true);
  assert.equal((await detectEmby([early.url], refused)).starting, false);
  // 另一台好着的照样列出来，同时说还有一台在启动
  const both = await detectEmby([refused, emby.url], refused);
  assert.deepEqual([both.found.map((f) => f.url), both.starting], [[emby.url], true]);
});

test("刚装好、没设过的：自动找标出来；设好了就不标", async (t) => {
  const fake = await new FakeEmby().start();
  t.after(() => fake.stop());
  fake.state = "fresh";
  fake.config.ServerName = undefined;
  assert.deepEqual((await detectEmby([fake.base])).found, [{ url: fake.base, name: "", version: "4.9.3.0", fresh: true }]);
  fake.state = "ready";
  assert.equal((await detectEmby([fake.base])).found[0]?.fresh, false);
});

test("自动找要试的地址：服务名排最前，打开管理界面用的主机也试，重复的只试一次", () => {
  assert.deepEqual(embyCandidates("192.168.1.10"), [
    "http://emby:8096",
    "http://host.docker.internal:8096",
    "http://172.17.0.1:8096",
    "http://192.168.1.10:8096",
    "http://127.0.0.1:8096",
  ]);
  assert.equal(embyCandidates("127.0.0.1").length, 4);
});

test("两个接口都只认登录会话；host 只收主机名，拼不出别的地址", async () => {
  patchAppSettings({ agent: { enabled: true } });
  const { token } = createApiToken({ name: "全档", scopes: ["read", "run", "write", "danger"], toolsets: ["sync", "transfer", "organize", "follow", "strm"], expiresAt: null });
  for (const url of ["/api/emby/check", "/api/emby/detect"]) {
    assert.equal((await app.inject({ method: "POST", url, payload: {} })).statusCode, 401);
    assert.equal((await app.inject({ method: "POST", url, payload: {}, headers: { authorization: `Bearer ${token}` } })).statusCode, 403);
  }
  for (const host of ["a/b", "x:1234", "a@b", "", "-x"]) {
    const res = await app.inject({ method: "POST", url: "/api/emby/detect", headers: auth, payload: { host } });
    assert.equal(res.statusCode, 400, host);
  }
});

test("新装的实例不预填 Emby 地址", () => {
  assert.equal(buildDefaultAppSettings().emby?.url, "");
});
