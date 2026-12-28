/**
 * 订阅：上线前不找，到时间按片名找、认片、入库；剧集转成追更；续到已有的 115 追更；先问我；本地已有；失败退避；提醒和停下。
 * 网盘和分享是内存假网盘（test/fake-drive.ts），资源搜索、TMDB、本地已有都是桩。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/services/subscribe/service.itest.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import type { AccountInfo, AppSettings, LibraryOwned, ResourceHit, TaskDefinition } from "@openstrm/shared";
import { KEY } from "../../db/keys.js";
import { listAccounts, replaceAccounts } from "../../db/repositories/accounts.js";
import { readKv, writeKv } from "../../db/repositories/life.js";
import { getShareFollow, listShareFollows, updateShareFollow } from "../../db/repositories/share-follows.js";
import { readAppSettings, replaceAppSettings, writeAppSetting } from "../../db/repositories/settings.js";
import { getSubscription, replaceSubscriptions, updateSubscription } from "../../db/repositories/subscriptions.js";
import { listTasks, replaceTasks } from "../../db/repositories/tasks.js";
import { HttpError } from "../../lib/http-error.js";
import { DATA_DIR } from "../../paths.js";
import { accountHealth, clearAccountHealth } from "../drive/account-health.js";
import { setDriveProviderFactory } from "../drive/registry.js";
import { events } from "../events.js";
import type { FilesLandedEvent } from "../events.js";
import { FakeDrive } from "../../test/fake-drive.js";
import type { NotifyEvent } from "../notify.js";
import { __test_resetFollows, checkFollow, createFollow, deleteFollow, resolvePending, setFollowServiceDeps } from "../follow/service.js";
import type { TmdbAirInfo, TmdbDetails, TmdbSearchResult } from "../tmdb.js";
import {
  __test_resetSubscribe,
  checkSubscription,
  createSubscription,
  fallbackSettingsChanged,
  listSubscriptionSummaries,
  prepareSubscribe,
  recoverInterruptedSubscriptions,
  removeSubscription,
  resolveCandidate,
  searchWorks,
  setSubscribeServiceDeps,
  tickSubscriptions,
  updateSubscriptionSettings,
} from "./service.js";

const GB = 1024 ** 3;
const MB = 1024 ** 2;
const HOUR = 3600_000;
const DAY = 24 * HOUR;

let baseline: { tasks: TaskDefinition[]; accounts: AccountInfo[]; settings: AppSettings };
const account: AccountInfo = { accountType: "115", name: "acc", cookie: "c" };
const quark: AccountInfo = { accountType: "quark", name: "q", cookie: "c" };
const movies: TaskDefinition = { id: "tm", account: "acc", accountType: "115", originPath: "movies", targetPath: "movies", strmPrefix: "/mnt" };
const shows: TaskDefinition = { id: "tt", account: "acc", accountType: "115", originPath: "tv", targetPath: "tv", strmPrefix: "/mnt" };
const qmovies: TaskDefinition = { id: "tq", account: "q", accountType: "quark", originPath: "qm", targetPath: "qm", strmPrefix: "/mnt" };

/** 2026-12-14 10:00 本地时间 */
const T0 = new Date(2026, 11, 14, 10, 0).getTime();
let now = T0;
const at = (y: number, m: number, d: number, h = 0) => new Date(y, m - 1, d, h).getTime();
const iso = (ms: number) => new Date(ms).toISOString();

let drive: FakeDrive;
let qdrive: FakeDrive;
let notified: NotifyEvent[] = [];
let landed: FilesLandedEvent[] = [];
const events_ = (type: NotifyEvent["type"]) => notified.filter((e) => e.type === type);

/* ---- 资源搜索的桩：关键词 → 结果 ---- */
let searched: string[] = [];
let hitsByKeyword = new Map<string, ResourceHit[]>();
let searchError: Error | null = null;
/** 搜到一半时叫一次：测「找的这一两分钟里人改了主意」「正等着搜索结果时停服务」 */
let onSearch: ((keyword: string, signal?: AbortSignal) => void | Promise<void>) | null = null;
const hit = (code: string, title: string, over: Partial<ResourceHit> = {}): ResourceHit => ({
  key: `115:${code}`,
  kind: "115",
  panType: "115",
  panLabel: "115",
  url: drive.share!.linkFor(code),
  title,
  publishedAt: iso(at(2026, 12, 20, 21)),
  source: { type: "tg", name: "chan" },
  action: "share",
  ...over,
});

/* ---- TMDB 的桩 ---- */
const details = (over: Partial<TmdbDetails> & Pick<TmdbDetails, "id" | "mediaType" | "title" | "year">): TmdbDetails => ({
  originalTitle: over.title,
  enTitle: "",
  posterUrl: "",
  imdbId: "",
  genreIds: [],
  countries: [],
  originalLanguage: "zh",
  aliases: [],
  ...over,
});
const DETAILS = new Map<string, TmdbDetails>([
  ["movie:693134", details({ id: 693134, mediaType: "movie", title: "沙丘2", originalTitle: "Dune: Part Two", enTitle: "Dune: Part Two", year: "2024", aliases: ["沙丘：第二部"], collection: null })],
  ["tv:117552", details({ id: 117552, mediaType: "tv", title: "繁花", enTitle: "Blossoms Shanghai", year: "2023", seasons: [{ season: 1, episodeCount: 30 }], lastAired: null })],
  ["tv:94427", details({ id: 94427, mediaType: "tv", title: "庆余年", enTitle: "Joy of Life", year: "2019", seasons: [{ season: 1, episodeCount: 46 }, { season: 2, episodeCount: 36 }], lastAired: null })],
]);
const air = (over: Partial<TmdbAirInfo>): TmdbAirInfo => ({ status: "", overview: "", releaseDate: "", releases: [], firstAirDate: "", seasons: [], nextEpisode: null, ...over });
const AIR = new Map<string, TmdbAirInfo>([
  [
    "movie:693134",
    air({
      status: "Released",
      releaseDate: "2024-02-27",
      releases: [
        { country: "US", type: 3, date: "2024-03-01" },
        { country: "CN", type: 3, date: "2024-03-08" },
        { country: "US", type: 4, date: "2024-04-16" },
      ],
    }),
  ],
  [
    "tv:117552",
    air({
      status: "Ended",
      firstAirDate: "2023-12-27",
      seasons: [
        { season: 0, name: "特别篇", airDate: "", episodeCount: 2 },
        { season: 1, name: "第 1 季", airDate: "2023-12-27", episodeCount: 30 },
      ],
    }),
  ],
  [
    "tv:94427",
    air({
      status: "Returning Series",
      firstAirDate: "2019-11-26",
      seasons: [
        { season: 1, name: "第 1 季", airDate: "2019-11-26", episodeCount: 46 },
        { season: 2, name: "第 2 季", airDate: "2024-05-16", episodeCount: 36 },
        { season: 3, name: "第 3 季", airDate: "", episodeCount: 0 },
      ],
    }),
  ],
]);
/** 按片名找：「种类:片名」，带年份的「种类:片名:年份」 */
let TMDB_FOUND: Record<string, TmdbSearchResult[]> = {};
let tmdbOn = true;
/** 给了就让 TMDB 详情等它（测同时建两次） */
let tmdbGate: Promise<void> | null = null;
/** 给了就让「本地已有」抛这个错（测一轮里意外出错） */
let ownedError: Error | null = null;

/* ---- 本地已有的桩 ---- */
let owned = new Map<string, LibraryOwned[]>();

/* ---- 网盘和分享 ---- */
function seed(): void {
  drive = new FakeDrive("115", account, { share: true, withHash: true });
  drive.share!.frozen = true;
  drive.tree.addDir("/movies");
  drive.tree.addDir("/tv");
  const dune = drive.share!.define("dune", { title: "沙丘2 (2024) 4K", password: "8023", ownerId: "u-dune" });
  dune.addFile("/沙丘2.Dune.Part.Two.2024.2160p.WEB-DL.mkv", { size: 18 * GB, hash: "h-dune" });
  dune.addFile("/沙丘2.Dune.Part.Two.2024.2160p.WEB-DL.chs.ass", { size: 50_000, hash: "h-ass" });
  dune.addFile("/【更多资源】加群.mp4", { size: 20 * MB, hash: "h-ad" });
  drive.share!.define("dunecam", { title: "沙丘2", ownerId: "u-cam" }).addFile("/沙丘2.2024.HDCAM.1080p.mkv", { size: 2 * GB });
  drive.share!.define("duneweak", { title: "沙丘2", ownerId: "u-weak" }).addFile("/沙丘2.mkv", { size: 3 * GB, hash: "h-weak" });
  drive.share!.define("trailer", { title: "沙丘2 预告", ownerId: "u-t" }).addFile("/沙丘2 预告.mp4", { size: 300 * MB });

  const show = drive.share!.define("show", { title: "繁花 4K 更新至02集", ownerId: "u-show" });
  show.addDir("/繁花 (2023)", { id: "SHOWDIR" });
  show.addFile("/繁花 (2023)/繁花.S01E01.2160p.mkv", { size: 3 * GB, hash: "h-e1" });
  show.addFile("/繁花 (2023)/繁花.S01E02.2160p.mkv", { size: 3 * GB, hash: "h-e2" });
  show.addFile("/繁花 (2023)/poster.jpg", { size: 300_000, hash: "h-poster" });

  // 庆余年：同一个人先发了第 1 季的整包，后来发第 2 季
  const s1 = drive.share!.define("joy1", { title: "庆余年 (2019)", ownerId: "u-joy" });
  s1.addDir("/庆余年 (2019)", { id: "JOY" });
  s1.addDir("/庆余年 (2019)/Season 1", { id: "J1" });
  s1.addFile("/庆余年 (2019)/Season 1/庆余年.S01E01.mkv", { id: "J1E1", size: 2 * GB, hash: "h-j1e1" });
  s1.addFile("/庆余年 (2019)/Season 1/庆余年.S01E02.mkv", { id: "J1E2", size: 2 * GB, hash: "h-j1e2" });
  const s2 = drive.share!.define("joy2", { title: "庆余年 第二季 (2024)", ownerId: "u-joy" });
  s2.addDir("/庆余年 第二季 (2024)", { id: "JOY2" });
  s2.addFile("/庆余年 第二季 (2024)/庆余年.S02E01.2024.2160p.mkv", { size: 3 * GB, hash: "h-j2e1" });
  s2.addFile("/庆余年 第二季 (2024)/庆余年.S02E02.2024.2160p.mkv", { size: 3 * GB, hash: "h-j2e2" });

  qdrive = new FakeDrive("quark", quark, { share: true });
  qdrive.tree.addDir("/qm");
  qdrive.share!.define("qdune", { title: "沙丘2" }).addFile("/沙丘2.2024.1080p.WEB-DL.mkv", { size: 6 * GB });
  setDriveProviderFactory((a) => (a.name === "acc" ? drive : a.name === "q" ? qdrive : null));
}

const LOCAL = (task: string) => path.join(DATA_DIR, task);
const strmExists = (rel: string) => fs.existsSync(path.join(DATA_DIR, ...rel.split("/")));

before(() => {
  baseline = { tasks: listTasks(), accounts: listAccounts(), settings: readAppSettings() };
  replaceAppSettings({ ...baseline.settings, strmExtensions: [".mkv", ".mp4"], downloadExtensions: [], pansou: { baseUrl: "http://pansou.test" } });
  const search = async (keyword: string, signal?: AbortSignal) => {
    searched.push(keyword);
    await onSearch?.(keyword, signal);
    if (searchError) throw searchError;
    return hitsByKeyword.get(keyword) ?? [];
  };
  setSubscribeServiceDeps({
    notify: async (ev) => {
      notified.push(ev);
    },
    now: () => now,
    random: () => 0.5,
    gapMs: 0,
    search,
    tmdb: () =>
      tmdbOn
        ? {
            details: async (kind, id) => {
              if (tmdbGate) await tmdbGate;
              return DETAILS.get(`${kind}:${id}`) ?? null;
            },
            airInfo: async (kind, id) => AIR.get(`${kind}:${id}`) ?? null,
            search: async (query, kind, year) => TMDB_FOUND[`${kind}:${query}${year ? `:${year}` : ""}`] ?? [],
          }
        : null,
    owned: async () => {
      if (ownedError) throw ownedError;
      return owned;
    },
  });
  setFollowServiceDeps({
    notify: async (ev) => {
      notified.push(ev);
    },
    now: () => now,
    random: () => 0.5,
    gapMs: 0,
    search,
  });
  events.on("files.landed", (ev) => {
    landed.push(ev);
  });
});

beforeEach(async () => {
  await __test_resetFollows();
  __test_resetSubscribe();
  replaceSubscriptions([]);
  seed();
  notified = [];
  landed = [];
  searched = [];
  hitsByKeyword = new Map();
  searchError = null;
  onSearch = null;
  tmdbOn = true;
  TMDB_FOUND = {};
  tmdbGate = null;
  ownedError = null;
  owned = new Map();
  AIR.set("movie:693134", { ...AIR.get("movie:693134")!, releaseDate: "2024-02-27" });
  now = T0;
  replaceTasks([movies, shows, qmovies]);
  replaceAccounts([account, quark]);
  writeAppSetting("pansou", { baseUrl: "http://pansou.test" });
  writeAppSetting("subscribe", {});
  for (const t of ["movies", "tv", "qm"]) fs.rmSync(LOCAL(t), { recursive: true, force: true });
});

after(async () => {
  await __test_resetFollows();
  __test_resetSubscribe();
  replaceSubscriptions([]);
  setSubscribeServiceDeps(null);
  setFollowServiceDeps(null);
  setDriveProviderFactory(null);
  replaceTasks(baseline.tasks);
  replaceAccounts(baseline.accounts);
  replaceAppSettings(baseline.settings);
  for (const t of ["movies", "tv", "qm"]) fs.rmSync(LOCAL(t), { recursive: true, force: true });
});

const subscribeDune = (over: Record<string, unknown> = {}) => createSubscription({ mediaType: "movie", tmdbId: 693134, taskId: "tm", ...over });

test("订阅弹框要的：电影各地区最早的院线 / 数字版日期；剧集的各季（不含特别篇）和默认季；没配 TMDB 说清楚", async () => {
  const m = await prepareSubscribe("movie", 693134);
  assert.equal(m.title, "沙丘2");
  assert.equal(m.theatrical, "2024-03-01");
  assert.equal(m.digital, "2024-04-16");
  assert.deepEqual(m.existing, []);
  const tv = await prepareSubscribe("tv", 94427);
  assert.deepEqual(
    tv.seasons.map((s) => s.season),
    [1, 2, 3],
  );
  assert.equal(tv.defaultSeason, 3, "第 3 季还没定日子：默认订它");
  assert.equal((await prepareSubscribe("tv", 117552)).defaultSeason, 1, "都播完了是最后一季");
  tmdbOn = false;
  await assert.rejects(prepareSubscribe("movie", 693134), (err: HttpError) => err.status === 400 && /TMDB/.test(err.message));
});

test("建订阅：存下认片用的写法和年份；上线前等着、不搜；同一部再订 409；日期不对拒", async () => {
  const s = await subscribeDune({ airFrom: "2026-12-20" });
  assert.equal(s.phase, "waiting");
  assert.equal(s.airTo, "2026-12-20", "只填了起点的是确切的一天");
  assert.equal(s.nextCheckAt, at(2026, 12, 20) - 6 * HOUR);
  assert.equal(s.intervalMinutes, null);
  const row = getSubscription(s.id)!;
  assert.ok(row.titles.includes("沙丘2") && row.titles.includes("duneparttwo"));
  assert.deepEqual(row.years, ["2024"]);

  await tickSubscriptions();
  assert.deepEqual(searched, [], "上线前不搜");

  await assert.rejects(subscribeDune(), (err: HttpError) => err.status === 409);
  await assert.rejects(createSubscription({ mediaType: "movie", tmdbId: 1, taskId: "tm", airFrom: "2026-02-30" }), (err: HttpError) => err.status === 400);
  await assert.rejects(createSubscription({ mediaType: "movie", tmdbId: 1, taskId: "tm", airFrom: "2026-12-20", airTo: "2026-12-01" }), (err: HttpError) => err.status === 400);
  await assert.rejects(createSubscription({ mediaType: "tv", tmdbId: 117552, taskId: "tt" }), (err: HttpError) => err.status === 400 && /哪一季/.test(err.message));
  await assert.rejects(createSubscription({ mediaType: "movie", tmdbId: 1, taskId: "nope" }), (err: HttpError) => err.status === 404);
});

