/**
 * 订阅工具的闭环：起真实端口，用官方 SDK 的客户端连 /mcp。网盘和分享是内存假网盘，TMDB、资源搜索、本地已有是桩。
 *   - 订：默认只预览、不落库；按片名找只认名字整个对上的一部；真建要带预览回的编号；默认先问；重复订直接回那一条；
 *   - 日期、季、续追更的默认值和网页弹框一样；
 *   - 找一次：先问的进候选，自动的直接入库，暂停的不找；确认 / 拒绝候选；
 *   - 档位：只读只看得到列表，删除要删除档、新协议客户端先确认；提取码不回给模型
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/routes/mcp/mcp-subscribe.itest.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import type { AddressInfo } from "node:net";
import Fastify, { type FastifyInstance } from "fastify";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { AccountInfo, AppSettings, LibraryOwned, ResourceHit, ShareFollowSummary, TaskDefinition } from "@openstrm/shared";
import { registerErrorHandling } from "../../plugins/error-handler.js";
import { authPlugin } from "../../plugins/auth.js";
import { DEFAULT_AUTH } from "../../db/defaults.js";
import { writeAuthPassword } from "../../db/repositories/auth.js";
import { listAccounts, replaceAccounts } from "../../db/repositories/accounts.js";
import { createApiToken, deleteAllApiTokens } from "../../db/repositories/api-tokens.js";
import { listShareFollows, updateShareFollow } from "../../db/repositories/share-follows.js";
import { patchAppSettings, readAppSettings, replaceAppSettings } from "../../db/repositories/settings.js";
import { getSubscription, listSubscriptions, replaceSubscriptions, updateSubscription } from "../../db/repositories/subscriptions.js";
import { listTasks, replaceTasks } from "../../db/repositories/tasks.js";
import { DATA_DIR } from "../../paths.js";
import { __test_resetJobs } from "../../services/agent/jobs.js";
import { __test_resetAgentQuota } from "../../services/agent/rate-limit.js";
import { setDriveProviderFactory } from "../../services/drive/registry.js";
import { __test_resetFollows, createFollow, setFollowServiceDeps } from "../../services/follow/service.js";
import type { TmdbApi } from "../../services/organize/identify.js";
import { setOrganizeDeps } from "../../services/organize/run.js";
import { __test_resetSubscribe, createSubscription, setSubscribeServiceDeps, stopSubscribeWatcher } from "../../services/subscribe/service.js";
import type { TmdbAirInfo, TmdbDetails, TmdbSearchResult } from "../../services/tmdb.js";
import { personAnswers } from "../../test/confirm-timing.js";
import { FakeDrive } from "../../test/fake-drive.js";
import mcpRoute from "./index.js";

const GB = 1024 ** 3;
const PASSWORD = "k7x2";
const day = (offset: number): string => {
  const d = new Date(Date.now() + offset * 86_400_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

const account: AccountInfo = { accountType: "115", name: "acc", cookie: "c" };
const movies: TaskDefinition = { id: "ms-movies", account: "acc", accountType: "115", originPath: "movies", targetPath: "mcp-subscribe/movies", strmPrefix: "/mnt" };
const shows: TaskDefinition = { id: "ms-tv", account: "acc", accountType: "115", originPath: "tv", targetPath: "mcp-subscribe/tv", strmPrefix: "/mnt" };
const LOCAL = path.join(DATA_DIR, "mcp-subscribe");

/* ------------------------------- 桩 ------------------------------- */

const details = (over: Partial<TmdbDetails> & Pick<TmdbDetails, "id" | "mediaType" | "title" | "year">): TmdbDetails => ({
  originalTitle: over.title, enTitle: "", posterUrl: "", imdbId: "", genreIds: [], countries: [], originalLanguage: "zh", aliases: [], ...over,
});
const air = (over: Partial<TmdbAirInfo>): TmdbAirInfo => ({ status: "", overview: "", releaseDate: "", releases: [], firstAirDate: "", seasons: [], nextEpisode: null, ...over });
const season = (n: number, airDate: string, episodeCount: number) => ({ season: n, name: `第 ${n} 季`, airDate, episodeCount });

const WORKS: Record<string, { details: TmdbDetails; air: TmdbAirInfo }> = {
  "movie:693134": {
    details: details({ id: 693134, mediaType: "movie", title: "沙丘2", originalTitle: "Dune: Part Two", year: "2024" }),
    air: air({ status: "Released", releaseDate: "2024-02-27", releases: [{ country: "US", type: 3, date: "2024-03-01" }, { country: "US", type: 4, date: "2024-04-16" }] }),
  },
  "movie:1170608": {
    details: details({ id: 1170608, mediaType: "movie", title: "沙丘3", originalTitle: "Dune: Part Three", year: "2026" }),
    air: air({ status: "Released", releases: [{ country: "US", type: 3, date: day(-1) }] }),
  },
  "tv:117552": { details: details({ id: 117552, mediaType: "tv", title: "繁花", year: "2023" }), air: air({ status: "Ended", seasons: [season(1, "2023-12-27", 30)] }) },
  "tv:94427": {
    details: details({ id: 94427, mediaType: "tv", title: "庆余年", enTitle: "Joy of Life", year: "2019" }),
    air: air({ status: "Returning Series", seasons: [season(1, "2019-11-26", 46), season(2, "2024-05-16", 36), season(3, day(30), 0)] }),
  },
};
const found = (id: number, mediaType: "movie" | "tv", title: string, year: string): TmdbSearchResult => ({ id, mediaType, title, year, posterUrl: "", overview: "" });
const SEARCH: Record<string, TmdbSearchResult[]> = {
  沙丘: [found(438631, "movie", "沙丘", "2021"), found(841, "movie", "沙丘", "1984"), found(693134, "movie", "沙丘2", "2024")],
  沙丘3: [found(1170608, "movie", "沙丘3", "2026"), found(693134, "movie", "沙丘2", "2024")],
  庆余年: [found(94427, "tv", "庆余年", "2019")],
};
const stubTmdb: TmdbApi = {
  search: async (query) => SEARCH[query] ?? [],
  details: async (kind, id) => WORKS[`${kind}:${id}`]?.details ?? null,
  season: async () => [],
};

