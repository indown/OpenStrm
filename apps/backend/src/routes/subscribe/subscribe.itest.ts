/**
 * 订阅路由的闭环：鉴权（令牌一律 403）、校验、弹框要的、建 / 列 / 改 / 删 / 立即找 / 候选。网盘、搜索、TMDB 换成假的。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/routes/subscribe/subscribe.itest.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import type { AccountInfo, AppSettings, ResourceHit, SubscribePrepare, SubscriptionSummary, TaskDefinition } from "@openstrm/shared";
import { registerErrorHandling } from "../../plugins/error-handler.js";
import { authPlugin } from "../../plugins/auth.js";
import subscribeRoute from "./index.js";
import { DEFAULT_AUTH } from "../../db/defaults.js";
import { writeAuthPassword } from "../../db/repositories/auth.js";
import { createApiToken, deleteAllApiTokens } from "../../db/repositories/api-tokens.js";
import { listTasks, replaceTasks } from "../../db/repositories/tasks.js";
import { listAccounts, replaceAccounts } from "../../db/repositories/accounts.js";
import { patchAppSettings, readAppSettings, replaceAppSettings } from "../../db/repositories/settings.js";
import { replaceSubscriptions } from "../../db/repositories/subscriptions.js";
import { DATA_DIR } from "../../paths.js";
import { setDriveProviderFactory } from "../../services/drive/registry.js";
import { __test_resetFollows, setFollowServiceDeps } from "../../services/follow/service.js";
import { __test_resetSubscribe, setSubscribeServiceDeps } from "../../services/subscribe/service.js";
import { FakeDrive } from "../../test/fake-drive.js";

let app: FastifyInstance;
let auth: Record<string, string>;
let baseline: { tasks: TaskDefinition[]; accounts: AccountInfo[]; settings: AppSettings };
const account: AccountInfo = { accountType: "115", name: "acc", cookie: "c" };
const task: TaskDefinition = { id: "t1", account: "acc", accountType: "115", originPath: "movies", targetPath: "subscribe-itest/movies", strmPrefix: "/mnt" };
const drive = new FakeDrive("115", account, { share: true, withHash: true });
drive.share!.frozen = true;
let hits: ResourceHit[] = [];

before(async () => {
  baseline = { tasks: listTasks(), accounts: listAccounts(), settings: readAppSettings() };
  replaceTasks([task]);
  replaceAccounts([account]);
  replaceAppSettings({ ...baseline.settings, strmExtensions: [".mkv"], pansou: { baseUrl: "http://pansou.test" } });
  await writeAuthPassword("subscribe-itest-pw");
  drive.tree.addDir("/movies");
  drive.share!.define("dune", { title: "沙丘2 (2024)", ownerId: "u1" }).addFile("/沙丘2.2024.2160p.WEB-DL.mkv", { size: 18 * 1024 ** 3 });
  drive.share!.define("weak", { title: "沙丘2", ownerId: "u2" }).addFile("/沙丘2.mkv", { size: 3 * 1024 ** 3 });
  setDriveProviderFactory((a) => (a.name === "acc" ? drive : null));
  setFollowServiceDeps({ notify: async () => {}, random: () => 0.5, gapMs: 0 });
  setSubscribeServiceDeps({
    notify: async () => {},
    random: () => 0.5,
    gapMs: 0,
    search: async () => hits,
    owned: async () => new Map(),
    tmdb: () => ({
      details: async (kind, id) =>
        kind === "movie" && id === 693134
          ? { id, mediaType: "movie", title: "沙丘2", originalTitle: "Dune: Part Two", enTitle: "Dune: Part Two", year: "2024", posterUrl: "", imdbId: "", genreIds: [], countries: [], originalLanguage: "en", aliases: [], collection: null }
          : null,
      airInfo: async () => ({ status: "Released", overview: "", releaseDate: "2024-02-27", releases: [{ country: "US", type: 4, date: "2024-04-16" }], firstAirDate: "", seasons: [], nextEpisode: null }),
      search: async () => [],
    }),
  });

  app = Fastify();
  registerErrorHandling(app);
  await app.register(authPlugin);
  await app.register(subscribeRoute);
  await app.ready();
  auth = { authorization: `Bearer ${await app.signJwt({ username: DEFAULT_AUTH.username })}` };
});

after(async () => {
  await app.close();
  await __test_resetFollows();
  __test_resetSubscribe();
  replaceSubscriptions([]);
  deleteAllApiTokens();
  setSubscribeServiceDeps(null);
  setFollowServiceDeps(null);
  setDriveProviderFactory(null);
  replaceTasks(baseline.tasks);
  replaceAccounts(baseline.accounts);
  replaceAppSettings(baseline.settings);
  fs.rmSync(path.join(DATA_DIR, "subscribe-itest"), { recursive: true, force: true });
  await writeAuthPassword(DEFAULT_AUTH.password);
});

const call = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown, headers = auth) =>
  app.inject({ method, url, headers, payload: payload as Record<string, unknown> | undefined });

const hit = (code: string, title: string): ResourceHit => ({
  key: `115:${code}`,
  kind: "115",
  panType: "115",
  panLabel: "115",
  url: drive.share!.linkFor(code),
  title,
  source: { type: "tg", name: "chan" },
  action: "share",
});

test("没登录 401；智能体令牌 403（订阅会自己往网盘里转存，先只给管理界面）", async () => {
  assert.equal((await app.inject({ method: "GET", url: "/api/subscribe" })).statusCode, 401);
  patchAppSettings({ agent: { enabled: true } });
  const { token } = createApiToken({ name: "全档", scopes: ["read", "run", "write", "danger"], toolsets: ["sync", "transfer", "organize", "follow", "strm"], expiresAt: null });
  const headers = { authorization: `Bearer ${token}` };
  const res = await call("GET", "/api/subscribe", undefined, headers);
  assert.equal(res.statusCode, 403);
  assert.equal(res.json().code, "TOKEN_NOT_ALLOWED");
  assert.equal((await call("POST", "/api/subscribe", { mediaType: "movie", tmdbId: 693134, taskId: "t1" }, headers)).statusCode, 403);
});

test("校验：类型、编号、日期格式、任务必填", async () => {
  for (const bad of [
    { mediaType: "show", tmdbId: 1, taskId: "t1" },
    { mediaType: "movie", tmdbId: -1, taskId: "t1" },
    { mediaType: "movie", tmdbId: 1, taskId: "t1", airFrom: "12/20" },
    { mediaType: "movie", tmdbId: 1 },
  ]) {
    const res = await call("POST", "/api/subscribe", bad);
    assert.equal(res.statusCode, 400, JSON.stringify(bad));
    assert.equal(res.json().code, "VALIDATION");
  }
  assert.equal((await call("POST", "/api/subscribe/prepare", { mediaType: "movie" })).statusCode, 400);
});

test("弹框要的 → 建 → 列 → 改 → 立即找（先问我）→ 拒绝 / 接受 → 删", async () => {
  const prep = await call("POST", "/api/subscribe/prepare", { mediaType: "movie", tmdbId: 693134 });
  assert.equal(prep.statusCode, 200, prep.body);
  assert.equal(prep.json<SubscribePrepare>().digital, "2024-04-16");
  assert.equal((await call("POST", "/api/subscribe/prepare", { mediaType: "movie", tmdbId: 1 })).statusCode, 404);

  const created = await call("POST", "/api/subscribe", { mediaType: "movie", tmdbId: 693134, taskId: "t1", mode: "ask", airFrom: "2099-01-01" });
  assert.equal(created.statusCode, 201, created.body);
  const s = created.json<SubscriptionSummary>();
  assert.equal(s.phase, "waiting");
  assert.ok(!("titles" in s) && !("examined" in s), "认片用的写法、看过的分享码不进列表");
  assert.equal((await call("POST", "/api/subscribe", { mediaType: "movie", tmdbId: 693134, taskId: "t1" })).statusCode, 409);

  const list = (await call("GET", "/api/subscribe")).json<{ items: SubscriptionSummary[]; searchConfigured: boolean }>();
  assert.equal(list.items.length, 1);
  assert.equal(list.searchConfigured, true);

  assert.equal(s.fallback, true, "不给是换（设置里配了备用网盘的话）");
  const off = await call("PUT", `/api/subscribe/${s.id}`, { fallback: false });
  assert.equal(off.json<SubscriptionSummary>().fallback, false);
  assert.equal(off.json<SubscriptionSummary>().fallbackOff, "off");
  assert.equal((await call("PUT", `/api/subscribe/${s.id}`, { fallback: "no" })).statusCode, 400);

  const patched = await call("PUT", `/api/subscribe/${s.id}`, { airFrom: "", airTo: "", keyword: "沙丘2", fallback: true });
  assert.equal(patched.statusCode, 200, patched.body);
  assert.notEqual(patched.json<SubscriptionSummary>().phase, "waiting");
  assert.equal(patched.json<SubscriptionSummary>().fallbackOff, "unset");

  hits = [hit("dune", "沙丘2 (2024) 4K"), hit("weak", "沙丘2")];
  const checked = await call("POST", `/api/subscribe/${s.id}/check`);
  assert.equal(checked.statusCode, 200, checked.body);
  const after = checked.json<{ subscription: SubscriptionSummary }>().subscription;
  assert.equal(after.pending.length, 2);

  assert.equal((await call("POST", `/api/subscribe/${s.id}/pending`, { code: "weak", action: "reject" })).statusCode, 200);
  assert.equal((await call("POST", `/api/subscribe/${s.id}/pending`, { code: "nope", action: "accept" })).statusCode, 404);
  const accepted = await call("POST", `/api/subscribe/${s.id}/pending`, { code: "dune", action: "accept" });
  assert.equal(accepted.statusCode, 200, accepted.body);
  assert.equal(accepted.json<{ subscription: SubscriptionSummary }>().subscription.status, "done");
  assert.ok(drive.tree.get("/movies/沙丘2 (2024)/沙丘2.2024.2160p.WEB-DL.mkv"));
  assert.equal((await call("PUT", `/api/subscribe/${s.id}`, { keyword: "x" })).statusCode, 400, "入库了的不能改");

  assert.equal((await call("DELETE", `/api/subscribe/${s.id}`)).statusCode, 200);
  assert.equal((await call("DELETE", `/api/subscribe/${s.id}`)).statusCode, 404);
});