test("到点自动入库：枪版凭帖子就跳过、弱证据的不要，强证据的转存进「片名 (年份)」、带整理提示、生成 strm、通知", async () => {
  const s = await subscribeDune({ airFrom: "2026-12-20" });
  hitsByKeyword.set("沙丘2", [hit("dunecam", "沙丘2 HDCAM 抢先版"), hit("duneweak", "沙丘2"), hit("dune", "沙丘2 (2024) 4K WEB-DL")]);
  now = at(2026, 12, 20, 22);
  await tickSubscriptions();
  assert.deepEqual(searched, ["沙丘2"]);

  const done = getSubscription(s.id)!;
  assert.equal(done.status, "done");
  assert.equal(done.result?.code, "dune");
  assert.equal(done.result?.target, "movies/沙丘2 (2024)");
  assert.equal(done.result?.generated, 1);
  assert.ok(drive.tree.get("/movies/沙丘2 (2024)/沙丘2.Dune.Part.Two.2024.2160p.WEB-DL.mkv"));
  assert.ok(drive.tree.get("/movies/沙丘2 (2024)/沙丘2.Dune.Part.Two.2024.2160p.WEB-DL.chs.ass"), "字幕跟着视频走");
  assert.equal(drive.tree.get("/movies/沙丘2 (2024)/【更多资源】加群.mp4"), undefined, "广告文件不带");
  assert.ok(strmExists("movies/沙丘2 (2024)/沙丘2.Dune.Part.Two.2024.2160p.WEB-DL.strm"));

  assert.equal(landed.length, 1);
  assert.equal(landed[0].trigger, "subscribe");
  assert.deepEqual(
    landed[0].hints?.map((h) => [h.path, h.mediaType, h.tmdbId, h.origin, h.label]),
    [["沙丘2 (2024)/沙丘2.Dune.Part.Two.2024.2160p.WEB-DL.mkv", "movie", 693134, "subscribe", "沙丘2"]],
  );
  const ev = events_("subscribe-done");
  assert.equal(ev.length, 1);
  assert.equal(ev[0].type === "subscribe-done" && ev[0].link, "沙丘2 (2024) 4K WEB-DL");
  assert.equal(events_("subscribe-candidate").length, 0, "入库了的那一轮，弱证据的不再拿去问");

  // 入库了就不再找
  now += DAY;
  await tickSubscriptions();
  assert.deepEqual(searched, ["沙丘2"]);
  await assert.rejects(checkSubscription(s.id), (err: HttpError) => err.status === 400);
});

test("先问我：都进待确认、发通知；拒绝的不再提，下一轮不重复问；接受的照它入库", async () => {
  const s = await subscribeDune({ mode: "ask" });
  hitsByKeyword.set("沙丘2", [hit("duneweak", "沙丘2"), hit("dune", "沙丘2 (2024) 4K")]);
  await checkSubscription(s.id);
  let row = getSubscription(s.id)!;
  assert.deepEqual(row.pending.map((p) => [p.code, p.strong]).sort(), [
    ["dune", true],
    ["duneweak", false],
  ]);
  assert.equal(events_("subscribe-candidate").length, 2);
  assert.equal(drive.share!.calls.receive, 0, "先问的不转存");
  const weak = row.pending.find((p) => p.code === "duneweak")!;
  assert.match(weak.evidence, /没有年份可对/);
  assert.equal(weak.total, 1);
  assert.equal(weak.bytes, 3 * GB);

  await resolveCandidate(s.id, "duneweak", "reject");
  row = getSubscription(s.id)!;
  assert.deepEqual(
    row.pending.map((p) => p.code),
    ["dune"],
  );
  assert.equal(row.examined.find((x) => x.code === "duneweak")?.verdict, "rejected");

  notified = [];
  await checkSubscription(s.id);
  assert.equal(events_("subscribe-candidate").length, 0, "看过的、等着的都不再打开、不再问");

  const r = await resolveCandidate(s.id, "dune", "accept");
  assert.equal(r.subscription.status, "done");
  assert.match(r.run?.text ?? "", /入库了/);
  assert.ok(drive.tree.get("/movies/沙丘2 (2024)/沙丘2.Dune.Part.Two.2024.2160p.WEB-DL.mkv"));
  await assert.rejects(resolveCandidate(s.id, "dune", "accept"), (err: HttpError) => err.status === 404);
});

test("自动订阅遇到弱证据：不存，拿去问", async () => {
  const s = await subscribeDune();
  hitsByKeyword.set("沙丘2", [hit("duneweak", "沙丘2")]);
  const r = await checkSubscription(s.id);
  assert.equal(r.subscription.status, "idle");
  assert.equal(r.subscription.pending.length, 1);
  assert.match(r.run?.text ?? "", /1 条等你确认/);
  assert.equal(drive.share!.calls.receive, 0);
});

test("一轮的说法：打开看了几条、为什么都不行、没打开的是为什么；同一句话不重复占动态", async () => {
  const s = await subscribeDune({ airFrom: "2026-12-20" });
  hitsByKeyword.set("沙丘2", [
    hit("trailer", "沙丘2 预告"),
    hit("dunecam", "沙丘2 1080p"),
    hit("early", "沙丘2 4K", { publishedAt: iso(at(2026, 12, 1)) }),
  ]);
  now = at(2026, 12, 20, 22);
  const r = await checkSubscription(s.id);
  assert.equal(r.run?.text, "搜到 3 条 115 网盘的分享，打开看了 2 条：1 条只有预告 / 花絮、1 条枪版；没打开的：1 条上线前发的");
  const again = await checkSubscription(s.id);
  assert.match(again.run?.text ?? "", /没打开的：2 条看过的、1 条上线前发的/);
  await checkSubscription(s.id);
  assert.equal(getSubscription(s.id)!.recent.length, 2, "同一句话只更新时间");
});

test("剧集：自动入库后转成追更（盯挑中的那组目录、快照里有没带的文件、关键词、找新链接）；追更再查一次不重复存", async () => {
  const s = await createSubscription({ mediaType: "tv", tmdbId: 117552, season: 1, taskId: "tt" });
  hitsByKeyword.set("繁花", [hit("show", "繁花 4K 更新至02集")]);
  await checkSubscription(s.id);
  const done = getSubscription(s.id)!;
  assert.equal(done.status, "done");
  assert.equal(done.result?.followMode, "created");
  assert.ok(drive.tree.get("/tv/繁花 (2023)/Season 1/繁花.S01E01.2160p.mkv"));
  assert.ok(drive.tree.get("/tv/繁花 (2023)/Season 1/繁花.S01E02.2160p.mkv"));
  assert.equal(drive.tree.get("/tv/繁花 (2023)/Season 1/poster.jpg"), undefined);
  assert.equal(landed[0].hints?.[0].seasonFallback, 1);

  const f = getShareFollow(done.result!.followId!)!;
  assert.equal(done.followId, f.id);
  assert.equal(f.name, "繁花 第 1 季");
  assert.equal(f.organize, null, "订阅没说整不整理：追更跟任务");
  assert.equal(f.shareCode, "show");
  assert.equal(f.watchCid, "SHOWDIR");
  assert.deepEqual(f.scope, [""]);
  assert.equal(f.subPath, "繁花 (2023)/Season 1");
  assert.equal(f.keyword, "繁花");
  assert.equal(f.find, "auto");
  assert.deepEqual(f.known.map((e) => e.path).sort(), ["poster.jpg", "繁花.S01E01.2160p.mkv", "繁花.S01E02.2160p.mkv"]);

  const receives = drive.share!.calls.receive;
  await checkFollow(f.id);
  assert.equal(drive.share!.calls.receive, receives, "订阅时的那条链接追更不会再存一遍");
});

test("续到已有的 115 追更（下一季）：走它的换链接，只存新的一季，不另建追更", async () => {
  const f = await createFollow({ shareCode: "joy1", watchCid: "JOY", watchPath: "庆余年 (2019)", scope: [""], taskId: "tt", subPath: "庆余年 (2019)", name: "庆余年" });
  updateShareFollow(f.id, {
    organized: [
      {
        dir: "Season 1",
        mediaType: "tv",
        tmdbId: 94427,
        title: "庆余年",
        year: "2019",
        season: null,
        seasonFallback: 1,
        episodeOffset: 0,
        workDir: "庆余年 (2019)",
        filesDir: "庆余年 (2019)/Season 1",
        titles: ["庆余年"],
        runId: "r1",
        prev: null,
        at: 0,
      },
    ],
    organize: false,
  });
  const prep = await prepareSubscribe("tv", 94427);
  assert.deepEqual(
    prep.follows.map((x) => [x.id, x.frozen]),
    [[f.id, true]],
  );
  await assert.rejects(createSubscription({ mediaType: "tv", tmdbId: 94427, season: 2, taskId: "tm", followId: f.id }), (err: HttpError) => err.status === 400);
  await assert.rejects(createSubscription({ mediaType: "movie", tmdbId: 693134, taskId: "tt", followId: f.id }), (err: HttpError) => err.status === 400);

  const s = await createSubscription({ mediaType: "tv", tmdbId: 94427, season: 2, taskId: "tt", followId: f.id });
  assert.deepEqual(getSubscription(s.id)!.years, ["2019", "2024"], "这一季的首播年也算");
  hitsByKeyword.set("庆余年", [hit("joy1", "庆余年 第一季"), hit("joy2", "庆余年 第二季 (2024) 4K")]);
  await checkSubscription(s.id);
  const done = getSubscription(s.id)!;
  assert.equal(done.status, "done", done.lastError);
  assert.equal(done.result?.followMode, "continued");
  assert.equal(done.result?.followId, f.id);
  assert.equal(done.result?.total, 2);
  assert.equal(listShareFollows().length, 1, "没另建追更");
  const after = getShareFollow(f.id)!;
  assert.ok(after.links.some((l) => l.code === "joy2" && l.via === "search"));
  assert.ok(after.known.some((e) => e.path.endsWith("庆余年.S02E01.2024.2160p.mkv")));
  assert.equal(after.organize, false, "订阅没说整不整理：续上的追更不动");
});

test("本地已经有了的电影：不转存，标入库、说在哪", async () => {
  owned.set("movie:693134", [{ via: "local", taskId: "tm", taskLabel: "acc · movies", path: "沙丘2 (2024) [tmdbid=693134]", seasons: [] }]);
  const s = await subscribeDune();
  hitsByKeyword.set("沙丘2", [hit("dune", "沙丘2 (2024) 4K")]);
  await checkSubscription(s.id);
  const row = getSubscription(s.id)!;
  assert.equal(row.status, "done");
  assert.match(row.result?.note ?? "", /本地已经有了（acc · movies · 沙丘2 \(2024\) \[tmdbid=693134\]）/);
  assert.equal(drive.share!.calls.receive, 0);
  assert.equal(events_("subscribe-done").length, 1);
});

test("落点里已经有同名的视频（删了订阅又订一次）：不再存一遍，标入库、说已经有了", async () => {
  const first = await subscribeDune();
  hitsByKeyword.set("沙丘2", [hit("dune", "沙丘2 (2024) 4K")]);
  await checkSubscription(first.id);
  assert.equal(getSubscription(first.id)!.status, "done");
  const receives = drive.share!.calls.receive;
  replaceSubscriptions([]);

  const again = await subscribeDune();
  await checkSubscription(again.id);
  const row = getSubscription(again.id)!;
  assert.equal(row.status, "done");
  assert.match(row.result?.note ?? "", /网盘上「movies\/沙丘2 \(2024\)」里已经有这些视频了/);
  assert.equal(drive.share!.calls.receive, receives, "没有再转存");
});

test("落点里已经有第 1 集：第 10 集和它的字幕照存（评审：按开头认，1 把 10 也当成有了）", async () => {
  const share = drive.share!.define("show10", { title: "繁花", ownerId: "u-s10" });
  share.addDir("/繁花 (2023)", { id: "S10" });
  share.addFile("/繁花 (2023)/繁花 (2023) 1.mkv", { size: 3 * GB, hash: "h-a1" });
  share.addFile("/繁花 (2023)/繁花 (2023) 10.mkv", { size: 3 * GB, hash: "h-a10" });
  share.addFile("/繁花 (2023)/繁花 (2023) 10.chs.ass", { size: 50_000, hash: "h-a10s" });
  drive.tree.addFile("/tv/繁花 (2023)/Season 1/繁花 (2023) 1.mkv", { size: 3 * GB });
  const s = await createSubscription({ mediaType: "tv", tmdbId: 117552, season: 1, taskId: "tt" });
  hitsByKeyword.set("繁花", [hit("show10", "繁花 (2023) 4K")]);
  await checkSubscription(s.id);
  const row = getSubscription(s.id)!;
  assert.equal(row.status, "done", row.lastError);
  assert.equal(row.result?.total, 2);
  assert.ok(drive.tree.get("/tv/繁花 (2023)/Season 1/繁花 (2023) 10.mkv"));
  assert.ok(drive.tree.get("/tv/繁花 (2023)/Season 1/繁花 (2023) 10.chs.ass"));
});

test("剧集本地已经有这一季（可能只是一部分）：不自动存、不就此结束，拿去问；点了转存照存（评审）", async () => {
  owned.set("tv:117552", [{ via: "local", taskId: "tt", taskLabel: "acc · tv", path: "繁花 (2023) [tmdbid=117552]", seasons: [1] }]);
  const s = await createSubscription({ mediaType: "tv", tmdbId: 117552, season: 1, taskId: "tt" });
  hitsByKeyword.set("繁花", [hit("show", "繁花 4K")]);
  await checkSubscription(s.id);
  let row = getSubscription(s.id)!;
  assert.equal(row.status, "idle");
  assert.equal(row.pending.length, 1);
  assert.match(row.pending[0].evidence, /本地已经有第 1 季（acc · tv · 繁花 \(2023\) \[tmdbid=117552\]）/);
  assert.equal(drive.share!.calls.receive, 0);
  await resolveCandidate(s.id, "show", "accept");
  row = getSubscription(s.id)!;
  assert.equal(row.status, "done");
  assert.equal(row.result?.followMode, "created");
  assert.ok(drive.tree.get("/tv/繁花 (2023)/Season 1/繁花.S01E01.2160p.mkv"));
});

test("剧集的这些集落点里都已经有了：不再存，但照样转成追更，之后的集由它接着追（评审）", async () => {
  drive.tree.addFile("/tv/繁花 (2023)/Season 1/繁花.S01E01.2160p.mkv", { size: 3 * GB });
  drive.tree.addFile("/tv/繁花 (2023)/Season 1/繁花.S01E02.2160p.mkv", { size: 3 * GB });
  const s = await createSubscription({ mediaType: "tv", tmdbId: 117552, season: 1, taskId: "tt" });
  hitsByKeyword.set("繁花", [hit("show", "繁花 4K")]);
  await checkSubscription(s.id);
  const row = getSubscription(s.id)!;
  assert.equal(row.status, "done");
  assert.equal(row.result?.total, 0);
  assert.equal(row.result?.followMode, "created");
  assert.match(row.result?.note ?? "", /已经有这些集了/);
  assert.equal(drive.share!.calls.receive, 0);
  assert.equal(listShareFollows().length, 1);
});

test("要续的追更被删了：编辑订阅不报 404，当没选（评审）", async () => {
  const f = await createFollow({ shareCode: "joy1", watchCid: "JOY", watchPath: "庆余年 (2019)", scope: [""], taskId: "tt", subPath: "庆余年 (2019)", name: "庆余年" });
  const s = await createSubscription({ mediaType: "tv", tmdbId: 94427, season: 2, taskId: "tt", followId: f.id });
  deleteFollow(f.id);
  const updated = updateSubscriptionSettings(s.id, { followId: f.id, keyword: "庆余年" });
  assert.equal(updated.followId, "");
  assert.equal(updated.keyword, "庆余年");
  await assert.rejects(createSubscription({ mediaType: "tv", tmdbId: 94427, season: 3, taskId: "tt", followId: f.id }), (err: HttpError) => err.status === 404, "建的时候照样说不存在");
});

test("同一部同时订两次：后到的回 409，不是 500（评审）", async () => {
  let release!: () => void;
  tmdbGate = new Promise((r) => (release = r));
  const both = Promise.allSettled([subscribeDune(), subscribeDune()]);
  release();
  const [a, b] = await both;
  const statuses = [a, b].map((r) => (r.status === "fulfilled" ? 201 : (r.reason as HttpError).status)).sort();
  assert.deepEqual(statuses, [201, 409]);
});

test("一轮里意外抛错：记成出错、按退避排下一次，不卡在「在找」（评审）", async () => {
  const s = await subscribeDune();
  hitsByKeyword.set("沙丘2", [hit("dune", "沙丘2 (2024) 4K")]);
  ownedError = new Error("扫本地目录出错了");
  await assert.rejects(checkSubscription(s.id), /扫本地目录出错了/);
  const row = getSubscription(s.id)!;
  assert.equal(row.status, "error");
  assert.equal(row.errorStreak, 1);
  assert.match(row.lastError, /这一轮出错了：扫本地目录出错了/);
  assert.equal(row.nextCheckAt, T0 + HOUR / 2, "没找成先隔半小时再试");
  assert.equal(listSubscriptionSummaries().items[0].status, "error");
});

