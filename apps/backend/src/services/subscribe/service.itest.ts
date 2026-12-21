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
import { setDriveProviderFactory } from "../drive/registry.js";
import { events } from "../events.js";
import type { FilesLandedEvent } from "../events.js";
import { FakeDrive } from "../../test/fake-drive.js";
import type { NotifyEvent } from "../notify.js";
import { __test_resetFollows, checkFollow, createFollow, deleteFollow, setFollowServiceDeps } from "../follow/service.js";
import type { TmdbAirInfo, TmdbDetails, TmdbSearchResult } from "../tmdb.js";
import {
  __test_resetSubscribe,
  checkSubscription,
  createSubscription,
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