let drive: FakeDrive;
let hits: Record<string, ResourceHit[]>;
let owned: Map<string, LibraryOwned[]>;

const hit = (code: string, title: string): ResourceHit => ({
  key: `115:${code}`, kind: "115", panType: "115", panLabel: "115", url: drive.share!.linkFor(code), title, source: { type: "tg", name: "chan" }, action: "share",
});

function seed(): void {
  drive = new FakeDrive("115", account, { share: true, withHash: true });
  drive.share!.frozen = true;
  drive.tree.addDir("/movies");
  drive.tree.addDir("/tv");
  drive.share!.define("dune", { title: "沙丘2 (2024) 4K", password: PASSWORD, ownerId: "u1" }).addFile("/沙丘2.Dune.Part.Two.2024.2160p.WEB-DL.mkv", { size: 18 * GB, hash: "h1" });
  drive.share!.define("duneweak", { title: "沙丘2", password: PASSWORD, ownerId: "u2" }).addFile("/沙丘2.1080p.mkv", { size: 3 * GB, hash: "h2" });
  const show = drive.share!.define("show", { title: "繁花 4K", password: PASSWORD, ownerId: "u3" });
  show.addFile("/繁花 (2023)/繁花.S01E01.2160p.mkv", { size: 3 * GB, hash: "h3" });
  show.addFile("/繁花 (2023)/繁花.S01E02.2160p.mkv", { size: 3 * GB, hash: "h4" });
  const joy = drive.share!.define("joy1", { title: "庆余年 (2019)", ownerId: "u4" });
  joy.addDir("/庆余年 (2019)", { id: "JOY" });
  joy.addFile("/庆余年 (2019)/庆余年.S01E01.mkv", { size: 2 * GB, hash: "h5" });
  setDriveProviderFactory((a) => (a.name === "acc" ? drive : null));
  hits = { 沙丘2: [hit("duneweak", "沙丘2 1080p"), hit("dune", "沙丘2 (2024) 4K")], 繁花: [hit("show", "繁花 (2023) 4K 更新至02集")] };
}

/* ------------------------------- 环境 ------------------------------- */

let app: FastifyInstance;
let url: string;
let tokens: Record<"read" | "daily" | "full" | "noFollow", string>;
let baseline: { tasks: TaskDefinition[]; accounts: AccountInfo[]; settings: AppSettings };