test("找之前按 TMDB 刷新认片用的年份（12 小时一次）：改档到 2026 的电影，写着 2026 的资源认得出（评审）", async () => {
  drive.share!.define("dune26", { title: "沙丘2", ownerId: "u-26" }).addFile("/沙丘2.2026.2160p.WEB-DL.mkv", { size: 10 * GB, hash: "h-26" });
  const s = await subscribeDune();
  assert.deepEqual(getSubscription(s.id)!.years, ["2024"]);
  AIR.set("movie:693134", { ...AIR.get("movie:693134")!, releaseDate: "2026-08-01" });
  hitsByKeyword.set("沙丘2", [hit("dune26", "沙丘2 (2026) 4K")]);
  now = T0 + 13 * HOUR;
  await checkSubscription(s.id);
  const row = getSubscription(s.id)!;
  assert.deepEqual(row.years, ["2024", "2026"]);
  assert.equal(row.status, "done", row.lastError);
  assert.equal(row.result?.code, "dune26");
});

test("被追更用过的链接不碰（防同一批存两份）", async () => {
  await createFollow({ shareCode: "dune", receiveCode: "8023", taskId: "tm", subPath: "x", name: "别的" });
  const s = await subscribeDune();
  hitsByKeyword.set("沙丘2", [hit("dune", "沙丘2 (2024) 4K")]);
  const r = await checkSubscription(s.id);
  assert.match(r.run?.text ?? "", /1 条看过的/);
  assert.equal(drive.share!.calls.receive, 0);
});

test("转存没成：出错退避、刚建的追更和目录收回去、这条下一轮还能再试；登录失效发账号告警", async () => {
  const s = await createSubscription({ mediaType: "tv", tmdbId: 117552, season: 1, taskId: "tt" });
  hitsByKeyword.set("繁花", [hit("show", "繁花 4K")]);
  const receive = drive.share!.receive.bind(drive.share!);
  drive.share!.receive = async () => {
    throw new Error("转存接口出错了");
  };
  await checkSubscription(s.id);
  let row = getSubscription(s.id)!;
  assert.equal(row.status, "error");
  assert.match(row.lastError, /转存没成/);
  assert.equal(row.errorStreak, 1);
  assert.equal(row.nextCheckAt, T0 + HOUR / 2, "没找成先隔半小时再试");
  assert.equal(listShareFollows().length, 0, "刚建的追更删掉");
  assert.equal(drive.tree.get("/tv/繁花 (2023)"), undefined, "为它建的目录收回去");
  assert.ok(!row.examined.some((x) => x.code === "show"), "没记成看过，下一轮再试");

  drive.share!.receive = receive;
  await checkSubscription(s.id);
  row = getSubscription(s.id)!;
  assert.equal(row.status, "done");
  assert.equal(listShareFollows().length, 1);

  // 登录失效：打开分享就撞上
  const s2 = await subscribeDune();
  hitsByKeyword.set("沙丘2", [hit("dune", "沙丘2 (2024) 4K")]);
  drive.failWith = new Error("登录已失效，请重新登录");
  await checkSubscription(s2.id);
  assert.equal(getSubscription(s2.id)!.status, "error");
  assert.equal(events_("account-alert").length, 1);
});

test("PanSou 断了一会儿：隔半小时自己再试，好了就找到；断着的时候越隔越久，连着 6 次才发通知", async () => {
  const s = await subscribeDune();
  const other = await createSubscription({ mediaType: "tv", tmdbId: 117552, season: 1, taskId: "tt" });
  searchError = new Error("连不上");
  await tickSubscriptions();
  assert.equal(getSubscription(s.id)!.nextCheckAt, T0 + HOUR / 2);
  // 第 2～5 次：一小时、两小时、四小时、六小时（平时就是 6 小时一次，不再往上加）
  for (const wait of [0.5, 1, 2, 4]) {
    assert.equal(events_("subscribe-failed").length, 0);
    now += wait * HOUR;
    await tickSubscriptions();
  }
  assert.equal(getSubscription(s.id)!.errorStreak, 5);
  assert.equal(getSubscription(s.id)!.nextCheckAt, now + 6 * HOUR);
  now += 6 * HOUR;
  await tickSubscriptions();
  const sent = events_("subscribe-failed") as Array<Extract<NotifyEvent, { type: "subscribe-failed" }>>;
  assert.deepEqual(sent.map((e) => [e.id, e.others]), [[s.id, 1], [other.id, 1]], "断了大半天才说；同样情况的还有几部一起报上去，合成一条是通知那头的事");

  searchError = null;
  hitsByKeyword.set("沙丘2", [hit("dune", "沙丘2 (2024) 4K")]);
  now += 6 * HOUR;
  await tickSubscriptions();
  assert.equal(getSubscription(s.id)!.status, "done", getSubscription(s.id)!.lastError);
});

test("人等不及、自己点了几次「再找一次」都没找成：不算进次数，自动重试还是半小时以后；也不为它发通知", async () => {
  const s = await subscribeDune();
  searchError = new Error("连不上");
  await tickSubscriptions();
  for (let i = 0; i < 8; i++) {
    now += 60_000;
    const r = await checkSubscription(s.id);
    assert.equal(r.run?.error, true, "点的人照样看得到没找成");
  }
  const row = getSubscription(s.id)!;
  assert.deepEqual([row.errorStreak, row.nextCheckAt], [1, now + HOUR / 2]);
  assert.equal(events_("subscribe-failed").length, 0);

  // 一上来就是人点的：算一次，照样在「没找成」里
  const t = await createSubscription({ mediaType: "tv", tmdbId: 117552, season: 1, taskId: "tt" });
  await checkSubscription(t.id);
  assert.deepEqual([getSubscription(t.id)!.status, getSubscription(t.id)!.errorStreak], ["error", 1]);
});

test("资源搜索出错、没配资源搜索、任务删了：各自说清楚", async () => {
  const s = await subscribeDune();
  searchError = new Error("连不上");
  await checkSubscription(s.id);
  assert.match(getSubscription(s.id)!.lastError, /资源搜索出错：连不上/);

  searchError = null;
  writeAppSetting("pansou", {});
  await checkSubscription(s.id);
  const row = getSubscription(s.id)!;
  assert.equal(row.status, "idle");
  assert.match(row.lastError, /还没配资源搜索/);

  writeAppSetting("pansou", { baseUrl: "http://pansou.test" });
  replaceTasks([shows]);
  await checkSubscription(s.id);
  assert.match(getSubscription(s.id)!.lastError, /任务不存在/);
});

test("过了上线日 14 天还没找到提醒一次，60 天停下；继续以后从那一刻重新算", async () => {
  const s = await subscribeDune({ airFrom: "2026-12-20" });
  now = at(2026, 12, 20) + 15 * DAY;
  await checkSubscription(s.id);
  await checkSubscription(s.id);
  assert.equal(events_("subscribe-missing").length, 1);
  now = at(2026, 12, 20) + 61 * DAY;
  await checkSubscription(s.id);
  let row = getSubscription(s.id)!;
  assert.equal(row.enabled, false);
  assert.equal(events_("subscribe-timeout").length, 1);
  assert.equal(listSubscriptionSummaries().items[0].phase, "timeout");

  const resumed = updateSubscriptionSettings(s.id, { enabled: true });
  assert.equal(resumed.enabled, true);
  assert.equal(resumed.phase, "warm", "每小时一次只在真正的上线日前后，继续以后 6 小时一次");
  assert.equal(resumed.nextCheckAt, now);
  row = getSubscription(s.id)!;
  assert.equal(row.resumedAt, now);
  assert.equal(row.missingNotified, false);
});

test("订了两个多月才改日期：改成「已经上线」、过去的某天，都从改的这一刻重新算多久没找到，不会找一次就停", async () => {
  for (const airFrom of ["", "2027-01-20"]) {
    notified = [];
    replaceSubscriptions([]);
    now = T0;
    const s = await subscribeDune({ airFrom: "2027-06-01" });
    now = T0 + 70 * DAY;
    assert.equal(updateSubscriptionSettings(s.id, { airFrom }).phase, "warm", airFrom);
    await checkSubscription(s.id);
    assert.equal(getSubscription(s.id)!.enabled, true, airFrom);
    assert.deepEqual(notified.map((e) => e.type), [], "刚说了已经上线，还谈不上「很久没找到」");
    now += 61 * DAY;
    await checkSubscription(s.id);
    assert.equal(getSubscription(s.id)!.enabled, false, "再过 60 天照样停");
  }
});

test("有候选等着人点头的：过了 60 天也不停，不发「没找到、停了」；都拒掉以后才停（评审）", async () => {
  // 第 60 天那一轮刚好找到：找到了就不是「没找到」
  const s = await subscribeDune({ airFrom: "2026-12-20", mode: "ask" });
  now = at(2026, 12, 20) + 61 * DAY;
  hitsByKeyword.set("沙丘2", [hit("dune", "沙丘2 (2024) 4K")]);
  await checkSubscription(s.id);
  let row = getSubscription(s.id)!;
  assert.equal(row.pending.length, 1);
  assert.equal(row.enabled, true, "候选还等着人点头，不能停：停了的不进「等你处理」，Telegram 上还会说「还没找到」");
  assert.deepEqual(notified.map((e) => e.type), ["subscribe-candidate"]);

  // 一直没理它：照旧一天找一次，不停
  now += 10 * DAY;
  await checkSubscription(s.id);
  row = getSubscription(s.id)!;
  assert.equal(row.enabled, true);
  assert.equal(row.nextCheckAt, now + DAY);

  // 拒掉以后再找一次还是没有：这时候才停
  await resolveCandidate(s.id, "dune", "reject");
  await checkSubscription(s.id);
  assert.equal(getSubscription(s.id)!.enabled, false);
  assert.equal(events_("subscribe-timeout").length, 1);
});

test("没找成的改了上线时间：上回的错不算了，等到新的日子再找（评审）", async () => {
  const s = await subscribeDune();
  searchError = new Error("连不上");
  await tickSubscriptions();
  now += HOUR;
  await tickSubscriptions();
  assert.equal(getSubscription(s.id)!.errorStreak, 2);
  const moved = updateSubscriptionSettings(s.id, { airFrom: "2027-06-01" });
  assert.equal(moved.phase, "waiting");
  assert.deepEqual([moved.status, moved.lastError, moved.errorStreak], ["idle", "", 0], "不然两个月后才上线的一直挂在出错的里面，Telegram 上写着「隔一阵会再试」");

  // 只改别的、日期没动：错还在
  const t = await createSubscription({ mediaType: "tv", tmdbId: 117552, season: 1, taskId: "tt" });
  await checkSubscription(t.id);
  assert.equal(updateSubscriptionSettings(t.id, { keyword: "繁花 4K" }).status, "error");
});

test("还没到上线时间，人点了「立即找一次」没找成：不算出错，照旧等到上线那天（评审）", async () => {
  const s = await subscribeDune({ airFrom: "2027-06-01" });
  searchError = new Error("连不上");
  const r = await checkSubscription(s.id);
  assert.equal(r.run?.error, true, "点的人照样看得到没找成");
  assert.match(r.run?.text ?? "", /资源搜索出错：连不上/);
  assert.deepEqual([r.subscription.status, r.subscription.lastError, r.subscription.errorStreak], ["idle", "", 0]);
  assert.equal(r.subscription.nextCheckAt, at(2027, 6, 1) - 6 * HOUR);
  assert.match(getSubscription(s.id)!.recent[0].text, /资源搜索出错/, "最近几次里有");
});

test("按片名找是哪一部：只要电影和剧集；带年份的两类各找一遍，热门的在前，哪一类都不会被挤掉", async () => {
  const work = (id: number, mediaType: "movie" | "tv" | "person", title: string, popularity: number): TmdbSearchResult => ({ id, mediaType, title, originalTitle: title, year: "2022", posterUrl: "", overview: "", popularity });
  TMDB_FOUND = {
    "multi:怪物": [work(1, "tv", "怪物", 5), work(2, "person", "某人", 9), work(3, "movie", "怪物", 1)],
    "movie:怪物:2022": Array.from({ length: 10 }, (_, i) => work(10 + i, "movie", `怪物 ${i}`, 3)),
    "tv:怪物:2022": [work(30, "tv", "怪物", 80)],
  };
  assert.deepEqual((await searchWorks("怪物")).map((w) => `${w.mediaType}:${w.tmdbId}`), ["tv:1", "movie:3"]);
  const dated = await searchWorks("怪物", "2022");
  assert.equal(dated.length, 11);
  assert.equal(dated[0].tmdbId, 30);
  tmdbOn = false;
  await assert.rejects(searchWorks("怪物"), /订阅要先配 TMDB/);
});

test("订一部早就上线了的（日期是两年前）：马上开始找，不会一订上就停", async () => {
  const s = await subscribeDune({ airFrom: "2024-04-16" });
  assert.equal(s.phase, "warm");
  assert.equal(s.nextCheckAt, T0);
  hitsByKeyword.set("沙丘2", [hit("duneweak", "沙丘2", { publishedAt: iso(at(2026, 12, 1)) })]);
  await checkSubscription(s.id);
  const row = getSubscription(s.id)!;
  assert.equal(row.enabled, true);
  assert.equal(row.pending.length, 1, "上线日之后发的帖子照常看");
  assert.equal(events_("subscribe-timeout").length, 0);
});

test("改日期：重新排下一次；入库了的不能改", async () => {
  const s = await subscribeDune();
  assert.equal(s.nextCheckAt, T0, "没填日期的马上找");
  const later = updateSubscriptionSettings(s.id, { airFrom: "2027-01-10", airTo: "2027-01-31" });
  assert.equal(later.phase, "waiting");
  assert.equal(later.nextCheckAt, at(2027, 1, 10) - 6 * HOUR);
  updateSubscription(s.id, { status: "done" });
  assert.throws(() => updateSubscriptionSettings(s.id, { keyword: "x" }), (err: HttpError) => err.status === 400);
});

test("夸克：会长的分享上「只有预告」这类结论 24 小时后再看；转存带上所在目录（换 token 用）", async () => {
  const s = await createSubscription({ mediaType: "movie", tmdbId: 693134, taskId: "tq" });
  const qhit = (code: string, title: string): ResourceHit => ({ ...hit(code, title), key: `quark:${code}`, kind: "quark", panType: "quark", url: qdrive.share!.linkFor(code) });
  qdrive.share!.define("qsoon", { title: "沙丘2" }).addFile("/沙丘2 预告.mp4", { size: 200 * MB });
  hitsByKeyword.set("沙丘2", [qhit("qsoon", "沙丘2 即将上线")]);
  await checkSubscription(s.id);
  assert.equal(getSubscription(s.id)!.examined[0]?.verdict, "extras");
  const lists = qdrive.share!.calls.list;
  await checkSubscription(s.id);
  assert.equal(qdrive.share!.calls.list, lists, "24 小时内不再打开");
  now += 25 * HOUR;
  await checkSubscription(s.id);
  assert.ok(qdrive.share!.calls.list > lists, "过了 24 小时再看一次");

  hitsByKeyword.set("沙丘2", [qhit("qdune", "沙丘2 (2024) 1080p")]);
  await checkSubscription(s.id);
  const row = getSubscription(s.id)!;
  assert.equal(row.status, "done", row.lastError);
  assert.ok(qdrive.tree.get("/qm/沙丘2 (2024)/沙丘2.2024.1080p.WEB-DL.mkv"));
});

/* ------------------------------- 第二次评审（2026-12-15）的回归 ------------------------------- */

test("待确认快满了：新找到的只填空位，先来的一条都不挤掉；放不下的不算看过、不通知，腾出地方还会再找到", async () => {
  const s = await subscribeDune({ mode: "ask" });
  const waiting = Array.from({ length: 8 }, (_, i) => ({ code: `old${i}`, password: "", url: "", title: `旧 ${i}`, shareTitle: "", files: [], total: 1, bytes: 1, evidence: "", strong: true, at: T0 }));
  updateSubscription(s.id, { pending: waiting });
  const fresh = [1, 2, 3, 4].map((n) => `more${n}`);
  for (const code of fresh) drive.share!.define(code, { title: "沙丘2 (2024)", ownerId: "u" }).addFile("/沙丘2.2024.2160p.mkv", { size: 18 * GB, hash: code });
  hitsByKeyword.set("沙丘2", fresh.map((code) => hit(code, "沙丘2 (2024) 4K")));
  const pendingCodes = () => getSubscription(s.id)!.pending.map((p) => p.code);

  const { run } = await checkSubscription(s.id);
  assert.equal(pendingCodes().length, 10);
  assert.deepEqual(waiting.filter((w) => !pendingCodes().includes(w.code)), [], "先来的一条都没挤掉");
  assert.equal(events_("subscribe-candidate").length, 2, "只通知放得下的");
  assert.match(run!.text, /，2 条等你确认/);

  await resolveCandidate(s.id, "old0", "reject");
  await resolveCandidate(s.id, "old1", "reject");
  await checkSubscription(s.id);
  assert.deepEqual(fresh.filter((code) => !pendingCodes().includes(code)), [], "没放下的又找到了");
});

test("几条一起到期：轮到之前被暂停、删掉、改了日子的不再找", async () => {
  await subscribeDune();
  const paused = await createSubscription({ mediaType: "tv", tmdbId: 117552, season: 1, taskId: "tt" });
  const gone = await createSubscription({ mediaType: "tv", tmdbId: 94427, season: 1, taskId: "tt" });
  const later = await createSubscription({ mediaType: "tv", tmdbId: 94427, season: 2, taskId: "tt" });
  onSearch = (keyword) => {
    if (keyword !== "沙丘2") return;
    updateSubscriptionSettings(paused.id, { enabled: false });
    removeSubscription(gone.id);
    updateSubscriptionSettings(later.id, { airFrom: "2027-03-01" });
  };
  await tickSubscriptions();
  assert.deepEqual([...new Set(searched)].filter((k) => !/[a-z]/i.test(k)), ["沙丘2"], "后面三条都没去搜");
  assert.equal(getSubscription(later.id)!.lastCheckedAt, null);
});

test("找的这一两分钟里人改了主意：暂停、删掉的不往网盘里存；改成先问的进待确认；换了任务的马上按新的再来", async () => {
  hitsByKeyword.set("沙丘2", [hit("dune", "沙丘2 (2024) 4K")]);
  const received = () => drive.share!.calls.receive;

  const s = await subscribeDune();
  onSearch = () => void updateSubscriptionSettings(s.id, { enabled: false });
  await checkSubscription(s.id);
  assert.equal(received(), 0, "暂停了");
  assert.equal(getSubscription(s.id)!.status, "idle");
  assert.deepEqual(getSubscription(s.id)!.examined, [], "不算看过：继续以后还会再找到");

  onSearch = () => void updateSubscriptionSettings(s.id, { mode: "ask" });
  updateSubscriptionSettings(s.id, { enabled: true });
  await checkSubscription(s.id);
  assert.equal(received(), 0, "改成先问了");
  assert.deepEqual(getSubscription(s.id)!.pending.map((p) => p.code), ["dune"]);

  removeSubscription(s.id);
  const moved = await subscribeDune();
  onSearch = () => void updateSubscriptionSettings(moved.id, { taskId: "tt" });
  await checkSubscription(moved.id);
  assert.equal(received(), 0, "存到哪改了：别存进老地方");
  assert.ok(getSubscription(moved.id)!.nextCheckAt <= now, "马上再来一轮");
  onSearch = null;
  await tickSubscriptions();
  assert.equal(getSubscription(moved.id)!.result?.target, "tv/沙丘2 (2024)");

  const deleted = await createSubscription({ mediaType: "tv", tmdbId: 117552, season: 1, taskId: "tt" });
  hitsByKeyword.set("繁花", [hit("show", "繁花 (2023) 4K")]);
  const before = received();
  onSearch = () => removeSubscription(deleted.id);
  await assert.rejects(checkSubscription(deleted.id), (err: HttpError) => err.status === 404);
  assert.equal(received(), before, "删掉了");
  assert.equal(listShareFollows().length, 0);
});

test("停服务：正等着搜索结果的马上放手，排在后面的不再找；不算出错，重启后照样到期", async () => {
  const a = await subscribeDune();
  await createSubscription({ mediaType: "tv", tmdbId: 117552, season: 1, taskId: "tt" });
  const due = getSubscription(a.id)!.nextCheckAt;
  const ac = new AbortController();
  onSearch = (_keyword, signal) => new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
  const tick = tickSubscriptions(ac.signal).then(() => "停了");
  while (searched.length === 0) await new Promise((r) => setTimeout(r, 5));
  ac.abort();
  assert.equal(await Promise.race([tick, new Promise((r) => setTimeout(() => r("还挂着"), 1000))]), "停了");
  assert.deepEqual(searched, ["沙丘2"]);
  const row = getSubscription(a.id)!;
  assert.deepEqual([row.status, row.errorStreak, row.lastError, row.nextCheckAt], ["idle", 0, "", due]);
  assert.deepEqual(notified, []);
});

test("剧集转存到一半进程没了：重启后收回先建好的追更、马上重新找，这些集不会漏", async () => {
  hitsByKeyword.set("繁花", [hit("show", "繁花 (2023) 4K")]);
  const s = await createSubscription({ mediaType: "tv", tmdbId: 117552, season: 1, taskId: "tt" });
  const share = drive.share!;
  const receive = share.receive.bind(share);
  const reached = new Promise<void>((resolve) => {
    share.receive = () => {
      resolve();
      return new Promise(() => {});
    };
  });
  void checkSubscription(s.id).catch(() => {});
  await reached;
  assert.equal(listShareFollows().length, 1, "前提：追更是先建好的，里面的文件全算见过");

  // 进程没了：内存里的在找名单清空，转存那一步再也不会回来
  __test_resetSubscribe();
  share.receive = receive;
  assert.deepEqual(recoverInterruptedSubscriptions(), [s.id]);
  assert.equal(listShareFollows().length, 0);
  await tickSubscriptions();
  const done = getSubscription(s.id)!;
  assert.equal(done.status, "done", done.lastError || done.recent[0]?.text);
  assert.equal(listShareFollows().length, 1);
  assert.ok(strmExists("tv/繁花 (2023)/Season 1/繁花.S01E01.2160p.strm"));
  assert.deepEqual(recoverInterruptedSubscriptions(), [], "办完的不再收回");

  // 刚好停在「记成入库了」和「划掉那一笔」之间：追更是好的，不能收
  writeKv(KEY.subscribeInflight, { [s.id]: done.followId });
  assert.deepEqual(recoverInterruptedSubscriptions(), []);
  assert.equal(listShareFollows().length, 1);
  assert.deepEqual(readKv(KEY.subscribeInflight), {}, "那一笔划掉了");
});

test("转存成了、还没来得及记下来进程就没了：重新找时看得到落点里已经有，不会再存一份", async () => {
  hitsByKeyword.set("繁花", [hit("show", "繁花 (2023) 4K")]);
  const s = await createSubscription({ mediaType: "tv", tmdbId: 117552, season: 1, taskId: "tt" });
  const share = drive.share!;
  const receive = share.receive.bind(share);
  const reached = new Promise<void>((resolve) => {
    share.receive = async (...args) => {
      await receive(...args);
      resolve();
      return new Promise(() => {});
    };
  });
  void checkSubscription(s.id).catch(() => {});
  await reached;
  __test_resetSubscribe();
  share.receive = receive;
  const before = share.calls.receive;
  recoverInterruptedSubscriptions();
  await tickSubscriptions();
  assert.equal(getSubscription(s.id)!.status, "done");
  assert.equal(share.calls.receive, before, "没有再存一份");
  assert.equal(listShareFollows().length, 1, "追更补上了，之后的集照样追");
});


test("剧集订阅选了「整理」：转成的追更新集也整理；选了「不整理」的也带过去", async () => {
  for (const organize of [true, false]) {
    await __test_resetFollows();
    __test_resetSubscribe();
    replaceSubscriptions([]);
    seed();
    const s = await createSubscription({ mediaType: "tv", tmdbId: 117552, season: 1, taskId: "tt", organize });
    hitsByKeyword.set("繁花", [hit("show", "繁花 4K 更新至02集")]);
    await checkSubscription(s.id);
    const done = getSubscription(s.id)!;
    assert.equal(done.result?.followMode, "created");
    assert.equal(getShareFollow(done.result!.followId!)!.organize, organize);
  }
});

test("续到已有的追更、订阅上选了「整理」：续之前把这条追更也改成整理，以后的新集照这个来", async () => {
  const f = await createFollow({ shareCode: "joy1", watchCid: "JOY", watchPath: "庆余年 (2019)", scope: [""], taskId: "tt", subPath: "庆余年 (2019)", name: "庆余年" });
  updateShareFollow(f.id, {
    organized: [
      {
        dir: "Season 1",
        mediaType: "tv",
        tmdbId: 94427,
        title: "庆余年",
        year: "2019",
        season: null,
        seasonFallback: 1,
        episodeOffset: 0,
        workDir: "庆余年 (2019)",
        filesDir: "庆余年 (2019)/Season 1",
        titles: ["庆余年"],
        runId: "r1",
        prev: null,
        at: 0,
      },
    ],
  });
  assert.equal(getShareFollow(f.id)!.organize, null);
  const s = await createSubscription({ mediaType: "tv", tmdbId: 94427, season: 2, taskId: "tt", followId: f.id, organize: true });
  hitsByKeyword.set("庆余年", [hit("joy1", "庆余年 第一季"), hit("joy2", "庆余年 第二季 (2024) 4K")]);
  await checkSubscription(s.id);
  const done = getSubscription(s.id)!;
  assert.equal(done.result?.followMode, "continued", done.lastError);
  assert.equal(getShareFollow(f.id)!.organize, true);
});

/* ------------------------------- 首选网盘找不到时换一家（2026-12-21） ------------------------------- */

const qhit = (code: string, title: string, over: Partial<ResourceHit> = {}): ResourceHit => ({
  ...hit(code, title, over),
  key: `quark:${code}`,
  kind: "quark",
  panType: "quark",
  panLabel: "夸克",
  url: qdrive.share!.linkFor(code),
});
const useFallback = (fallback: Record<string, unknown>) => writeAppSetting("subscribe", { fallback });
type Ev<T extends NotifyEvent["type"]> = Extract<NotifyEvent, { type: T }>;

test("备用网盘：没配的和原来一样，只看任务那家，夸克的结果不打开；配上以后已有的订阅马上跟着换", async () => {
  const s = await subscribeDune();
  hitsByKeyword.set("沙丘2", [hit("dunecam", "沙丘2 HDCAM"), qhit("qdune", "沙丘2 (2024) 1080p")]);
  const r = await checkSubscription(s.id);
  assert.equal(r.subscription.status, "idle");
  assert.equal(qdrive.share!.calls.list, 0);
  assert.equal(r.subscription.fallbackPlan, null);
  assert.equal(r.subscription.fallbackOff, "unset");
  assert.equal(r.run?.text, "搜到 1 条 115 网盘的分享，打开看了 1 条：1 条枪版");

  useFallback({ movie: { taskId: "tq" } });
  const [listed] = listSubscriptionSummaries().items;
  assert.deepEqual(listed.fallbackPlan, { kind: "quark", taskId: "tq", path: "qm/沙丘2 (2024)", opensAt: T0 + DAY }, "不填等多久是 1 天，没填日期的从订阅时算");
  assert.equal(listed.fallbackOff, null);
});

test("备用网盘：还没轮到只看首选、说几时起也找，下一次提前到轮到那一刻；轮到了存进备用任务，结果和通知都标出来", async () => {
  useFallback({ movie: { taskId: "tq" }, afterHours: 2 });
  const s = await subscribeDune();
  hitsByKeyword.set("沙丘2", [qhit("qdune", "沙丘2 (2024) 1080p")]);
  const r = await checkSubscription(s.id);
  assert.equal(qdrive.share!.calls.list, 0, "还没轮到：夸克的不打开");
  assert.equal(r.run?.text, "没搜到 115 网盘的分享；12 月 14 日 12:00 起也找夸克网盘");
  assert.equal(getSubscription(s.id)!.nextCheckAt, T0 + 2 * HOUR, "平时 6 小时一次：提前到轮到的那一刻");
  assert.deepEqual(r.subscription.fallbackPlan, { kind: "quark", taskId: "tq", path: "qm/沙丘2 (2024)", opensAt: T0 + 2 * HOUR });

  now = T0 + 2 * HOUR;
  await tickSubscriptions();
  const row = getSubscription(s.id)!;
  assert.equal(row.status, "done", row.lastError);
  assert.equal(row.result?.code, "qdune");
  assert.deepEqual(row.result?.fallback, { taskId: "tq", kind: "quark" });
  assert.equal(row.result?.target, "qm/沙丘2 (2024)");
  assert.ok(qdrive.tree.get("/qm/沙丘2 (2024)/沙丘2.2024.1080p.WEB-DL.mkv"));
  assert.equal(drive.share!.calls.receive, 0);
  assert.match(row.recent[0].text, /^入库了（备用的夸克网盘）：1 个文件 → qm\/沙丘2 \(2024\)/);
  assert.equal((events_("subscribe-done")[0] as Ev<"subscribe-done">).fallback, "夸克网盘");
});

test("备用网盘：首选那家有能存的就存首选的，备用那家的不打开", async () => {
  useFallback({ movie: { taskId: "tq" }, afterHours: 0 });
  const s = await subscribeDune();
  hitsByKeyword.set("沙丘2", [qhit("qdune", "沙丘2 (2024) 1080p"), hit("dune", "沙丘2 (2024) 4K WEB-DL")]);
  await checkSubscription(s.id);
  const row = getSubscription(s.id)!;
  assert.equal(row.status, "done");
  assert.equal(row.result?.code, "dune");
  assert.equal(row.result?.fallback, undefined);
  assert.equal(qdrive.share!.calls.list, 0);
});

test("备用网盘：首选那家这一轮有拿不准的，备用强证据的也先问、摆在一起，首选的在前", async () => {
  useFallback({ movie: { taskId: "tq" }, afterHours: 0 });
  const s = await subscribeDune();
  hitsByKeyword.set("沙丘2", [qhit("qdune", "沙丘2 (2024) 1080p"), hit("duneweak", "沙丘2")]);
  const r = await checkSubscription(s.id);
  const row = getSubscription(s.id)!;
  assert.equal(row.status, "idle");
  assert.deepEqual(
    row.pending.map((p) => [p.code, p.strong, p.fallback?.kind ?? ""]),
    [
      ["duneweak", false, ""],
      ["qdune", true, "quark"],
    ],
  );
  assert.equal(qdrive.share!.calls.receive, 0, "没替人定成换网盘");
  assert.equal(r.run?.text, "搜到 1 条 115 网盘的分享，打开看了 1 条，1 条等你确认；备用：搜到 1 条夸克网盘的分享，打开看了 1 条，1 条等你确认");
  const ev = events_("subscribe-candidate") as Array<Ev<"subscribe-candidate">>;
  assert.deepEqual(
    ev.map((e) => [e.code, e.fallback?.drive ?? "", e.fallback?.path ?? ""]),
    [
      ["duneweak", "", ""],
      ["qdune", "夸克网盘", "qm/沙丘2 (2024)"],
    ],
  );
});

test("备用网盘：首选那家以前留下的候选还在等人，轮到备用时强证据的也只进待确认", async () => {
  useFallback({ movie: { taskId: "tq" }, afterHours: 24 });
  const s = await subscribeDune();
  hitsByKeyword.set("沙丘2", [hit("duneweak", "沙丘2"), qhit("qdune", "沙丘2 (2024) 1080p")]);
  await checkSubscription(s.id);
  assert.deepEqual(
    getSubscription(s.id)!.pending.map((p) => p.code),
    ["duneweak"],
  );
  assert.equal(qdrive.share!.calls.list, 0);

  now = T0 + 25 * HOUR;
  await checkSubscription(s.id);
  const row = getSubscription(s.id)!;
  assert.equal(row.status, "idle");
  assert.deepEqual(
    row.pending.map((p) => p.code),
    ["duneweak", "qdune"],
    "首选的在前",
  );
  assert.equal(qdrive.share!.calls.receive, 0);
});

test("备用网盘：一律先问、首选只有拿不准的：两家都进待确认；接受夸克那条存进备用任务的子目录，strm 在备用任务的本地目录", async () => {
  useFallback({ movie: { taskId: "tq", subPath: "电影/" }, afterHours: 0 });
  const s = await subscribeDune({ mode: "ask" });
  hitsByKeyword.set("沙丘2", [hit("duneweak", "沙丘2"), qhit("qdune", "沙丘2 (2024) 1080p")]);
  await checkSubscription(s.id);
  const row = getSubscription(s.id)!;
  assert.deepEqual(
    row.pending.map((p) => p.code),
    ["duneweak", "qdune"],
  );
  assert.deepEqual(row.pending[1].fallback, { taskId: "tq", subPath: "电影", kind: "quark" });

  const r = await resolveCandidate(s.id, "qdune", "accept");
  assert.equal(r.subscription.status, "done");
  assert.match(r.run?.text ?? "", /^入库了（备用的夸克网盘）：1 个文件 → qm\/电影\/沙丘2 \(2024\)/);
  assert.ok(qdrive.tree.get("/qm/电影/沙丘2 (2024)/沙丘2.2024.1080p.WEB-DL.mkv"));
  assert.equal(drive.share!.calls.receive, 0);
  assert.equal(getSubscription(s.id)!.result?.generated, 1);
  assert.ok(strmExists("qm/电影/沙丘2 (2024)/沙丘2.2024.1080p.WEB-DL.strm"));
});