before(async () => {
  baseline = { tasks: listTasks(), accounts: listAccounts(), settings: readAppSettings() };
  replaceAccounts([account]);
  replaceTasks([movies, shows]);
  setOrganizeDeps({ tmdb: () => stubTmdb, notify: async () => true });
  setFollowServiceDeps({ notify: async () => {}, random: () => 0.5, gapMs: 0 });
  setSubscribeServiceDeps({
    notify: async () => {},
    random: () => 0.5,
    gapMs: 0,
    search: async (keyword) => hits[keyword] ?? [],
    tmdb: () => (readAppSettings().tmdb?.apiKey ? { details: async (kind, id) => WORKS[`${kind}:${id}`]?.details ?? null, airInfo: async (kind, id) => WORKS[`${kind}:${id}`]?.air ?? null, search: stubTmdb.search } : null),
    owned: async () => owned,
  });
  await writeAuthPassword("mcp-subscribe-pw");
  const all = ["sync", "transfer", "organize", "follow", "strm"] as const;
  const make = (name: string, scopes: Parameters<typeof createApiToken>[0]["scopes"], toolsets: Parameters<typeof createApiToken>[0]["toolsets"] = [...all]) => createApiToken({ name, scopes, toolsets, expiresAt: null }).token;
  tokens = {
    read: make("只读", ["read"]),
    daily: make("日常", ["read", "run", "write"]),
    full: make("完全", ["read", "run", "write", "danger"]),
    noFollow: make("没勾追更", ["read", "run", "write"], ["sync", "transfer"]),
  };
  app = Fastify();
  registerErrorHandling(app);
  await app.register(authPlugin);
  await app.register(mcpRoute);
  await app.listen({ port: 0, host: "127.0.0.1" });
  url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}/mcp`;

  // 循环一起来先跑一轮，之后一分钟一轮：让它在没有到期订阅的时候起来，不和用例里自己调的「找一次」抢
  seed();
  owned = new Map();
  replaceAppSettings({ ...baseline.settings, tmdb: { apiKey: "x" }, pansou: { baseUrl: "http://pansou.test" } });
  await createSubscription({ mediaType: "movie", tmdbId: 1170608, taskId: movies.id, airFrom: day(60) });
});

beforeEach(async () => {
  await __test_resetFollows();
  __test_resetSubscribe();
  __test_resetJobs();
  __test_resetAgentQuota();
  replaceSubscriptions([]);
  replaceTasks([movies, shows]);
  replaceAppSettings({
    ...baseline.settings,
    strmExtensions: [".mkv"],
    downloadExtensions: [],
    organize: {},
    tmdb: { apiKey: "x", language: "zh-CN" },
    pansou: { baseUrl: "http://pansou.test" },
    agent: { enabled: true, uiBaseUrl: "http://nas:3000" },
  });
  owned = new Map();
  seed();
  fs.rmSync(LOCAL, { recursive: true, force: true });
});

after(async () => {
  await app.close();
  await stopSubscribeWatcher();
  await __test_resetFollows();
  __test_resetSubscribe();
  __test_resetJobs();
  __test_resetAgentQuota();
  replaceSubscriptions([]);
  deleteAllApiTokens();
  setSubscribeServiceDeps(null);
  setFollowServiceDeps(null);
  setOrganizeDeps(null);
  setDriveProviderFactory(null);
  replaceTasks(baseline.tasks);
  replaceAccounts(baseline.accounts);
  replaceAppSettings(baseline.settings);
  fs.rmSync(LOCAL, { recursive: true, force: true });
  await writeAuthPassword(DEFAULT_AUTH.password);
});

type Elicit = (message: string) => { action: "accept" | "decline"; content?: { confirm: boolean } };

async function connect(token: string, elicit?: Elicit): Promise<Client> {
  const client = new Client({ name: "mcp-subscribe", version: "1.0.0" }, elicit ? { versionNegotiation: { mode: { pin: "2026-07-28" } }, capabilities: { elicitation: {} } } : {});
  if (elicit) client.setRequestHandler("elicitation/create", async (request) => elicit((request.params as { message: string }).message));
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return client;
}

/** 连上、调一个工具、断开；回 text 块里的 JSON，原文留着查有没有漏东西 */
async function call(token: string, name: string, args: Record<string, unknown> = {}, elicit?: Elicit): Promise<{ isError: boolean; data: Record<string, any>; text: string }> {
  const client = await connect(token, elicit);
  try {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as Array<{ type: string; text?: string }>)[0].text!;
    return { isError: res.isError === true, data: JSON.parse(text) as Record<string, any>, text };
  } finally {
    await client.close();
  }
}
const ok = async (...args: Parameters<typeof call>) => {
  const r = await call(...args);
  assert.equal(r.isError, false, r.text);
  return r.data;
};
const fails = async (code: string, ...args: Parameters<typeof call>) => {
  const r = await call(...args);
  assert.equal(r.isError, true, r.text);
  assert.equal(r.data.code, code, r.text);
  return r.data;
};
const addDune2 = (over: Record<string, unknown> = {}) => ok(tokens.daily, "subscribe_add", { tmdbId: 693134, type: "movie", task: "movies", airFrom: "now", dryRun: false, ...over });
/** 《庆余年》已经在追了：追第 1 季的那条，整理过、记着是哪一部 */
async function followJoy(): Promise<ShareFollowSummary> {
  const name = "庆余年 (2019)";
  const f = await createFollow({ shareUrl: drive.share!.linkFor("joy1"), shareCode: "joy1", receiveCode: "", watchCid: "JOY", watchPath: name, scope: [""], taskId: shows.id, subPath: name, name: "庆余年" });
  updateShareFollow(f.id, {
    organized: [
      { dir: "", mediaType: "tv", tmdbId: 94427, title: "庆余年", year: "2019", season: null, seasonFallback: 1, episodeOffset: 0, workDir: name, filesDir: `${name}/Season 1`, titles: ["庆余年"], runId: "r1", prev: null, at: 0 },
    ],
  });
  return f;
}
/** 预览，再把它给的 createWith 原样交回去建：模型就是这么用的 */
const previewThenAdd = async (args: Record<string, unknown>) => {
  const p = await ok(tokens.daily, "subscribe_add", args);
  const r = await ok(tokens.daily, "subscribe_add", p.createWith);
  assert.equal(r.created, true, JSON.stringify(r));
  return { p, row: getSubscription(r.subscription.id)! };
};

/* ------------------------------- 用例 ------------------------------- */

test("档位和工具集：只读只有列表；日常有除删除以外的；没勾「追更」那组的一个都没有", async () => {
  const toolsOf = async (token: string) => {
    const client = await connect(token);
    try {
      return (await client.listTools()).tools.map((t) => t.name).filter((n) => n.startsWith("subscribe_")).sort();
    } finally {
      await client.close();
    }
  };
  assert.deepEqual(await toolsOf(tokens.read), ["subscribe_list"]);
  assert.deepEqual(await toolsOf(tokens.daily), ["subscribe_add", "subscribe_check", "subscribe_list", "subscribe_pick", "subscribe_update"]);
  assert.deepEqual(await toolsOf(tokens.full), ["subscribe_add", "subscribe_check", "subscribe_delete", "subscribe_list", "subscribe_pick", "subscribe_update"]);
  assert.deepEqual(await toolsOf(tokens.noFollow), []);
});

test("预览：给片名就行，说清是哪一部、日期从哪来、哪天开始找、存到哪、默认先问；什么都不落库", async () => {
  const p = await ok(tokens.daily, "subscribe_add", { title: "沙丘3", task: "movies" });
  assert.equal(p.dryRun, true);
  assert.deepEqual(p.work, { type: "movie", tmdbId: 1170608, title: "沙丘3", originalTitle: "Dune: Part Three", year: "2026", tmdbStatus: "Released" });
  assert.match(p.airDateFrom, /只有院线日期/);
  assert.equal(p.startsSearching, "建好就开始");
  assert.equal(p.mode, "ask");
  assert.deepEqual(p.saveTo, { task: "acc · movies", path: "movies/沙丘3 (2026)" });
  assert.match(p.next, /得到同意后把 createWith 原样当参数/);
  assert.deepEqual(p.createWith, { tmdbId: 1170608, type: "movie", task: "ms-movies", airFrom: "now", mode: "ask", dryRun: false });
  assert.equal(p.warning, undefined);
  assert.equal(listSubscriptions().length, 0);

  // 用户说了日子：那天往前 6 小时开始找
  const dated = await ok(tokens.daily, "subscribe_add", { tmdbId: 1170608, type: "movie", task: "movies", airFrom: day(40) });
  assert.equal(dated.airDate, day(40));
  assert.equal(dated.airDateFrom, "用户给的");
  assert.equal(dated.startsSearching, `${day(39)} 18:00:00`);
  assert.equal((await ok(tokens.daily, "subscribe_add", { tmdbId: 1170608, type: "movie", task: "movies", airFrom: day(10), airTo: day(40) })).airDate, `${day(10)} ~ ${day(40)} 之间`);
});

test("按片名找不猜：同名的好几部列出来让人选，一部都没有的照实说；真建必须带编号，点头的就是建的", async () => {
  const many = await fails("AMBIGUOUS_WORK", tokens.daily, "subscribe_add", { title: "沙丘", task: "movies" });
  assert.deepEqual(many.candidates.map((c: { year: string }) => c.year), ["2021", "1984"], "名字整个一样的才算，沙丘2 不掺进来");
  await fails("WORK_NOT_FOUND", tokens.daily, "subscribe_add", { title: "没有的片", task: "movies" });
  await fails("VALIDATION", tokens.daily, "subscribe_add", { tmdbId: 1170608, task: "movies" });
  await fails("VALIDATION", tokens.daily, "subscribe_add", { title: " ", task: "movies" });
  await fails("VALIDATION", tokens.daily, "subscribe_add", { tmdbId: 1170608, type: "movie", season: 2, task: "movies" });
  await fails("TASK_NOT_FOUND", tokens.daily, "subscribe_add", { title: "沙丘3", task: "不存在" });
  // 日期写错在预览就说，不等真建
  await fails("HTTP_400", tokens.daily, "subscribe_add", { title: "沙丘3", task: "movies", airFrom: "2026-02-30" });
  assert.equal(listSubscriptions().length, 0);
});

test("点头的就是建的：createWith 原样交回去，季、日期、存到哪、怎么问都和预览一样；缺了不猜，让它回去预览", async () => {
  const tv = await previewThenAdd({ title: "庆余年", task: "tv", season: 2, airFrom: "now", subPath: "国产", mode: "auto", keyword: "Joy of Life", organize: false });
  assert.deepEqual([tv.row.season, tv.row.airFrom, tv.row.subPath, tv.row.mode, tv.row.keyword, tv.row.organize], [2, "", "国产", "auto", "Joy of Life", false]);
  assert.equal(tv.p.saveTo.path, "tv/国产/庆余年 (2019)/Season 2");
  const s3 = await previewThenAdd({ title: "庆余年", task: "tv" });
  assert.deepEqual([s3.row.season, s3.row.airFrom, s3.row.airTo, s3.row.mode], [3, day(30), day(30), "ask"]);
  const win = await previewThenAdd({ title: "沙丘3", task: "movies", airFrom: day(10), airTo: day(40) });
  assert.deepEqual([win.row.airFrom, win.row.airTo], [day(10), day(40)]);

  const bare = await fails("VALIDATION", tokens.daily, "subscribe_add", { tmdbId: 94427, type: "tv", task: "tv", dryRun: false });
  assert.match(bare.error, /season、airFrom/, "季和日期不替它猜：预览的是第 2 季，自己算会变成第 3 季");
  assert.match(bare.hint, /createWith/);
  await fails("VALIDATION", tokens.daily, "subscribe_add", { title: "沙丘3", task: "movies", dryRun: false });
  assert.equal(listSubscriptions().length, 3);
});

test("有的客户端拿空串填没用到的参数：一律当没给，不会把上线日期、子目录清掉", async () => {
  const blank = { title: "", year: "", airFrom: "", airTo: "", subPath: "", keyword: "" };
  const p = await ok(tokens.daily, "subscribe_add", { ...blank, tmdbId: 94427, type: "tv", task: "tv" });
  assert.equal(p.airDate, day(30), "还是按 TMDB 的日子等，不是从现在起找");
  const { subscription } = await ok(tokens.daily, "subscribe_add", { tmdbId: 94427, type: "tv", season: 3, task: "tv", airFrom: day(30), subPath: "国产", keyword: "庆余年3", dryRun: false });
  await ok(tokens.daily, "subscribe_update", { subscription: subscription.id, enabled: false, airFrom: "", airTo: "", subPath: "", task: "", keyword: "" });
  const row = getSubscription(subscription.id)!;
  assert.deepEqual([row.enabled, row.airFrom, row.subPath, row.keyword, row.taskId], [false, day(30), "国产", "庆余年3", shows.id]);
  await fails("VALIDATION", tokens.daily, "subscribe_update", { subscription: subscription.id, keyword: "" });
  // 真要回到任务目录本身，写 /
  await ok(tokens.daily, "subscribe_update", { subscription: subscription.id, subPath: "/" });
  assert.equal(getSubscription(subscription.id)!.subPath, "");
  await fails("VALIDATION", tokens.daily, "subscribe_update", { subscription: subscription.id, airFrom: "now", airTo: day(9) });
});

test("真建：默认先问，auto 要明说；同一部再订不报错、直接回那一条；总览里看得到有几部", async () => {
  const r = await ok(tokens.daily, "subscribe_add", { tmdbId: 1170608, type: "movie", task: "movies", airFrom: day(40), dryRun: false });
  assert.equal(r.created, true);
  assert.equal(r.subscription.state, "waiting");
  assert.equal(r.subscription.mode, "ask");
  assert.equal(r.openInUi, "http://nas:3000/follow");
  const row = getSubscription(r.subscription.id)!;
  assert.equal(row.mode, "ask");
  assert.equal(row.airFrom, day(40));

  const again = await ok(tokens.daily, "subscribe_add", { title: "沙丘3", task: "movies" });
  assert.equal(again.created, false);
  assert.equal(again.subscription.id, r.subscription.id);
  assert.equal(listSubscriptions().length, 1);

  const auto = await addDune2({ mode: "auto", airFrom: day(40) });
  assert.equal(auto.subscription.mode, "auto");
  assert.deepEqual((await ok(tokens.read, "overview")).subscriptions, { open: 2, pendingConfirm: 0 });
});

test("剧集：默认订还没播的那一季，日期取它的首播日；now 是从现在起找；本地已经有的说出来", async () => {
  const p = await ok(tokens.daily, "subscribe_add", { title: "庆余年", task: "tv" });
  assert.equal(p.season, 3);
  assert.equal(p.airDate, day(30));
  assert.equal(p.airDateFrom, "TMDB 上第 3 季的首播日");
  assert.equal(p.startsSearching, `${day(29)} 18:00:00`);
  assert.deepEqual(p.seasons.map((s: { season: number }) => s.season), [1, 2, 3]);
  assert.equal(p.saveTo.path, "tv/庆余年 (2019)/Season 3");
  assert.match(p.afterSave, /转成追更/);

  owned = new Map([["tv:94427", [{ via: "local", taskId: shows.id, taskLabel: "acc · tv", path: "庆余年 (2019)", seasons: [2] }]]]);
  const s2 = await ok(tokens.daily, "subscribe_add", { tmdbId: 94427, type: "tv", season: 2, task: "tv", airFrom: "now" });
  assert.equal(s2.startsSearching, "建好就开始");
  assert.deepEqual(s2.alreadyHave, ["acc · tv · 庆余年 (2019)"]);
  assert.equal((await ok(tokens.daily, "subscribe_add", { tmdbId: 94427, type: "tv", season: 3, task: "tv" })).alreadyHave, undefined, "有的是第 2 季，不是这一季");
});

test("这部剧在这个任务里已经有 115 追更：默认续到它，continueFollow: false 另建", async () => {
  const f = await followJoy();
  const p = await ok(tokens.daily, "subscribe_add", { title: "庆余年", task: "tv" });
  assert.match(p.afterSave, /续到已有的追更「庆余年」/);
  // 续到追更的跟着它的位置走：说的得是那里，不是另外算出来的 Season 3，也不听 subPath 的
  const there = await ok(tokens.daily, "subscribe_add", { title: "庆余年", task: "tv", subPath: "4K" });
  assert.equal(there.saveTo.path, "tv/庆余年 (2019)");
  assert.match(there.saveTo.note, /跟着它原来的位置走，subPath 不起作用/);
  const other = await previewThenAdd({ title: "庆余年", task: "tv", season: 2, continueFollow: false });
  assert.match(other.p.afterSave, /转成追更/);
  assert.equal(other.row.followId, "");
  assert.equal((await previewThenAdd({ title: "庆余年", task: "tv" })).row.followId, f.id);
});

test("这部剧在追的是夸克的分享（自己会更新）：提醒再订会另建一条", async () => {
  drive.share!.frozen = false;
  await followJoy();
  const p = await ok(tokens.daily, "subscribe_add", { title: "庆余年", task: "tv" });
  assert.deepEqual(p.alreadyFollowing, ["庆余年"]);
  assert.match(p.alreadyFollowingNote, /另建一条追更/);
  assert.match(p.afterSave, /转成追更/);
});

test("设置里配了备用网盘：预览说找不到时换哪家、存进哪；列表里每条带上，备用网盘上找到的候选标出来", async () => {
  const quark: AccountInfo = { accountType: "quark", name: "q", cookie: "c" };
  const qtask: TaskDefinition = { id: "ms-q", account: "q", accountType: "quark", originPath: "qm", targetPath: "mcp-subscribe/qm", strmPrefix: "/mnt" };
  const qdrive = new FakeDrive("quark", quark, { share: true });
  replaceAccounts([account, quark]);
  replaceTasks([movies, shows, qtask]);
  setDriveProviderFactory((a) => (a.name === "acc" ? drive : a.name === "q" ? qdrive : null));
  patchAppSettings({ subscribe: { fallback: { movie: { taskId: "ms-q", subPath: "电影" } } } });
  try {
    const p = await ok(tokens.daily, "subscribe_add", { title: "沙丘3", task: "movies" });
    assert.equal(p.ifNotFound, "115 网盘上找不到时：上线 1 天后还没有能存的，也去夸克网盘找，存进 qm/电影/沙丘3 (2026)");
    const same = await ok(tokens.daily, "subscribe_add", { title: "沙丘3", task: "ms-q" });
    assert.equal(same.ifNotFound, undefined, "选的就是夸克的任务：不换，不用说");

    const s = await createSubscription({ mediaType: "movie", tmdbId: 693134, taskId: movies.id, mode: "ask" });
    updateSubscription(s.id, {
      pending: [
        {
          code: "qdune",
          password: "",
          url: qdrive.share!.linkFor("qdune"),
          title: "沙丘2 1080p",
          shareTitle: "",
          files: ["沙丘2.mkv"],
          total: 1,
          bytes: 6 * GB,
          evidence: "片名和年份都对得上",
          strong: true,
          at: Date.now(),
          fallback: { taskId: "ms-q", subPath: "电影", kind: "quark" },
        },
      ],
    });
    const { subscription } = await ok(tokens.read, "subscribe_list", { subscription: s.id });
    assert.match(subscription.ifNotFound, /起也找夸克网盘，存进 qm\/电影\/沙丘2 \(2024\)$/);
    assert.equal(subscription.pending[0].foundOn, "备用的夸克网盘");
    assert.equal(subscription.pending[0].savesTo, "q · qm / 电影");

    // 存进备用那家：整理、复制走不走看备用的任务，不看订阅上写的那个（评审）
    replaceTasks([movies, shows, { ...qtask, organize: { mode: "review", libraryType: "movie" } }]);
    qdrive.tree.addDir("/qm");
    qdrive.share!.define("qdune", { title: "沙丘2" }).addFile("/沙丘2.2024.1080p.mkv", { size: 6 * GB });
    const r = await ok(tokens.daily, "subscribe_pick", { subscription: s.id, code: "qdune", action: "accept" });
    assert.equal(r.subscription.state, "done");
    assert.equal(r.subscription.result.savedOn, "备用的夸克网盘");
    assert.ok(r.organize, "备用的任务开着整理：要说清交给整理了没有");
  } finally {
    replaceAccounts([account]);
  }
});

test("本地已经有了的：预览怎么说，到那一步就怎么做", async () => {
  owned = new Map([["movie:693134", [{ via: "local", taskId: movies.id, taskLabel: "acc · movies", path: "沙丘2 (2024)", seasons: [] }]]]);
  assert.match((await ok(tokens.daily, "subscribe_add", { title: "沙丘2", tmdbId: 693134, type: "movie", task: "movies" })).alreadyHaveNote, /照样会先问，点头就会再存一份/);
  const { subscription } = await addDune2();
  await ok(tokens.daily, "subscribe_check", { subscription: subscription.id });
  await ok(tokens.daily, "subscribe_pick", { subscription: subscription.id, code: "dune", action: "accept" });
  assert.equal(drive.share!.calls.receive, 1, "先问的：点头就存了");

  replaceSubscriptions([]);
  assert.match((await ok(tokens.daily, "subscribe_add", { tmdbId: 693134, type: "movie", task: "movies", mode: "auto" })).alreadyHaveNote, /不会再存/);
  const auto = await addDune2({ mode: "auto" });
  const r = await ok(tokens.daily, "subscribe_check", { subscription: auto.subscription.id });
  assert.match(r.subscription.stateText, /本地已经有了/);
  assert.equal(drive.share!.calls.receive, 1, "自动的：没有再存");
});

test("找一次（先问）：合格的进候选，不带提取码；拒绝的不再提；确认的转存入库", async () => {
  const { subscription } = await addDune2();
  const r = await ok(tokens.daily, "subscribe_check", { subscription: "沙丘2" });
  assert.equal(r.state, "done");
  assert.match(r.found, /2 条等你确认/);
  assert.match(r.next, /subscribe_pick/);
  assert.equal(drive.share!.calls.receive, 0, "先问的不往网盘里存");

  const list = await call(tokens.read, "subscribe_list", { show: "pending" });
  const s = list.data.subscriptions[0];
  assert.equal(s.state, "pending");
  const strong = s.pending.find((c: { code: string }) => c.code === "dune");
  assert.equal(strong.confident, true);
  assert.equal(strong.size, "18.0 GB");
  assert.equal(strong.why, "片名「沙丘2」和年份 2024 都对得上");
  assert.deepEqual(strong.sample, ["沙丘2.Dune.Part.Two.2024.2160p.WEB-DL.mkv"]);
  assert.equal(s.pending.find((c: { code: string }) => c.code === "duneweak").confident, false);
  for (const text of [JSON.stringify(r), list.text]) assert.equal(text.includes(PASSWORD), false, "提取码用不着给模型");
  assert.deepEqual((await ok(tokens.read, "overview")).subscriptions, { open: 1, pendingConfirm: 1 });

  const no = await ok(tokens.daily, "subscribe_pick", { subscription: subscription.id, code: "duneweak", action: "reject" });
  assert.equal(no.rejected, "duneweak");
  assert.deepEqual(no.subscription.pending.map((c: { code: string }) => c.code), ["dune"]);
  const gone = await fails("CANDIDATE_NOT_FOUND", tokens.daily, "subscribe_pick", { subscription: subscription.id, code: "duneweak", action: "accept" });
  assert.deepEqual(gone.pending.map((c: { code: string }) => c.code), ["dune"], "顺便说现在有哪些");

  const yes = await ok(tokens.daily, "subscribe_pick", { subscription: subscription.id, code: "dune", action: "accept" });
  assert.equal(yes.subscription.state, "done");
  assert.equal(yes.subscription.result.savedTo, "movies/沙丘2 (2024)");
  assert.equal(yes.subscription.result.strmGenerated, 1);
  assert.equal(drive.share!.calls.receive, 1);
  assert.ok(fs.existsSync(path.join(LOCAL, "movies", "沙丘2 (2024)", "沙丘2.Dune.Part.Two.2024.2160p.WEB-DL.strm")));

  // 入库了的默认不列；再找一次照实说，不当错误
  assert.equal((await ok(tokens.read, "subscribe_list")).total, 0);
  assert.equal((await ok(tokens.read, "subscribe_list", { show: "done" })).total, 1);
  assert.equal((await ok(tokens.daily, "subscribe_check", { subscription: subscription.id })).state, "already_done");
});

test("找一次（自动）：把握大的直接入库，剧集转成追更，任务开着自动整理的带回怎么整理", async () => {
  replaceTasks([movies, { ...shows, organize: { mode: "review", libraryType: "tv" } }]);
  await ok(tokens.daily, "subscribe_add", { tmdbId: 117552, type: "tv", season: 1, task: "tv", airFrom: "now", mode: "auto", dryRun: false });
  const r = await ok(tokens.daily, "subscribe_check", { subscription: "繁花" });
  assert.equal(r.subscription.state, "done");
  assert.match(r.subscription.stateText, /转成追更「繁花 第 1 季」/);
  assert.equal(r.subscription.result.files, 2);
  assert.equal(r.subscription.result.follow.mode, "created");
  assert.ok(r.organize, "任务开着整理：要说清交给整理了没有");
  assert.equal(listShareFollows().length, 1);
});

test("剧集一集一条分享（先问）：点了一条入库，别的不作废——列表里还看得到、说清只补哪几集，再点就补上；都办完才算没事了", async () => {
  for (const ep of [1, 2]) {
    drive.share!.define(`ep${ep}`, { title: `繁花 第0${ep}集`, password: PASSWORD, ownerId: "u9" }).addFile(`/繁花.2023.S01E0${ep}.2160p.mkv`, { size: 3 * GB, hash: `he${ep}` });
  }
  hits.繁花 = [hit("ep1", "繁花 (2023) 第01集"), hit("ep2", "繁花 (2023) 第02集")];
  const { subscription } = await ok(tokens.daily, "subscribe_add", { tmdbId: 117552, type: "tv", season: 1, task: "tv", airFrom: "now", dryRun: false });
  await ok(tokens.daily, "subscribe_check", { subscription: subscription.id });
  const first = await ok(tokens.daily, "subscribe_pick", { subscription: subscription.id, code: "ep2", action: "accept" });
  assert.equal(first.subscription.state, "done");
  assert.match(first.subscription.stateText, /^入库了，转成追更「繁花 第 1 季」接着追；还有 1 条候选里有没存过的集，等用户确认$/);
  assert.deepEqual(first.subscription.pending.map((c: { code: string; missing: string[]; onAccept: string }) => [c.code, c.missing, c.onAccept]), [["ep1", ["S01E01"], "只补追更没存过的集，存进追更的位置"]]);

  // 入库了，但还有候选等着：默认的列表、pending 里都还在，总览也数着
  assert.equal((await ok(tokens.read, "subscribe_list")).total, 1);
  assert.equal((await ok(tokens.read, "subscribe_list", { show: "pending" })).subscriptions[0].pending[0].code, "ep1");

  const second = await ok(tokens.daily, "subscribe_pick", { subscription: subscription.id, code: "ep1", action: "accept" });
  assert.equal(second.saved, "补上了 1 个文件（繁花.2023.S01E01.2160p.mkv）→ tv/繁花 (2023)/Season 1，生成 1 个 strm（追更「繁花 第 1 季」）");
  assert.equal(second.subscription.result.files, 2);
  assert.equal(second.subscription.pending, undefined);
  assert.ok(drive.tree.get("/tv/繁花 (2023)/Season 1/繁花.2023.S01E01.2160p.mkv"));
  assert.equal(listShareFollows().length, 1);
  assert.equal((await ok(tokens.read, "subscribe_list")).total, 0, "都办完了：默认不再列");
  for (const text of [JSON.stringify(first), JSON.stringify(second)]) assert.equal(text.includes(PASSWORD), false);
});

test("续到追更：订阅上选了不整理，续之前写到那条追更上，任务开着自动整理这次和以后也不整理；结果里不说交了整理", async () => {
  replaceTasks([movies, { ...shows, organize: { mode: "review", libraryType: "tv" } }]);
  const f = await followJoy();
  const s2 = drive.share!.define("joy2", { title: "庆余年 第二季 (2024)", ownerId: "u4" });
  s2.addFile("/庆余年 第二季 (2024)/庆余年.S02E01.2024.2160p.mkv", { size: 3 * GB, hash: "h6" });
  hits["庆余年"] = [hit("joy2", "庆余年 第二季 (2024) 4K")];
  const { row } = await previewThenAdd({ title: "庆余年", task: "tv", season: 2, airFrom: "now", mode: "auto", organize: false });
  const r = await ok(tokens.daily, "subscribe_check", { subscription: row.id });
  assert.equal(r.subscription.result?.follow.mode, "continued", JSON.stringify(r));
  assert.equal(listShareFollows().find((x) => x.id === f.id)?.organize, false, "订阅上明说了：续上的追更也不整理");
  assert.equal(r.organize, undefined, "没交给整理，别说成交了");
});

test("暂停的不找；改：继续、换日子、换任务、换成自动；什么都没给、入库了的改不了", async () => {
  const { subscription } = await addDune2({ airFrom: day(40) });
  const off = await ok(tokens.daily, "subscribe_update", { subscription: subscription.id, enabled: false });
  assert.equal(off.subscription.state, "paused");
  await fails("SUBSCRIPTION_PAUSED", tokens.daily, "subscribe_check", { subscription: subscription.id });
  assert.equal(drive.share!.calls.list, 0, "没去打开分享");

  const on = await ok(tokens.daily, "subscribe_update", { subscription: subscription.id, enabled: true, airFrom: day(50), mode: "auto", task: "tv", keyword: "Dune" });
  assert.equal(on.subscription.state, "waiting");
  assert.equal(on.subscription.airDate, day(50));
  assert.equal(on.subscription.mode, "auto");
  assert.equal(on.subscription.task, "acc · tv");
  assert.equal(on.subscription.keyword, "Dune");
  assert.equal((await ok(tokens.daily, "subscribe_update", { subscription: subscription.id, airFrom: "now" })).subscription.airDate, "没填，从订阅起就找");
  await fails("VALIDATION", tokens.daily, "subscribe_update", { subscription: subscription.id });
  await fails("SUBSCRIPTION_NOT_FOUND", tokens.daily, "subscribe_update", { subscription: "没有这条", enabled: true });
});

test("删：日常档看不到这个工具；新协议客户端先弹确认框（不放片名），拒绝就不删；老协议照常", async (t) => {
  personAnswers(t);
  const { subscription } = await addDune2({ airFrom: day(40) });
  const asked: string[] = [];
  await fails("DECLINED", tokens.full, "subscribe_delete", { subscription: subscription.id }, (m) => (asked.push(m), { action: "decline" }));
  assert.equal(asked.length, 1);
  assert.match(asked[0], /TMDB 电影 693134.*存到「acc · movies」/);
  assert.equal(asked[0].includes("沙丘"), false, "确认框里不放第三方写的字");
  assert.ok(getSubscription(subscription.id), "拒绝了就不删");
  assert.equal((await ok(tokens.full, "subscribe_delete", { subscription: subscription.id }, () => ({ action: "accept", content: { confirm: true } }))).deleted, true);
  assert.equal(getSubscription(subscription.id), null);

  await addDune2({ airFrom: day(40) });
  assert.equal((await ok(tokens.full, "subscribe_delete", { subscription: "沙丘2" })).deleted, true);
});

test("没配 TMDB 订不了、说清去哪配；没配资源搜索能订，但要说不会去找", async () => {
  patchAppSettings({ tmdb: { apiKey: "" } });
  await fails("TMDB_NOT_CONFIGURED", tokens.daily, "subscribe_add", { tmdbId: 693134, type: "movie", task: "movies" });
  patchAppSettings({ tmdb: { apiKey: "x" }, pansou: { baseUrl: "" } });
  assert.match((await ok(tokens.daily, "subscribe_add", { tmdbId: 693134, type: "movie", task: "movies" })).warning, /还没配资源搜索/);
  assert.match((await ok(tokens.read, "subscribe_list")).warning, /还没配资源搜索/);
});