test("备用网盘：这一条关掉、备用和首选同一家、续 115 追更的、配的任务不在了，都不换，各有原因", async () => {
  useFallback({ movie: { taskId: "tq" }, tv: { taskId: "tq" }, afterHours: 0 });
  const off = await subscribeDune({ fallback: false });
  assert.equal(off.fallbackOff, "off");
  assert.equal(off.fallbackPlan, null);
  hitsByKeyword.set("沙丘2", [qhit("qdune", "沙丘2 (2024) 1080p")]);
  await checkSubscription(off.id);
  assert.equal(qdrive.share!.calls.list, 0, "关掉的不看备用那家");
  const on = updateSubscriptionSettings(off.id, { fallback: true });
  assert.equal(on.fallbackOff, null);
  assert.equal(on.fallbackPlan?.kind, "quark");
  removeSubscription(off.id);

  const same = await subscribeDune({ taskId: "tq" });
  assert.equal(same.fallbackOff, "same", "首选就是夸克的任务");
  removeSubscription(same.id);

  const f = await createFollow({ shareCode: "joy1", watchCid: "JOY", watchPath: "庆余年 (2019)", scope: [""], taskId: "tt", subPath: "庆余年 (2019)", name: "庆余年" });
  const tv = await createSubscription({ mediaType: "tv", tmdbId: 94427, season: 2, taskId: "tt", followId: f.id });
  assert.equal(tv.fallbackOff, "follow");
  deleteFollow(f.id);
  assert.equal(listSubscriptionSummaries().items.find((x) => x.id === tv.id)?.fallbackOff, null, "要续的追更删了：照新订阅来，能换");

  useFallback({ movie: { taskId: "nope" } });
  const gone = await subscribeDune();
  assert.equal(gone.fallbackOff, "gone");
  const prep = await prepareSubscribe("movie", 693134);
  assert.equal(prep.fallback?.taskId, "nope");
  assert.equal(prep.fallback?.kind, null);
  assert.match(prep.fallback?.problem ?? "", /任务不存在/);
});

test("备用网盘：剧集换到夸克，追更建在夸克的任务上，不开「找新链接」", async () => {
  const qshows: TaskDefinition = { id: "tqt", account: "q", accountType: "quark", originPath: "qtv", targetPath: "qtv", strmPrefix: "/mnt" };
  replaceTasks([movies, shows, qmovies, qshows]);
  qdrive.tree.addDir("/qtv");
  const qshow = qdrive.share!.define("qshow", { title: "繁花 1080P" });
  qshow.addDir("/繁花 (2023)", { id: "QSHOWDIR" });
  qshow.addFile("/繁花 (2023)/繁花.S01E01.1080p.mkv", { size: 2 * GB });
  qshow.addFile("/繁花 (2023)/繁花.S01E02.1080p.mkv", { size: 2 * GB });
  useFallback({ tv: { taskId: "tqt" }, afterHours: 0 });
  const s = await createSubscription({ mediaType: "tv", tmdbId: 117552, season: 1, taskId: "tt" });
  hitsByKeyword.set("繁花", [qhit("qshow", "繁花 1080P 全30集")]);
  await checkSubscription(s.id);
  try {
    const done = getSubscription(s.id)!;
    assert.equal(done.status, "done", done.lastError);
    assert.equal(done.result?.followMode, "created");
    assert.deepEqual(done.result?.fallback, { taskId: "tqt", kind: "quark" });
    assert.ok(qdrive.tree.get("/qtv/繁花 (2023)/Season 1/繁花.S01E01.1080p.mkv"));
    const f = getShareFollow(done.result!.followId!)!;
    assert.equal(f.taskId, "tqt");
    assert.equal(f.subPath, "繁花 (2023)/Season 1");
    assert.equal(f.find, "off", "夸克的分享会自己长，不用找新链接");
  } finally {
    fs.rmSync(LOCAL("qtv"), { recursive: true, force: true });
  }
});

test("备用网盘：首选那家被风控（分享都打不开）：是看不了、不是没有，备用找到的只问不存，告警照发；备用还没轮到的照原来的出错收尾", async () => {
  useFallback({ movie: { taskId: "tq" }, afterHours: 0 });
  const s = await subscribeDune();
  hitsByKeyword.set("沙丘2", [hit("dune", "沙丘2 (2024) 4K"), qhit("qdune", "沙丘2 (2024) 1080p")]);
  drive.failWith = new Error("115：请求被阻断（405）");
  await checkSubscription(s.id);
  const row = getSubscription(s.id)!;
  assert.equal(row.status, "error");
  assert.match(row.lastError, /^115：请求被阻断/);
  assert.deepEqual(
    row.pending.map((p) => p.code),
    ["qdune"],
  );
  assert.equal(qdrive.share!.calls.receive, 0);
  assert.equal(events_("account-alert").length, 1);

  useFallback({ movie: { taskId: "tq" }, afterHours: 24 });
  const s2 = await createSubscription({ mediaType: "tv", tmdbId: 117552, season: 1, taskId: "tt" });
  hitsByKeyword.set("繁花", [hit("show", "繁花 4K")]);
  await checkSubscription(s2.id);
  assert.equal(getSubscription(s2.id)!.status, "error");
});

test("备用网盘：首选那家看到一半被风控、前面已经认出把握大的：备用只问不存（评审）", async () => {
  useFallback({ movie: { taskId: "tq" }, afterHours: 0 });
  const s = await subscribeDune();
  hitsByKeyword.set("沙丘2", [hit("dune", "沙丘2 (2024) 4K", { publishedAt: iso(at(2026, 12, 21)) }), hit("duneweak", "沙丘2"), qhit("qdune", "沙丘2 (2024) 1080p")]);
  const open = drive.share!.open.bind(drive.share!);
  let n = 0;
  drive.share!.open = async (ref) => {
    n += 1;
    if (n > 1) throw new Error("115：请求被阻断（405）");
    return open(ref);
  };
  await checkSubscription(s.id);
  const row = getSubscription(s.id)!;
  assert.equal(row.status, "error");
  assert.equal(qdrive.share!.calls.receive, 0, "首选有，只是这会儿看不下去");
  assert.deepEqual(
    row.pending.map((p) => p.code),
    ["qdune"],
  );
});

test("备用网盘：首选那家的分享这一轮没连上：不知道有没有，备用只问不存；动态里说几条没连上（评审）", async () => {
  useFallback({ movie: { taskId: "tq" }, afterHours: 0 });
  const s = await subscribeDune();
  hitsByKeyword.set("沙丘2", [hit("dune", "沙丘2 (2024) 4K"), qhit("qdune", "沙丘2 (2024) 1080p")]);
  drive.share!.open = async () => {
    throw new Error("connect ETIMEDOUT");
  };
  const r = await checkSubscription(s.id);
  const row = getSubscription(s.id)!;
  assert.equal(row.status, "idle");
  assert.equal(qdrive.share!.calls.receive, 0);
  assert.deepEqual(
    row.pending.map((p) => p.code),
    ["qdune"],
  );
  assert.match(r.run?.text ?? "", /^搜到 1 条 115 网盘的分享，1 条没连上；备用：/);
});

test("备用网盘：首选那家还有没打开的（一轮最多打开 5 条）：先不看备用，过半小时接着看首选；第 6 条才对的，存的是首选（评审）", async () => {
  useFallback({ movie: { taskId: "tq" }, afterHours: 0 });
  const newer = { publishedAt: iso(at(2026, 12, 21)) };
  const others = Array.from({ length: 7 }, (_, i) => `other${i}`);
  for (const code of others) drive.share!.define(code, { title: "沙丘2" }).addFile("/降临.2016.2160p.mkv", { size: 9 * GB });
  const s = await subscribeDune();
  hitsByKeyword.set("沙丘2", [...others.slice(0, 5).map((c) => hit(c, "沙丘2 4K", newer)), hit("dune", "沙丘2 (2024) 4K"), qhit("qdune", "沙丘2 (2024) 1080p")]);
  const r = await checkSubscription(s.id);
  assert.equal(qdrive.share!.calls.list, 0);
  assert.equal(r.run?.text, "搜到 6 条 115 网盘的分享，打开看了 5 条：5 条写的是别的片；首选还有 1 条没打开，看完再找夸克网盘");
  assert.equal(getSubscription(s.id)!.nextCheckAt, T0 + HOUR / 2, "平时 6 小时一次：早点接着看");
  now = T0 + HOUR / 2;
  await tickSubscriptions();
  assert.equal(getSubscription(s.id)!.result?.code, "dune");
  removeSubscription(s.id);

  // 都看完了、确实没有：备用照自动存
  const t = await subscribeDune({ subPath: "再来" });
  hitsByKeyword.set("沙丘2", [...others.map((c) => hit(c, "沙丘2 4K", newer)), qhit("qdune", "沙丘2 (2024) 1080p")]);
  await checkSubscription(t.id);
  assert.equal(qdrive.share!.calls.list, 0);
  now = getSubscription(t.id)!.nextCheckAt;
  await tickSubscriptions();
  assert.equal(getSubscription(t.id)!.result?.code, "qdune");
});

test("备用网盘：首选那家开头几条一直连不上、后面的轮不到：不干等，备用照看，只问不存（评审）", async () => {
  useFallback({ movie: { taskId: "tq" }, afterHours: 0 });
  const newer = { publishedAt: iso(at(2026, 12, 21)) };
  const s = await subscribeDune();
  hitsByKeyword.set("沙丘2", [...Array.from({ length: 5 }, (_, i) => hit(`dead${i}`, "沙丘2 4K", newer)), hit("duneweak", "沙丘2"), qhit("qdune", "沙丘2 (2024) 1080p")]);
  drive.share!.open = async () => {
    throw new Error("connect ETIMEDOUT");
  };
  await checkSubscription(s.id);
  assert.deepEqual(
    getSubscription(s.id)!.pending.map((p) => p.code),
    ["qdune"],
  );
  assert.equal(qdrive.share!.calls.receive, 0);
});

test("备用网盘：备用那家被风控（分享都打不开）不算这条订阅出错，说一句；首选那家照常找", async () => {
  useFallback({ movie: { taskId: "tq" }, afterHours: 0 });
  const s = await subscribeDune();
  hitsByKeyword.set("沙丘2", [qhit("qdune", "沙丘2 (2024) 1080p")]);
  qdrive.failWith = new Error("夸克：请求被阻断（405）");
  const r = await checkSubscription(s.id);
  const row = getSubscription(s.id)!;
  assert.equal(row.status, "idle");
  assert.equal(row.errorStreak, 0);
  assert.match(row.lastError, /^备用的夸克网盘没找成：夸克：请求被阻断/);
  assert.equal(r.run?.text, "没搜到 115 网盘的分享；备用：搜到 1 条夸克网盘的分享");
  assert.equal(events_("account-alert").length, 1);
});

test("备用网盘：备用任务删了以后接受夸克那条，说清楚、候选留着，还能拒掉", async () => {
  useFallback({ movie: { taskId: "tq" }, afterHours: 0 });
  const s = await subscribeDune({ mode: "ask" });
  hitsByKeyword.set("沙丘2", [qhit("qdune", "沙丘2 (2024) 1080p")]);
  await checkSubscription(s.id);
  assert.deepEqual(
    getSubscription(s.id)!.pending.map((p) => p.code),
    ["qdune"],
  );
  replaceTasks([movies, shows]);
  await assert.rejects(resolveCandidate(s.id, "qdune", "accept"), (err: HttpError) => err.status === 400 && /备用的夸克网盘上找到的.*任务用不了了/.test(err.message));
  assert.deepEqual(
    getSubscription(s.id)!.pending.map((p) => p.code),
    ["qdune"],
    "候选留着",
  );
  const r = await resolveCandidate(s.id, "qdune", "reject");
  assert.equal(r.subscription.pending.length, 0);
});

test("找的这一两分钟里人改了子目录：存进新的子目录，不存进老地方（评审：落点在一轮开始时就定死了）", async () => {
  hitsByKeyword.set("沙丘2", [hit("dune", "沙丘2 (2024) 4K")]);
  const s = await subscribeDune();
  onSearch = () => void updateSubscriptionSettings(s.id, { subPath: "2026" });
  await checkSubscription(s.id);
  const row = getSubscription(s.id)!;
  assert.equal(row.status, "done", row.lastError);
  assert.equal(row.result?.target, "movies/2026/沙丘2 (2024)");
  assert.ok(drive.tree.get("/movies/2026/沙丘2 (2024)/沙丘2.Dune.Part.Two.2024.2160p.WEB-DL.mkv"));
  assert.equal(drive.tree.get("/movies/沙丘2 (2024)"), undefined, "老地方没有");
});

test("备用网盘：找的这一两分钟里人改了设置——备用的子目录改了存进新的，备用任务换了就不存、马上按新的再来（评审）", async () => {
  hitsByKeyword.set("沙丘2", [qhit("qdune", "沙丘2 (2024) 1080p")]);
  useFallback({ movie: { taskId: "tq" }, afterHours: 0 });
  const s = await subscribeDune();
  onSearch = () => void useFallback({ movie: { taskId: "tq", subPath: "电影" }, afterHours: 0 });
  await checkSubscription(s.id);
  const row = getSubscription(s.id)!;
  assert.equal(row.status, "done", row.lastError);
  assert.equal(row.result?.target, "qm/电影/沙丘2 (2024)");
  assert.ok(qdrive.tree.get("/qm/电影/沙丘2 (2024)/沙丘2.2024.1080p.WEB-DL.mkv"));

  removeSubscription(s.id);
  const qshows: TaskDefinition = { id: "tqt", account: "q", accountType: "quark", originPath: "qtv", targetPath: "qtv", strmPrefix: "/mnt" };
  replaceTasks([movies, shows, qmovies, qshows]);
  qdrive.tree.addDir("/qtv");
  useFallback({ movie: { taskId: "tq" }, afterHours: 0 });
  qdrive.share!.define("qdune2", { title: "沙丘2" }).addFile("/沙丘2.2024.2160p.mkv", { size: 9 * GB });
  hitsByKeyword.set("沙丘2", [qhit("qdune2", "沙丘2 (2024) 4K")]);
  const t = await subscribeDune();
  const receives = qdrive.share!.calls.receive;
  onSearch = () => void useFallback({ movie: { taskId: "tqt" }, afterHours: 0 });
  await checkSubscription(t.id);
  assert.equal(qdrive.share!.calls.receive, receives, "备用任务换了：别存进老的那个");
  assert.ok(getSubscription(t.id)!.nextCheckAt <= now, "马上再来一轮");
  onSearch = null;
  await tickSubscriptions();
  try {
    assert.equal(getSubscription(t.id)!.result?.target, "qtv/沙丘2 (2024)");
  } finally {
    fs.rmSync(LOCAL("qtv"), { recursive: true, force: true });
  }
});

test("备用网盘：要续的追更被删了，备用那家强证据的照新订阅存，不会每轮白找一遍、马上又来（评审）", async () => {
  const f = await createFollow({ shareCode: "joy1", watchCid: "JOY", watchPath: "庆余年 (2019)", scope: [""], taskId: "tt", subPath: "庆余年 (2019)", name: "庆余年" });
  const qshows: TaskDefinition = { id: "tqt", account: "q", accountType: "quark", originPath: "qtv", targetPath: "qtv", strmPrefix: "/mnt" };
  replaceTasks([movies, shows, qmovies, qshows]);
  qdrive.tree.addDir("/qtv");
  const qjoy = qdrive.share!.define("qjoy2", { title: "庆余年 第二季 (2024)" });
  qjoy.addDir("/庆余年 第二季 (2024)", { id: "QJOY2" });
  qjoy.addFile("/庆余年 第二季 (2024)/庆余年.S02E01.2024.1080p.mkv", { size: 2 * GB });
  useFallback({ tv: { taskId: "tqt" }, afterHours: 0 });
  const s = await createSubscription({ mediaType: "tv", tmdbId: 94427, season: 2, taskId: "tt", followId: f.id });
  assert.equal(s.fallbackOff, "follow");
  deleteFollow(f.id);
  hitsByKeyword.set("庆余年", [qhit("qjoy2", "庆余年 第二季 (2024) 1080p")]);
  await checkSubscription(s.id);
  try {
    const row = getSubscription(s.id)!;
    assert.equal(row.status, "done", `${row.lastError} / ${row.recent[0]?.text}`);
    assert.deepEqual(row.result?.fallback, { taskId: "tqt", kind: "quark" });
    assert.ok(qdrive.tree.get("/qtv/庆余年 (2019)/Season 2/庆余年.S02E01.2024.1080p.mkv"));
  } finally {
    fs.rmSync(LOCAL("qtv"), { recursive: true, force: true });
  }
});

test("备用网盘：首选那家找到了、登录过期存不进去：算出错、当场告警，备用找到的拿来问，不替人换网盘；重新登录以后存的还是首选（真机：列分享不看登录态）", async () => {
  clearAccountHealth("acc");
  useFallback({ movie: { taskId: "tq" }, afterHours: 0 });
  const s = await subscribeDune();
  hitsByKeyword.set("沙丘2", [hit("dune", "沙丘2 (2024) 4K"), qhit("qdune", "沙丘2 (2024) 1080p")]);
  drive.loginExpired = new Error("115：登录超时，请重新登录。");
  await tickSubscriptions();
  let row = getSubscription(s.id)!;
  assert.equal(row.status, "error");
  assert.match(row.lastError, /^建保存目录没成：115：登录超时/);
  assert.deepEqual(
    row.pending.map((p) => [p.code, p.fallback?.kind]),
    [["qdune", "quark"]],
    "夸克那条拿来问",
  );
  assert.equal(qdrive.share!.calls.receive, 0, "首选有，只是登录过期了：不替人存进备用");
  assert.match(row.recent[0].text, /^建保存目录没成：.*；备用：搜到 1 条夸克网盘的分享，打开看了 1 条，1 条等你确认$/);
  assert.equal(row.nextCheckAt, T0 + HOUR / 2, "隔半小时再试");
  assert.equal(accountHealth("acc").status, "auth", "账号状态里看得到");
  assert.equal(events_("account-alert").length, 1);

  drive.loginExpired = null;
  now = row.nextCheckAt;
  await tickSubscriptions();
  row = getSubscription(s.id)!;
  assert.equal(row.status, "done", row.lastError);
  assert.equal(row.result?.code, "dune");
  assert.equal(row.result?.fallback, undefined);
  assert.deepEqual(row.pending, []);
  assert.equal(accountHealth("acc").status, "ok");
});

test("备用网盘：首选那家找到了、转存没成（不是账号的事）：过一会儿再试首选，不趁机换网盘", async () => {
  useFallback({ movie: { taskId: "tq" }, afterHours: 0 });
  const s = await subscribeDune();
  hitsByKeyword.set("沙丘2", [hit("dune", "沙丘2 (2024) 4K"), qhit("qdune", "沙丘2 (2024) 1080p")]);
  drive.share!.receive = async () => {
    throw new Error("转存接口出错了");
  };
  await checkSubscription(s.id);
  const row = getSubscription(s.id)!;
  assert.equal(row.status, "error");
  assert.match(row.lastError, /^转存没成：/);
  assert.equal(qdrive.share!.calls.list, 0);
  assert.deepEqual(row.pending, []);
});

test("备用网盘：备用那家找到了、登录过期存不进去：算出错，写明是备用的哪家，账号状态和告警都有", async () => {
  clearAccountHealth("q");
  useFallback({ movie: { taskId: "tq" }, afterHours: 0 });
  const s = await subscribeDune();
  hitsByKeyword.set("沙丘2", [qhit("qdune", "沙丘2 (2024) 1080p")]);
  qdrive.loginExpired = new Error("夸克 /file/sort 失败：require login [guest]");
  await checkSubscription(s.id);
  const row = getSubscription(s.id)!;
  assert.equal(row.status, "error");
  assert.match(row.lastError, /^备用的夸克网盘：建保存目录没成：夸克 .*require login/);
  assert.equal(accountHealth("q").status, "auth");
  assert.equal((events_("account-alert")[0] as Ev<"account-alert">)?.account, "q");
});

test("备用网盘：一律先问、首选那家有把握大的在等你点：那就是有能存的，不去看备用；都说不是以后才看", async () => {
  useFallback({ movie: { taskId: "tq" }, afterHours: 0 });
  const s = await subscribeDune({ mode: "ask" });
  hitsByKeyword.set("沙丘2", [hit("dune", "沙丘2 (2024) 4K"), qhit("qdune", "沙丘2 (2024) 1080p")]);
  const r = await checkSubscription(s.id);
  assert.equal(r.run?.text, "搜到 1 条 115 网盘的分享，打开看了 1 条，1 条等你确认");
  await checkSubscription(s.id);
  assert.equal(qdrive.share!.calls.list, 0, "这一轮找到的、以前留下的都算");
  assert.deepEqual(
    getSubscription(s.id)!.pending.map((p) => p.code),
    ["dune"],
  );

  await resolveCandidate(s.id, "dune", "reject");
  await checkSubscription(s.id);
  assert.deepEqual(
    getSubscription(s.id)!.pending.map((p) => p.code),
    ["qdune"],
  );
});

test("备用网盘：备用那家的候选最多攒 5 条，攒满了不再打开它的，不把首选的位置占光；首选后来有了照样存首选的", async () => {
  useFallback({ movie: { taskId: "tq" }, afterHours: 0 });
  const s = await subscribeDune();
  const many = Array.from({ length: 8 }, (_, i) => `qmany${i}`);
  for (const code of many) qdrive.share!.define(code, { title: "沙丘2" }).addFile(`/沙丘2.2024.1080p.${code}.mkv`, { size: 6 * GB });
  const quarkHits = many.map((code) => qhit(code, "沙丘2 (2024) 1080p"));
  hitsByKeyword.set("沙丘2", [hit("duneweak", "沙丘2"), ...quarkHits]);
  await checkSubscription(s.id);
  const mine = () => getSubscription(s.id)!.pending.map((p) => (p.fallback ? "备用" : p.code));
  assert.deepEqual(mine(), ["duneweak", "备用", "备用", "备用", "备用", "备用"]);

  const lists = qdrive.share!.calls.list;
  const again = await checkSubscription(s.id);
  assert.equal(qdrive.share!.calls.list, lists, "满了：备用那家的不再打开");
  assert.match(again.run?.text ?? "", /；备用：等你确认的已有 5 条，先不找新的$/);
  assert.equal(mine().length, 6);

  hitsByKeyword.set("沙丘2", [hit("dune", "沙丘2 (2024) 4K"), ...quarkHits]);
  await checkSubscription(s.id);
  const row = getSubscription(s.id)!;
  assert.equal(row.status, "done", row.recent[0]?.text);
  assert.equal(row.result?.code, "dune");
  assert.equal(row.result?.fallback, undefined);
});

test("换到另一家网盘的任务：等你确认的跟着归位——和新任务同一家的存新任务，另一家的有备用就存备用，没有就收起（评审）", async () => {
  hitsByKeyword.set("沙丘2", [hit("dune", "沙丘2 (2024) 4K")]);
  const s = await subscribeDune({ mode: "ask" });
  await checkSubscription(s.id);
  useFallback({ movie: { taskId: "tm" }, afterHours: 0 });
  let sum = updateSubscriptionSettings(s.id, { taskId: "tq" });
  assert.deepEqual(
    sum.pending.map((p) => [p.code, p.fallback?.taskId]),
    [["dune", "tm"]],
    "115 那条成了备用那家的",
  );
  hitsByKeyword.set("沙丘2", [qhit("qdune", "沙丘2 (2024) 1080p")]);
  await checkSubscription(s.id);
  assert.deepEqual(
    getSubscription(s.id)!.pending.map((p) => [p.code, p.fallback?.taskId]),
    [
      ["qdune", undefined],
      ["dune", "tm"],
    ],
  );

  // 换回来：夸克那条又成了另一家的，这时备用配的就是 115 自己（同一家，不换）
  sum = updateSubscriptionSettings(s.id, { taskId: "tm" });
  assert.deepEqual(
    sum.pending.map((p) => [p.code, p.fallback?.taskId]),
    [["dune", undefined]],
    "夸克那条没有地方可存：收起",
  );
  const r = await resolveCandidate(s.id, "dune", "accept");
  assert.equal(r.subscription.result?.target, "movies/沙丘2 (2024)");
  assert.equal(r.subscription.result?.fallback, undefined);
});

test("找的这一两分钟里换到了另一家网盘的任务：这一轮在老任务那家找到的也归位，不留点不了的候选（评审）", async () => {
  hitsByKeyword.set("沙丘2", [hit("dune", "沙丘2 (2024) 4K")]);
  const s = await subscribeDune({ mode: "ask" });
  onSearch = () => void updateSubscriptionSettings(s.id, { taskId: "tq" });
  await checkSubscription(s.id);
  assert.deepEqual(getSubscription(s.id)!.pending, []);
});

test("备用网盘：剧集本地已经有这一季、改成拿来问的，备用那家的一样最多攒 5 条（评审）", async () => {
  const qshows: TaskDefinition = { id: "tqt", account: "q", accountType: "quark", originPath: "qtv", targetPath: "qtv", strmPrefix: "/mnt" };
  replaceTasks([movies, shows, qmovies, qshows]);
  owned.set("tv:117552", [{ via: "local", taskId: "tt", taskLabel: "acc · tv", path: "繁花 (2023)", seasons: [1] }]);
  useFallback({ tv: { taskId: "tqt" }, afterHours: 0 });
  const s = await createSubscription({ mediaType: "tv", tmdbId: 117552, season: 1, taskId: "tt" });
  const many = Array.from({ length: 9 }, (_, i) => `qshow${i}`);
  for (const code of many) qdrive.share!.define(code, { title: "繁花" }).addFile(`/繁花 (2023)/繁花.S01E01.1080p.${code}.mkv`, { size: 2 * GB });
  hitsByKeyword.set("繁花", many.map((code) => qhit(code, "繁花 (2023) 1080p")));
  // 先攒 3 条，再来一轮：只补得进 2 条
  await checkSubscription(s.id);
  updateSubscription(s.id, { pending: getSubscription(s.id)!.pending.slice(0, 3) });
  notified = [];
  const r = await checkSubscription(s.id);
  assert.equal(getSubscription(s.id)!.pending.length, 5);
  assert.equal(events_("subscribe-candidate").length, 2);
  assert.match(r.run?.text ?? "", /，2 条等你确认/);
});

test("备用网盘：要续的追更删了、本地又已经有这一季：照新订阅来先问，不会再存一份（评审）", async () => {
  const f = await createFollow({ shareCode: "joy1", watchCid: "JOY", watchPath: "庆余年 (2019)", scope: [""], taskId: "tt", subPath: "庆余年 (2019)", name: "庆余年" });
  const s = await createSubscription({ mediaType: "tv", tmdbId: 94427, season: 2, taskId: "tt", followId: f.id });
  deleteFollow(f.id);
  owned.set("tv:94427", [{ via: "local", taskId: "tt", taskLabel: "acc · tv", path: "庆余年 (2019)", seasons: [2] }]);
  hitsByKeyword.set("庆余年", [hit("joy2", "庆余年 第二季 (2024) 4K")]);
  await checkSubscription(s.id);
  const row = getSubscription(s.id)!;
  assert.equal(drive.share!.calls.receive, 0);
  assert.deepEqual(
    row.pending.map((p) => p.code),
    ["joy2"],
  );
  assert.match(row.pending[0].evidence, /本地已经有第 2 季/);
});

test("备用网盘：首选那家一直存不进去（空间满了之类）：头两次只再试首选，还不行就看备用，拿来问（评审）", async () => {
  useFallback({ movie: { taskId: "tq" }, afterHours: 0 });
  const s = await subscribeDune();
  hitsByKeyword.set("沙丘2", [hit("dune", "沙丘2 (2024) 4K"), qhit("qdune", "沙丘2 (2024) 1080p")]);
  drive.share!.receive = async () => {
    throw new Error("空间不足");
  };
  const row = () => getSubscription(s.id)!;
  for (const streak of [1, 2]) {
    now = Math.max(now, row().nextCheckAt);
    await tickSubscriptions();
    assert.equal(row().errorStreak, streak);
    assert.equal(qdrive.share!.calls.list, 0, `第 ${streak} 次：可能只是抖了一下`);
  }
  now = row().nextCheckAt;
  await tickSubscriptions();
  assert.equal(row().status, "error");
  assert.match(row().lastError, /^转存没成：.*空间不足/);
  assert.deepEqual(
    row().pending.map((p) => p.code),
    ["qdune"],
  );
  assert.equal(qdrive.share!.calls.receive, 0);
});

test("备用网盘：给已有的订阅打开、在设置里配上：下一次提前到备用轮得到的时候，不等平时的下一次；几部一起配上的错开（评审）", async () => {
  // 三周没找到的：一天才找一次
  const s = await subscribeDune({ fallback: false });
  const tv = await createSubscription({ mediaType: "tv", tmdbId: 117552, season: 1, taskId: "tt" });
  now = T0 + 21 * DAY;
  await tickSubscriptions();
  const next = (id: string) => getSubscription(id)!.nextCheckAt;
  assert.equal(next(s.id), now + DAY);

  // 设置里配上：关掉的那条不动，开着的马上找
  let before = readAppSettings();
  useFallback({ movie: { taskId: "tq" }, tv: { taskId: "tq" }, afterHours: 24 });
  fallbackSettingsChanged(before);
  assert.equal(next(s.id), now + DAY, "这一条设成了不换");
  assert.equal(next(tv.id), now);

  // 单条打开：同样提前；关掉不往后推
  updateSubscriptionSettings(s.id, { fallback: true });
  assert.equal(next(s.id), now);
  updateSubscription(s.id, { nextCheckAt: now + DAY });
  updateSubscriptionSettings(s.id, { fallback: false });
  updateSubscriptionSettings(s.id, { fallback: false, keyword: "沙丘2" });
  assert.equal(next(s.id), now + DAY);

  // 备用还没轮到的，提前到轮到的那一刻；几部一起的错开
  writeAppSetting("subscribe", {});
  updateSubscription(s.id, { fallback: true });
  for (const id of [s.id, tv.id]) updateSubscription(id, { nextCheckAt: now + DAY });
  before = readAppSettings();
  useFallback({ movie: { taskId: "tq" }, tv: { taskId: "tq" }, afterHours: 21 * 24 + 6 });
  fallbackSettingsChanged(before);
  assert.deepEqual([next(s.id), next(tv.id)], [now + 6 * HOUR, now + 6 * HOUR]);
  before = readAppSettings();
  useFallback({ movie: { taskId: "tq" }, tv: { taskId: "tq" }, afterHours: 0 });
  fallbackSettingsChanged(before);
  assert.deepEqual([next(s.id), next(tv.id)].sort(), [now, now + 5 * 60_000]);

  // 只改了别的：不动
  for (const id of [s.id, tv.id]) updateSubscription(id, { nextCheckAt: now + DAY });
  before = readAppSettings();
  writeAppSetting("subscribe", { ...before.subscribe, prefer: "1080p" });
  fallbackSettingsChanged(before);
  assert.deepEqual([next(s.id), next(tv.id)], [now + DAY, now + DAY]);
});

test("备用网盘：这部剧在备用那家已经在追：找到的先问、说清再存会另建一条，不自动存成两份（评审）", async () => {
  const qshows: TaskDefinition = { id: "tqt", account: "q", accountType: "quark", originPath: "qtv", targetPath: "qtv", strmPrefix: "/mnt" };
  replaceTasks([movies, shows, qmovies, qshows]);
  qdrive.tree.addDir("/qtv");
  for (const code of ["qold", "qnew"]) {
    const def = qdrive.share!.define(code, { title: "繁花" });
    def.addDir("/繁花 (2023)", { id: `${code}-dir` });
    def.addFile("/繁花 (2023)/繁花.S01E01.1080p.mkv", { size: 2 * GB });
  }
  const f = await createFollow({ shareCode: "qold", watchCid: "qold-dir", watchPath: "繁花 (2023)", scope: [""], taskId: "tqt", subPath: "繁花 (2023)", name: "繁花夸克" });
  updateShareFollow(f.id, {
    organized: [{ dir: "", mediaType: "tv", tmdbId: 117552, title: "繁花", year: "2023", season: null, seasonFallback: 1, episodeOffset: 0, workDir: "繁花 (2023)", filesDir: "繁花 (2023)", titles: ["繁花"], runId: "r1", prev: null, at: 0 }],
  });
  useFallback({ tv: { taskId: "tqt" }, afterHours: 0 });
  const s = await createSubscription({ mediaType: "tv", tmdbId: 117552, season: 1, taskId: "tt" });
  hitsByKeyword.set("繁花", [qhit("qnew", "繁花 (2023) 1080p")]);
  await checkSubscription(s.id);
  const row = getSubscription(s.id)!;
  assert.equal(qdrive.share!.calls.receive, 0);
  assert.equal(listShareFollows().length, 1);
  assert.match(row.pending[0]?.evidence ?? "", /在备用的夸克网盘已经在追（「繁花夸克」），再存会另建一条追更，同样的集可能存两份$/);
  fs.rmSync(LOCAL("qtv"), { recursive: true, force: true });
});

/* ---- 一下出了几集、一集一条分享（2026-12-28：哈利·波特首播两集只入库了第 2 集；雪中悍刀行四条候选点了一条别的就作废） ---- */

/** 一集一条的分享：根下就是那一集的文件。默认都是同一个人发的 2160p */
function single(code: string, ep: number, over: { ownerId?: string; res?: string } = {}): void {
  const nn = String(ep).padStart(2, "0");
  drive.share!.define(code, { title: `繁花 第${nn}集`, ownerId: over.ownerId ?? "u-one" }).addFile(`/繁花.2023.S01E${nn}.${over.res ?? "2160p"}.WEB-DL.mkv`, { size: 3 * GB, hash: `h-${code}` });
}
const SEASON1 = "/tv/繁花 (2023)/Season 1";
const episodeFile = (ep: number, res = "2160p") => `${SEASON1}/繁花.2023.S01E${String(ep).padStart(2, "0")}.${res}.WEB-DL.mkv`;

test("剧集一下出了几集、一集一条分享：自动入库把这一轮找到的几集都存下来，不是只存最新发的那一集", async () => {
  single("ep1", 1);
  single("ep2", 2);
  single("ep2b", 2, { ownerId: "u-other", res: "1080p" });
  const s = await createSubscription({ mediaType: "tv", tmdbId: 117552, season: 1, taskId: "tt" });
  hitsByKeyword.set("繁花", [
    hit("ep1", "繁花 (2023) 第01集 4K", { publishedAt: iso(at(2026, 12, 20, 21)) }),
    hit("ep2b", "繁花 (2023) 第02集 1080p", { publishedAt: iso(at(2026, 12, 20, 21)) }),
    hit("ep2", "繁花 (2023) 第02集 4K", { publishedAt: iso(at(2026, 12, 20, 22)) }),
  ]);
  await checkSubscription(s.id);

  const done = getSubscription(s.id)!;
  assert.equal(done.status, "done", done.lastError);
  assert.ok(drive.tree.get(episodeFile(2)), "最新发的第 2 集");
  assert.ok(drive.tree.get(episodeFile(1)), "同一轮找到的第 1 集也要存");
  assert.equal(drive.tree.get(episodeFile(2, "1080p")), undefined, "第 2 集已经有了，另一个版本不再存一份");
  assert.equal(done.result?.total, 2);
  assert.equal(done.result?.generated, 2);
  assert.deepEqual([...(done.result?.files ?? [])].sort(), ["繁花.2023.S01E01.2160p.WEB-DL.mkv", "繁花.2023.S01E02.2160p.WEB-DL.mkv"]);
  assert.match(done.recent[0].text, /入库了：2 个文件/);
  const ev = events_("subscribe-done");
  assert.equal(ev.length, 1, "两集合成一条通知");
  assert.equal(ev[0].type === "subscribe-done" && ev[0].total, 2);
  assert.equal(events_("follow-added").length, 0, "补的那一集不另发追更的通知");

  const f = getShareFollow(done.result!.followId!)!;
  assert.equal(f.shareCode, "ep2");
  assert.deepEqual(f.known.map((e) => e.path).sort(), ["繁花.2023.S01E01.2160p.WEB-DL.mkv", "繁花.2023.S01E02.2160p.WEB-DL.mkv"]);
  assert.deepEqual(
    f.links.map((l) => [l.code, l.via]),
    [
      ["ep1", "subscribe"],
      ["ep2", "origin"],
    ],
  );
  assert.equal(f.sharerId, "u-one", "分享者还是订阅时那条链接的");
  assert.equal(done.pending.length, 0, "第 2 集的另一个版本没有没存过的集，不留着问");

  assert.equal(f.fromSeason, 1);
  assert.equal(f.nextCheckAt, now + 6 * HOUR, "这一季没有缺的集：追更照平时的间隔");

  const receives = drive.share!.calls.receive;
  await checkFollow(f.id);
  assert.equal(drive.share!.calls.receive, receives, "追更再查一次不重复存");
});

test("先问我：几条候选各是一集，点了一条以后别的不作废，接着点把没存过的集补上；都存过的那条自己收起", async () => {
  for (const ep of [1, 2, 3, 4]) single(`ep${ep}`, ep);
  single("ep2b", 2, { ownerId: "u-other", res: "1080p" });
  const s = await createSubscription({ mediaType: "tv", tmdbId: 117552, season: 1, taskId: "tt", mode: "ask" });
  hitsByKeyword.set(
    "繁花",
    ["ep1", "ep2", "ep3", "ep4", "ep2b"].map((code, i) => hit(code, `繁花 (2023) ${code}`, { publishedAt: iso(at(2026, 12, 20, 20) + i * 60_000) })),
  );
  await checkSubscription(s.id);
  assert.equal(getSubscription(s.id)!.pending.length, 5);

  const first = await resolveCandidate(s.id, "ep2", "accept");
  assert.equal(first.subscription.status, "done");
  assert.ok(drive.tree.get(episodeFile(2)));
  let row = getSubscription(s.id)!;
  assert.deepEqual(row.pending.map((p) => p.code).sort(), ["ep1", "ep3", "ep4"], "还有没存过的集的留着；只有第 2 集另一个版本的那条收起");
  assert.deepEqual(row.pending.find((p) => p.code === "ep1")?.missing, ["S01E01"]);
  assert.equal(row.examined.find((x) => x.code === "ep2b")?.verdict, "nothing-new");

  const second = await resolveCandidate(s.id, "ep1", "accept");
  assert.match(second.run?.text ?? "", /补上了 1 个文件/);
  assert.ok(drive.tree.get(episodeFile(1)));
  await resolveCandidate(s.id, "ep4", "reject");
  await resolveCandidate(s.id, "ep3", "accept");
  assert.ok(drive.tree.get(episodeFile(3)));
  assert.deepEqual(
    getSubscription(s.id)!.recent.slice(0, 2).map((x) => x.text.split("→")[0]),
    ["补上了 1 个文件（繁花.2023.S01E03.2160p.WEB-DL.mkv）", "补上了 1 个文件（繁花.2023.S01E01.2160p.WEB-DL.mkv）"],
    "连着补的两条在动态里各占一条",
  );
  assert.equal(drive.tree.get(episodeFile(4)), undefined, "说了不要的不存");

  row = getSubscription(s.id)!;
  assert.equal(row.status, "done");
  assert.deepEqual(row.pending, []);
  assert.equal(row.result?.total, 3, "结果里是一共存了几个");
  const f = getShareFollow(row.result!.followId!)!;
  assert.deepEqual(f.known.map((e) => e.path).sort(), [1, 2, 3].map((ep) => `繁花.2023.S01E0${ep}.2160p.WEB-DL.mkv`));
  assert.equal(listShareFollows().length, 1, "补集不另建追更");
  await assert.rejects(resolveCandidate(s.id, "ep3", "accept"), (err: HttpError) => err.status === 404);
});

test("订阅转成的追更这一季从头要：同一个人更早发的那一集后来才搜到，追更照存；别人发的照旧不自动存", async () => {
  single("ep1", 1);
  single("ep2", 2);
  drive.share!.define("ep1x", { title: "繁花 第01集", ownerId: "u-other" }).addFile("/繁花.2023.S01E01.1080p.HDTV.mkv", { size: 2 * GB, hash: "h-ep1x" });
  const s = await createSubscription({ mediaType: "tv", tmdbId: 117552, season: 1, taskId: "tt" });
  // 这一轮只搜到最新发的第 2 集
  hitsByKeyword.set("繁花", [hit("ep2", "繁花 (2023) 第02集 4K")]);
  await checkSubscription(s.id);
  const done = getSubscription(s.id)!;
  assert.equal(done.result?.total, 1);
  const f0 = getShareFollow(done.result!.followId!)!;
  assert.equal(f0.fromSeason, 1, "记下订的是哪一季");
  assert.equal(f0.nextCheckAt, now + 10 * 60_000, "这一季前面还缺第 1 集：追更头一次检查提前到 10 分钟后");

  // 第 1 集的两条后来才搜到：别人发的、同一个人发的
  hitsByKeyword.set("繁花", [hit("ep2", "繁花 (2023) 第02集 4K"), hit("ep1x", "繁花 (2023) 第01集 HDTV"), hit("ep1", "繁花 (2023) 第01集 4K")]);
  now += 10 * 60_000;
  await checkFollow(f0.id);
  assert.ok(drive.tree.get(episodeFile(1)), "同一个人发的第 1 集：不算订阅之前的，存");
  assert.equal(drive.tree.get(`${SEASON1}/繁花.2023.S01E01.1080p.HDTV.mkv`), undefined);
  const f = getShareFollow(f0.id)!;
  assert.deepEqual(
    f.links.map((l) => [l.code, l.via, l.relation]),
    [
      ["ep1", "search", "same-sharer"],
      ["ep2", "origin", "origin"],
    ],
  );
  assert.equal(f.examined.find((x) => x.code === "ep1x")?.verdict, "other-source", "别的来源照旧只记下、不存");
});

test("人建的追更不变：订在第 2 集的分享上，同一个人更早发的第 1 集算订阅之前的，不存", async () => {
  single("ep1", 1);
  single("ep2", 2);
  const f = await createFollow({ shareCode: "ep2", taskId: "tt", subPath: "繁花", name: "繁花", keyword: "繁花", find: "auto" });
  assert.equal(getShareFollow(f.id)!.fromSeason, null);
  hitsByKeyword.set("繁花", [hit("ep1", "繁花 (2023) 第01集 4K")]);
  await checkFollow(f.id);
  assert.equal(drive.share!.calls.receive, 0);
  assert.equal(getShareFollow(f.id)!.examined.find((x) => x.code === "ep1")?.verdict, "older");
});

test("续到已有的 115 追更（下一季）、新一季一集一条分享：这一轮找到的几集都续上，更早发的那一集不算订阅之前的", async () => {
  const f = await createFollow({ shareCode: "joy1", watchCid: "JOY", watchPath: "庆余年 (2019)", scope: [""], taskId: "tt", subPath: "庆余年 (2019)", name: "庆余年" });
  for (const ep of [1, 2]) {
    drive.share!.define(`j2e${ep}`, { title: `庆余年 第二季 第0${ep}集`, ownerId: "u-joy" }).addFile(`/庆余年.S02E0${ep}.2024.2160p.mkv`, { size: 3 * GB, hash: `h-j2e${ep}` });
  }
  const s = await createSubscription({ mediaType: "tv", tmdbId: 94427, season: 2, taskId: "tt", followId: f.id });
  hitsByKeyword.set("庆余年", [
    hit("j2e1", "庆余年 第二季 (2024) 第01集", { publishedAt: iso(at(2026, 12, 20, 20)) }),
    hit("j2e2", "庆余年 第二季 (2024) 第02集", { publishedAt: iso(at(2026, 12, 20, 21)) }),
  ]);
  await checkSubscription(s.id);
  const done = getSubscription(s.id)!;
  assert.equal(done.status, "done", done.lastError);
  assert.equal(done.result?.followMode, "continued");
  assert.equal(done.result?.total, 2);
  assert.equal(listShareFollows().length, 1);
  const after = getShareFollow(f.id)!;
  assert.equal(after.fromSeason, 2);
  const s2 = after.known.filter((e) => /S02E0\d/.test(e.path)).map((e) => e.path).sort();
  assert.equal(s2.length, 2, "第 2 季的两集都在快照里");
  assert.equal(new Set(s2.map((p) => p.slice(0, p.lastIndexOf("/")))).size, 1, "补的那一集和续上的那一集落在同一个目录");
  for (const p of s2) assert.ok(drive.tree.get(`/tv/庆余年 (2019)/${p}`), p);
  assert.deepEqual(after.links.map((l) => [l.code, l.via]).slice(0, 2), [
    ["j2e1", "subscribe"],
    ["j2e2", "search"],
  ]);
});

test("自动补集的时候有一条没存成：入库照算，那一条留成等确认的候选、说清原因，追更不记成出错；再点能补上", async () => {
  single("ep1", 1);
  single("ep2", 2);
  const s = await createSubscription({ mediaType: "tv", tmdbId: 117552, season: 1, taskId: "tt" });
  hitsByKeyword.set("繁花", [hit("ep1", "繁花 (2023) 第01集 4K", { publishedAt: iso(at(2026, 12, 20, 20)) }), hit("ep2", "繁花 (2023) 第02集 4K", { publishedAt: iso(at(2026, 12, 20, 21)) })]);
  const share = drive.share!;
  const real = share.receive.bind(share);
  let calls = 0;
  share.receive = async (...args) => {
    if (++calls === 2) throw new Error("空间不足");
    return real(...args);
  };
  await checkSubscription(s.id);
  share.receive = real;

  let row = getSubscription(s.id)!;
  assert.equal(row.status, "done");
  assert.equal(row.result?.total, 1);
  assert.equal(row.result?.supplements, undefined);
  assert.deepEqual(
    row.pending.map((p) => [p.code, p.missing]),
    [["ep1", ["S01E01"]]],
  );
  assert.match(row.pending[0].evidence, /自动补的时候没存成：.*空间不足/);
  const asked = events_("subscribe-candidate");
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0].type === "subscribe-candidate" && asked[0].missing, ["S01E01"]);
  const done = events_("subscribe-done")[0];
  assert.equal(done.type === "subscribe-done" && done.leftover, 1);
  const f = getShareFollow(row.result!.followId!)!;
  assert.equal(f.status, "idle");
  assert.deepEqual(
    f.links.map((l) => l.code),
    ["ep2"],
    "没存成的不算用过",
  );

  const r = await resolveCandidate(s.id, "ep1", "accept");
  assert.equal(r.run?.text, "补上了 1 个文件（繁花.2023.S01E01.2160p.WEB-DL.mkv）→ tv/繁花 (2023)/Season 1，生成 1 个 strm（追更「繁花 第 1 季」）");
  assert.ok(drive.tree.get(episodeFile(1)));
  assert.ok(strmExists("tv/繁花 (2023)/Season 1/繁花.2023.S01E01.2160p.WEB-DL.strm"));
  row = getSubscription(s.id)!;
  assert.deepEqual(row.pending, []);
  assert.equal(row.result?.total, 2);
  assert.equal(row.result?.supplements, 1);
  assert.equal(events_("follow-added").length, 1, "人点的补集发一条追更的新增通知");
});

test("自动入库的那一轮还找到拿不准的：里面有没存过的集就留着问、发通知，点了补上；这一集已经存了的不问", async () => {
  single("ep2", 2);
  // 文件名里没写片名，只有帖子标题对得上：弱证据
  drive.share!.define("weak1", { title: "繁花 第01集", ownerId: "u-w" }).addFile("/S01E01.2160p.mkv", { size: 3 * GB, hash: "h-w1" });
  drive.share!.define("weak2", { title: "繁花 第02集", ownerId: "u-w" }).addFile("/S01E02.2160p.mkv", { size: 3 * GB, hash: "h-w2" });
  const s = await createSubscription({ mediaType: "tv", tmdbId: 117552, season: 1, taskId: "tt" });
  hitsByKeyword.set("繁花", [hit("weak1", "繁花 (2023) 第01集"), hit("weak2", "繁花 (2023) 第02集"), hit("ep2", "繁花 (2023) 第02集 4K")]);
  const r = await checkSubscription(s.id);
  assert.match(r.run?.text ?? "", /入库了：1 个文件 → .*；还有 1 条候选里有没存过的集，等你确认$/);
  let row = getSubscription(s.id)!;
  assert.equal(row.status, "done");
  assert.deepEqual(
    row.pending.map((p) => [p.code, p.strong, p.missing]),
    [["weak1", false, ["S01E01"]]],
  );
  assert.equal(row.examined.find((x) => x.code === "weak2")?.verdict, "nothing-new");
  assert.deepEqual(
    events_("subscribe-candidate").map((e) => e.type === "subscribe-candidate" && e.code),
    ["weak1"],
  );
  assert.equal(r.subscription.pending.length, 1, "给界面的那份里也带着");

  await resolveCandidate(s.id, "weak1", "accept");
  assert.ok(drive.tree.get(`${SEASON1}/S01E01.2160p.mkv`));
  row = getSubscription(s.id)!;
  assert.deepEqual(row.pending, []);
  assert.deepEqual(landed.at(-1)?.hints?.map((h) => [h.path, h.tmdbId, h.seasonFallback, h.origin]), [["繁花 (2023)/Season 1/S01E01.2160p.mkv", 117552, 1, "subscribe"]], "补的那一集交给整理时也带着订的是哪一部");
});

test("留下的候选：别处已经补上的再点就收起；过了有效期的不给看；追更删了的点了收起", async () => {
  for (const ep of [1, 2, 4]) single(`ep${ep}`, ep);
  single("ep1b", 1, { ownerId: "u-other", res: "1080p" });
  drive.share!.define("ep3", { title: "繁花 第03集", ownerId: "u-one", expiresAt: T0 + DAY }).addFile("/繁花.2023.S01E03.2160p.WEB-DL.mkv", { size: 3 * GB, hash: "h-ep3" });
  const s = await createSubscription({ mediaType: "tv", tmdbId: 117552, season: 1, taskId: "tt", mode: "ask" });
  hitsByKeyword.set(
    "繁花",
    ["ep2", "ep1b", "ep3", "ep4"].map((code) => hit(code, `繁花 (2023) ${code}`)),
  );
  await checkSubscription(s.id);
  await resolveCandidate(s.id, "ep2", "accept");
  const f = getShareFollow(getSubscription(s.id)!.result!.followId!)!;
  assert.equal(f.find, "ask", "一律先问的订阅，转成的追更也是找到先问");
  assert.deepEqual(getSubscription(s.id)!.pending.map((p) => p.code).sort(), ["ep1b", "ep3", "ep4"]);

  // 第 1 集追更自己找到了（同一个人发的，点了接受）：订阅留着的那条别人发的第 1 集再点，一集都不用补
  hitsByKeyword.set("繁花", [hit("ep1", "繁花 (2023) 第01集 4K")]);
  now += 10 * 60_000;
  await checkFollow(f.id);
  assert.deepEqual(getShareFollow(f.id)!.pending.map((p) => p.code), ["ep1"], "追更这边：这一季更早的集不算订阅之前的，拿来问");
  await resolvePending(f.id, "ep1", "accept");
  assert.ok(drive.tree.get(episodeFile(1)));
  const receives = drive.share!.calls.receive;
  await assert.rejects(resolveCandidate(s.id, "ep1b", "accept"), (err: HttpError) => err.status === 400 && /都已经有了.*已经收起/.test(err.message));
  assert.equal(drive.share!.calls.receive, receives);
  assert.equal(getSubscription(s.id)!.examined.find((x) => x.code === "ep1b")?.verdict, "nothing-new");

  // 过了有效期的：库里还在（没有循环替入库了的订阅收），给界面的那份里不带
  now = T0 + 2 * DAY;
  assert.deepEqual(getSubscription(s.id)!.pending.map((p) => p.code).sort(), ["ep3", "ep4"]);
  assert.deepEqual(
    listSubscriptionSummaries().items.find((x) => x.id === s.id)!.pending.map((p) => p.code),
    ["ep4"],
  );

  deleteFollow(f.id);
  await assert.rejects(resolveCandidate(s.id, "ep4", "accept"), (err: HttpError) => err.status === 400 && /追更已经不在了/.test(err.message));
  assert.deepEqual(getSubscription(s.id)!.pending.map((p) => p.code), ["ep3"]);
});

test("和追更不在同一家网盘的候选不留（存不到一处）；电影入库以后候选照旧都收起", async () => {
  const qshows: TaskDefinition = { id: "tqt", account: "q", accountType: "quark", originPath: "qtv", targetPath: "qtv", strmPrefix: "/mnt" };
  replaceTasks([movies, shows, qmovies, qshows]);
  qdrive.tree.addDir("/qtv");
  qdrive.share!.define("qe1", { title: "繁花 第01集" }).addFile("/繁花.2023.S01E01.1080p.mkv", { size: 2 * GB });
  single("ep1", 1);
  single("ep2", 2);
  useFallback({ tv: { taskId: "tqt" }, afterHours: 0 });
  // 首选那家只有拿不准的（一律先问），所以夸克的也拿来问：三条都等确认
  const s = await createSubscription({ mediaType: "tv", tmdbId: 117552, season: 1, taskId: "tt", mode: "ask" });
  drive.share!.define("weak1", { title: "繁花 第01集", ownerId: "u-w" }).addFile("/S01E01.2160p.mkv", { size: 3 * GB, hash: "h-w1" });
  hitsByKeyword.set("繁花", [hit("weak1", "繁花 (2023) 第01集"), qhit("qe1", "繁花 (2023) 第01集 1080p")]);
  await checkSubscription(s.id);
  hitsByKeyword.set("繁花", [hit("ep2", "繁花 (2023) 第02集 4K")]);
  updateSubscription(s.id, { nextCheckAt: now });
  assert.deepEqual(getSubscription(s.id)!.pending.map((p) => p.code).sort(), ["qe1", "weak1"]);
  // 往待确认里再放一条首选那家的第 2 集，点它入库
  await checkSubscription(s.id);
  try {
    assert.deepEqual(getSubscription(s.id)!.pending.map((p) => p.code).sort(), ["ep2", "qe1", "weak1"]);
    await resolveCandidate(s.id, "ep2", "accept");
    const row = getSubscription(s.id)!;
    assert.deepEqual(
      row.pending.map((p) => [p.code, p.fallback]),
      [["weak1", undefined]],
      "夸克的那条和 115 上的追更存不到一处，不留",
    );

    // 电影：一部只要一条，入库以后别的都收起
    const m = await subscribeDune({ mode: "ask" });
    hitsByKeyword.set("沙丘2", [hit("duneweak", "沙丘2"), hit("dune", "沙丘2 (2024) 4K")]);
    await checkSubscription(m.id);
    await resolveCandidate(m.id, "dune", "accept");
    assert.deepEqual(getSubscription(m.id)!.pending, []);
    await assert.rejects(resolveCandidate(m.id, "duneweak", "accept"), (err: HttpError) => err.status === 404);
  } finally {
    fs.rmSync(LOCAL("qtv"), { recursive: true, force: true });
  }
});

test("留下的候选里认不出是哪一集的（文件名里没有集数）：补不了，入库时就收起、照实记", async () => {
  single("ep2", 2);
  drive.share!.define("noep", { title: "繁花", ownerId: "u-n" }).addFile("/繁花.2023.2160p.WEB-DL.mkv", { size: 3 * GB, hash: "h-noep" });
  const s = await createSubscription({ mediaType: "tv", tmdbId: 117552, season: 1, taskId: "tt", mode: "ask" });
  hitsByKeyword.set("繁花", [hit("ep2", "繁花 (2023) 第02集 4K"), hit("noep", "繁花 (2023) 4K")]);
  await checkSubscription(s.id);
  assert.equal(getSubscription(s.id)!.pending.length, 2);
  await resolveCandidate(s.id, "ep2", "accept");
  const row = getSubscription(s.id)!;
  assert.deepEqual(row.pending, []);
  assert.deepEqual(
    row.examined.filter((x) => x.code === "noep").map((x) => [x.verdict, x.note]),
    [["nothing-new", "认不出是哪几集，没法补"]],
  );
});

test("补集的时候落点里已经有同名的文件（人手动存过、上次补到一半进程没了）：不再存一份，照样记进追更的快照", async () => {
  single("ep1", 1);
  single("ep2", 2);
  drive.tree.addDir("/tv/繁花 (2023)");
  drive.tree.addDir(SEASON1);
  drive.tree.addFile(episodeFile(1), { size: 3 * GB, hash: "h-mine" });
  const s = await createSubscription({ mediaType: "tv", tmdbId: 117552, season: 1, taskId: "tt" });
  hitsByKeyword.set("繁花", [hit("ep1", "繁花 (2023) 第01集 4K", { publishedAt: iso(at(2026, 12, 20, 20)) }), hit("ep2", "繁花 (2023) 第02集 4K", { publishedAt: iso(at(2026, 12, 20, 21)) })]);
  await checkSubscription(s.id);
  const done = getSubscription(s.id)!;
  assert.equal(done.status, "done", done.lastError);
  assert.equal(drive.share!.calls.receive, 1, "只存了第 2 集：第 1 集落点里已经有了");
  assert.equal(done.result?.total, 1);
  assert.deepEqual(done.pending, [], "没什么要问的");
  const f = getShareFollow(done.result!.followId!)!;
  assert.deepEqual(f.known.map((e) => e.path).sort(), ["繁花.2023.S01E01.2160p.WEB-DL.mkv", "繁花.2023.S01E02.2160p.WEB-DL.mkv"], "第 1 集也算见过：之后不会再存一份");
  assert.ok(f.links.some((l) => l.code === "ep1" && l.added === 0), "那条链接记成用过");
  assert.equal(f.nextCheckAt, now + 6 * HOUR, "没有缺的集");
});

/* ---- 评审（2026-12-28，中等强度）三条 ---- */

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("订阅留着问人的那几条分享，转成的追更（找到先问）不再问第二遍；说了「不是这个」的追更也不再提（评审）", async () => {
  for (const ep of [1, 2, 3]) single(`ep${ep}`, ep);
  const s = await createSubscription({ mediaType: "tv", tmdbId: 117552, season: 1, taskId: "tt", mode: "ask" });
  hitsByKeyword.set(
    "繁花",
    ["ep1", "ep2", "ep3"].map((code) => hit(code, `繁花 (2023) ${code}`)),
  );
  await checkSubscription(s.id);
  await resolveCandidate(s.id, "ep2", "accept");
  const f = getShareFollow(getSubscription(s.id)!.result!.followId!)!;
  assert.equal(f.find, "ask");

  // 追更十分钟后自己找一轮：同一个人发的第 1、3 集它本来会拿来问，订阅那边已经在问了
  notified = [];
  now += 10 * 60_000;
  await checkFollow(f.id);
  assert.deepEqual(getShareFollow(f.id)!.pending, [], "同一条分享不问两遍");
  assert.equal(events_("follow-candidate").length, 0);
  assert.deepEqual(getSubscription(s.id)!.pending.map((p) => p.code).sort(), ["ep1", "ep3"], "订阅那边照旧等着");

  // 订阅那边说了不是：追更下一轮也不再拿它来问
  await resolveCandidate(s.id, "ep3", "reject");
  assert.equal(getShareFollow(f.id)!.examined.find((x) => x.code === "ep3")?.verdict, "rejected");
  now += 6 * HOUR;
  await checkFollow(f.id);
  assert.deepEqual(getShareFollow(f.id)!.pending, []);
  assert.equal(events_("follow-candidate").length, 0);

  await resolveCandidate(s.id, "ep1", "accept");
  assert.ok(drive.tree.get(episodeFile(1)));
  assert.equal(drive.tree.get(episodeFile(3)), undefined);
});

test("追更自己把那几集续上了（找到就续上）：订阅留着的候选不再给人看，点到旧按钮只是收起（评审）", async () => {
  single("ep1", 1);
  single("ep2", 2);
  const s = await createSubscription({ mediaType: "tv", tmdbId: 117552, season: 1, taskId: "tt" });
  const posts = [hit("ep1", "繁花 (2023) 第01集 4K", { publishedAt: iso(at(2026, 12, 20, 20)) }), hit("ep2", "繁花 (2023) 第02集 4K", { publishedAt: iso(at(2026, 12, 20, 21)) })];
  hitsByKeyword.set("繁花", posts);
  // 自动补第 1 集那一下没存成：留成候选等人点
  const share = drive.share!;
  const real = share.receive.bind(share);
  let calls = 0;
  share.receive = async (...args) => {
    if (++calls === 2) throw new Error("空间不足");
    return real(...args);
  };
  await checkSubscription(s.id);
  share.receive = real;
  assert.deepEqual(getSubscription(s.id)!.pending.map((p) => p.code), ["ep1"]);
  const f = getShareFollow(getSubscription(s.id)!.result!.followId!)!;
  assert.equal(f.find, "auto");

  // 追更十分钟后自己找：同一个人发的第 1 集，这一季从头要，它自己续上了
  now += 10 * 60_000;
  await checkFollow(f.id);
  assert.ok(drive.tree.get(episodeFile(1)));
  assert.ok(getShareFollow(f.id)!.links.some((l) => l.code === "ep1" && l.via === "search"));
  const view = listSubscriptionSummaries().items.find((x) => x.id === s.id)!;
  assert.deepEqual(view.pending, [], "那一集已经有了：不再说还没存过");
  assert.match(view.recent[0].text, /^入库了：1 个文件/);
  const receives = drive.share!.calls.receive;
  await assert.rejects(resolveCandidate(s.id, "ep1", "accept"), (err: HttpError) => err.status === 400 && /都已经有了/.test(err.message));
  assert.equal(drive.share!.calls.receive, receives, "旧消息上的按钮点了不会再存一份");
  assert.deepEqual(getSubscription(s.id)!.pending, []);
});

test("几条候选连着点：前一条还在转存，后一条排着等它办完，不报「正在找」；追更正在检查时点也是等（评审）", async () => {
  for (const ep of [1, 2, 3, 4]) single(`ep${ep}`, ep);
  const s = await createSubscription({ mediaType: "tv", tmdbId: 117552, season: 1, taskId: "tt", mode: "ask" });
  hitsByKeyword.set(
    "繁花",
    ["ep1", "ep2", "ep3", "ep4"].map((code) => hit(code, `繁花 (2023) ${code}`)),
  );
  await checkSubscription(s.id);
  // Telegram 里四条提示、网页上一排按钮：三条一口气点下去
  const done = await Promise.all(["ep2", "ep1", "ep3"].map((code) => resolveCandidate(s.id, code, "accept")));
  assert.deepEqual(
    done.map((r) => (r.run?.text ?? "").slice(0, 3)),
    ["入库了", "补上了", "补上了"],
  );
  for (const ep of [1, 2, 3]) assert.ok(drive.tree.get(episodeFile(ep)), `第 ${ep} 集`);
  assert.equal(getSubscription(s.id)!.result?.total, 3);
  assert.equal(listShareFollows().length, 1);

  // 追更正在检查（卡在搜索上）的时候点留下的第 4 集：等它查完再补，不让人回头重点
  const f = getShareFollow(getSubscription(s.id)!.result!.followId!)!;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  onSearch = () => gate;
  const checkingFollow = checkFollow(f.id);
  await tick(20);
  const accepting = resolveCandidate(s.id, "ep4", "accept");
  await tick(50);
  assert.equal(drive.tree.get(episodeFile(4)), undefined, "还在等追更查完");
  release();
  onSearch = null;
  await checkingFollow;
  assert.match((await accepting).run?.text ?? "", /^补上了 1 个文件/);
  assert.ok(drive.tree.get(episodeFile(4)));
});

test("自动入库以后正在补集时进程没了：重启不会把已经入库的那一批收回去重来（评审）", async () => {
  single("ep1", 1);
  single("ep2", 2);
  const s = await createSubscription({ mediaType: "tv", tmdbId: 117552, season: 1, taskId: "tt" });
  hitsByKeyword.set("繁花", [hit("ep1", "繁花 (2023) 第01集 4K", { publishedAt: iso(at(2026, 12, 20, 20)) }), hit("ep2", "繁花 (2023) 第02集 4K", { publishedAt: iso(at(2026, 12, 20, 21)) })]);
  const share = drive.share!;
  const real = share.receive.bind(share);
  let calls = 0;
  let midway: { status: string; follows: number; inflight: unknown; recovered: string[] } | null = null;
  share.receive = async (...args) => {
    // 第二次转存就是补集：这时候看库里记成了什么，再照启动时那样收一遍「转存到一半」的
    if (++calls === 2) {
      midway = { status: getSubscription(s.id)!.status, follows: listShareFollows().length, inflight: readKv(KEY.subscribeInflight), recovered: recoverInterruptedSubscriptions() };
    }
    return real(...args);
  };
  await checkSubscription(s.id);
  share.receive = real;
  assert.deepEqual(midway, { status: "done", follows: 1, inflight: {}, recovered: [] }, "补集之前就已经记成入库、划掉了「转存到一半」");
  assert.equal(listShareFollows().length, 1, "追更没被收回");
  const row = getSubscription(s.id)!;
  assert.equal(row.status, "done");
  assert.equal(row.result?.total, 2);
  assert.ok(drive.tree.get(episodeFile(1)) && drive.tree.get(episodeFile(2)));
});

/* ---- 真机（2026-12-28，115 `/lab1228`）抓到的 ---- */

test("落点的目录列表是缓存里的旧样子（115 的目录内容在进程里缓存 5 分钟，转存不清它）：看同名文件绕开缓存，不会再存一份（真机）", async () => {
  single("ep1", 1);
  single("ep2", 2);
  const s = await createSubscription({ mediaType: "tv", tmdbId: 117552, season: 1, taskId: "tt", mode: "ask" });
  hitsByKeyword.set(
    "繁花",
    ["ep1", "ep2"].map((code) => hit(code, `繁花 (2023) ${code}`)),
  );
  await checkSubscription(s.id);
  await resolveCandidate(s.id, "ep2", "accept");

  // 照真机上 115 的脾气给假网盘套一层目录缓存：不带 fresh 的拿到的是上一次列的结果
  const real = drive.listDir.bind(drive);
  const cached = new Map<string, Awaited<ReturnType<typeof real>>>();
  drive.listDir = async (id, signal, opts) => {
    const hitList = opts?.fresh ? undefined : cached.get(id);
    if (hitList) return hitList;
    const list = await real(id, signal, opts);
    cached.set(id, list);
    return list;
  };
  try {
    const season = await drive.resolvePath(SEASON1.slice(1));
    assert.deepEqual((await drive.listDir(season!.id)).map((e) => e.name), ["繁花.2023.S01E02.2160p.WEB-DL.mkv"], "缓存记下的是只有第 2 集的时候");
    // 第 1 集是别的途径刚存进来的（人在分享页手动存的）：追更的快照不知道，缓存里也还没有
    drive.tree.addFile(episodeFile(1), { size: 3 * GB, hash: "h-mine" });
    const receives = drive.share!.calls.receive;
    await assert.rejects(resolveCandidate(s.id, "ep1", "accept"), (err: HttpError) => err.status === 400 && /都已经有了，没有再转存/.test(err.message));
    assert.equal(drive.share!.calls.receive, receives, "落点里已经有同名的：没有再存一份");
    const f = getShareFollow(getSubscription(s.id)!.result!.followId!)!;
    assert.deepEqual(f.known.map((e) => e.path).sort(), ["繁花.2023.S01E01.2160p.WEB-DL.mkv", "繁花.2023.S01E02.2160p.WEB-DL.mkv"], "第 1 集记进快照");
  } finally {
    drive.listDir = real;
  }
});
