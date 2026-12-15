/**
 * 手机上订一部到入库的一条龙：真轮询、真订阅服务、真通知，Telegram 换成 fake-telegram.ts，网盘是内存假网盘，TMDB 和资源搜索是桩。
 * 每一步的细节在 subscribe.test.ts，这里只看接得上。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/services/telegram/subscribe.itest.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import type { AccountInfo, AppSettings, ResourceHit, TaskDefinition } from "@openstrm/shared";
import { listAccounts, replaceAccounts } from "../../db/repositories/accounts.js";
import { readAppSettings, replaceAppSettings } from "../../db/repositories/settings.js";
import { listShareFollows } from "../../db/repositories/share-follows.js";
import { getSubscription, listSubscriptions, replaceSubscriptions } from "../../db/repositories/subscriptions.js";
import { listTasks, replaceTasks } from "../../db/repositories/tasks.js";
import { DATA_DIR } from "../../paths.js";
import { FakeDrive } from "../../test/fake-drive.js";
import { FakeTelegram, visibleText } from "../../test/fake-telegram.js";
import { setDriveProviderFactory } from "../drive/registry.js";
import { __test_resetFollows, setFollowServiceDeps } from "../follow/service.js";
import { __test_resetSubscribe, setSubscribeServiceDeps, stopSubscribeWatcher } from "../subscribe/service.js";
import type { TmdbAirInfo, TmdbDetails, TmdbSearchResult } from "../tmdb.js";
import { telegramNotify, __test_resetNotify } from "./notify.js";
import { __test_pollingDone, startPolling, stopPolling } from "./polling.js";
import { __test_waitSubscribeJobs } from "./subscribe.js";

const GB = 1024 ** 3;
const account: AccountInfo = { accountType: "115", name: "acc", cookie: "c" };
const movies: TaskDefinition = { id: "tg-movies", account: "acc", accountType: "115", originPath: "movies", targetPath: "tg-subscribe/movies", strmPrefix: "/mnt" };
const shows: TaskDefinition = { id: "tg-tv", account: "acc", accountType: "115", originPath: "tv", targetPath: "tg-subscribe/tv", strmPrefix: "/mnt" };
const LOCAL = path.join(DATA_DIR, "tg-subscribe");

const details = (over: Partial<TmdbDetails> & Pick<TmdbDetails, "id" | "mediaType" | "title" | "year">): TmdbDetails => ({
  originalTitle: over.title, enTitle: "", posterUrl: "", imdbId: "", genreIds: [], countries: [], originalLanguage: "zh", aliases: [], ...over,
});
const air = (over: Partial<TmdbAirInfo>): TmdbAirInfo => ({ status: "", overview: "", releaseDate: "", releases: [], firstAirDate: "", seasons: [], nextEpisode: null, ...over });
const WORKS: Record<string, { details: TmdbDetails; air: TmdbAirInfo }> = {
  "movie:693134": {
    details: details({ id: 693134, mediaType: "movie", title: "沙丘2", originalTitle: "Dune: Part Two", year: "2024" }),
    air: air({ releaseDate: "2024-02-27", releases: [{ country: "US", type: 4, date: "2024-04-16" }] }),
  },
  "tv:117552": {
    details: details({ id: 117552, mediaType: "tv", title: "繁花", year: "2023" }),
    air: air({ firstAirDate: "2023-12-27", seasons: [{ season: 1, name: "第 1 季", airDate: "2023-12-27", episodeCount: 30 }] }),
  },
};
const found = (id: number, mediaType: "movie" | "tv", title: string, year: string): TmdbSearchResult => ({ id, mediaType, title, year, posterUrl: "", overview: "" });
const SEARCH: Record<string, TmdbSearchResult[]> = { 沙丘2: [found(693134, "movie", "沙丘2", "2024"), found(1, "movie", "沙丘", "2021")], 繁花: [found(117552, "tv", "繁花", "2023")] };

const tg = new FakeTelegram();
let baseline: { tasks: TaskDefinition[]; accounts: AccountInfo[]; settings: AppSettings };
let drive: FakeDrive;
let hits: Record<string, ResourceHit[]>;
/** 设了就让搜索等着：把「循环自己在找」和「手动找」错开 */
let gate: Promise<void> | null = null;

const hit = (code: string, title: string): ResourceHit => ({
  key: `115:${code}`, kind: "115", panType: "115", panLabel: "115", url: drive.share!.linkFor(code), title, source: { type: "tg", name: "chan" }, action: "share",
});

async function waitFor(cond: () => boolean, what: string): Promise<void> {
  for (const end = Date.now() + 10_000; !cond(); await new Promise((r) => setTimeout(r, 10))) {
    if (Date.now() > end) throw new Error(`等不到：${what}。机器人最后说的是：${tg.last().text}`);
  }
}
const said = (re: RegExp): boolean => tg.messages.some((m) => m.from === "bot" && re.test(visibleText(m.text) ?? ""));
const screen = (): string => visibleText(tg.last().text)!;

before(async () => {
  await tg.start();
  process.env.TELEGRAM_API_BASE = tg.url;
  baseline = { tasks: listTasks(), accounts: listAccounts(), settings: readAppSettings() };
  replaceAppSettings({
    ...baseline.settings,
    strmExtensions: [".mkv"],
    downloadExtensions: [],
    pansou: { baseUrl: "http://pansou.test" },
    tmdb: { apiKey: "k" },
    telegram: { botToken: "1:LAB", chatId: "42", allowedUsers: [42], allowShareReceive: true },
  });
  replaceAccounts([account]);
  replaceTasks([movies, shows]);
  setSubscribeServiceDeps({
    notify: telegramNotify,
    random: () => 0.5,
    gapMs: 0,
    search: async (keyword) => {
      if (gate) await gate;
      return hits[keyword] ?? [];
    },
    tmdb: () => ({
      details: async (kind, id) => WORKS[`${kind}:${id}`]?.details ?? null,
      airInfo: async (kind, id) => WORKS[`${kind}:${id}`]?.air ?? null,
      search: async (query) => SEARCH[query] ?? [],
    }),
    owned: async () => new Map(),
  });
  setFollowServiceDeps({ notify: async () => {}, random: () => 0.5, gapMs: 0, search: async () => [] });
  assert.equal(await startPolling(), true);
});

beforeEach(async () => {
  await stopSubscribeWatcher();
  await __test_resetFollows();
  __test_resetSubscribe();
  __test_resetNotify();
  replaceSubscriptions([]);
  fs.rmSync(LOCAL, { recursive: true, force: true });
  tg.messages.length = 0;
  gate = null;
  drive = new FakeDrive("115", account, { share: true, withHash: true });
  drive.share!.frozen = true;
  drive.tree.addDir("/movies");
  drive.tree.addDir("/tv");
  drive.share!.define("dune", { title: "沙丘2 (2024) 4K", password: "8023", ownerId: "u1" }).addFile("/沙丘2.Dune.Part.Two.2024.2160p.WEB-DL.mkv", { size: 18 * GB, hash: "h1" });
  const show = drive.share!.define("show", { title: "繁花 4K", ownerId: "u3" });
  show.addFile("/繁花 (2023)/繁花.S01E01.2160p.mkv", { size: 3 * GB, hash: "h3" });
  show.addFile("/繁花 (2023)/繁花.S01E02.2160p.mkv", { size: 3 * GB, hash: "h4" });
  setDriveProviderFactory((a) => (a.name === "acc" ? drive : null));
  hits = { 沙丘2: [hit("dune", "沙丘2 (2024) 4K")], 繁花: [hit("show", "繁花 (2023) 4K")] };
});

after(async () => {
  stopPolling();
  await __test_pollingDone();
  await stopSubscribeWatcher();
  await __test_waitSubscribeJobs();
  await __test_resetFollows();
  __test_resetSubscribe();
  setSubscribeServiceDeps(null);
  setFollowServiceDeps(null);
  setDriveProviderFactory(null);
  delete process.env.TELEGRAM_API_BASE;
  await tg.stop();
  replaceSubscriptions([]);
  replaceTasks(baseline.tasks);
  replaceAccounts(baseline.accounts);
  replaceAppSettings(baseline.settings);
  fs.rmSync(LOCAL, { recursive: true, force: true });
});

test("电影、先问我：订上 → 自己找到、发通知 → 点「转存」入库；机器人的消息 Telegram 都收", async () => {
  assert.ok(tg.commands.some((c) => c.command === "sub"), "命令菜单里有它");
  await tg.say("/sub 沙丘2");
  assert.match(screen(), /📌 沙丘2 \(2024\)[\s\S]*上线：2024-04-16，订了就开始找\nTMDB 上的数字版（流媒体）日期\n存到：movies\/沙丘2 \(2024\)/);
  await tg.tap("改成先问我");
  await tg.tap("✅ 订阅");
  const [s] = listSubscriptions();
  assert.deepEqual([s.tmdbId, s.mode, s.taskId, s.airFrom], [693134, "ask", "tg-movies", "2024-04-16"]);

  await waitFor(() => said(/订阅：找到一条，等你确认/), "找到了的通知");
  await tg.say("/sub");
  assert.match(screen(), /1\. 沙丘2\n\s+找到 1 条，等你确认/);
  await tg.tap("1");
  assert.match(screen(), /等你确认的：\n1\. 沙丘2 \(2024\) 4K（chan）\n\s+1 个文件 · 18\.0 GB · 2160p/);
  await tg.tap("✅ 存第 1 条");
  assert.equal(getSubscription(s.id)!.status, "done");
  assert.ok(drive.tree.nodes.has("/movies/沙丘2 (2024)/沙丘2.Dune.Part.Two.2024.2160p.WEB-DL.mkv"), "转存进去了");
  assert.ok(fs.existsSync(path.join(LOCAL, "movies/沙丘2 (2024)/沙丘2.Dune.Part.Two.2024.2160p.WEB-DL.strm")));
  assert.ok(said(/✅ 订阅「沙丘2」/));
  assert.deepEqual(tg.rejected, []);
});

test("剧集、自动：订上就自己存好、转成追更；停了的通知点开能继续", async () => {
  await tg.say("/sub 繁花");
  assert.match(screen(), /📌 繁花 第 1 季 \(2023\)/);
  await tg.tap("✅ 订阅");
  await waitFor(() => said(/订阅入库了\n繁花 第 1 季/), "入库了的通知");
  const [s] = listSubscriptions();
  assert.equal(s.status, "done");
  assert.equal(listShareFollows().length, 1);
  assert.equal(drive.share!.calls.receive, 1);
  await tg.say("/sub");
  assert.match(screen(), /没有在等的订阅[\s\S]*入库了的 1 条/);

  // 太久没找到、自己停了的
  hits = {};
  await tg.say("/sub 沙丘2");
  await tg.tap("✅ 订阅");
  await stopSubscribeWatcher();
  const dune = listSubscriptions().find((x) => x.mediaType === "movie")!;
  // 建立时间只有新插的才认：先清掉再放回去
  replaceSubscriptions([]);
  replaceSubscriptions([{ ...dune, enabled: false, createdAt: Math.floor(Date.now() / 1000) - 70 * 86_400 }]);
  await telegramNotify({ type: "subscribe-timeout", id: dune.id, name: "沙丘2", days: 60 });
  await tg.tap("📌 打开这条订阅");
  assert.match(screen(), /过了 60 天还没找到，自动停了/);
  await tg.tap("▶ 继续找");
  assert.equal(getSubscription(dune.id)!.enabled, true);
  assert.deepEqual(tg.rejected, []);
});

test("正在找的时候点「现在找一次」、点旧按钮都不出错；群里别人的聊天看不到", async () => {
  let open!: () => void;
  gate = new Promise<void>((resolve) => (open = resolve));
  await tg.say("/sub 沙丘2");
  await tg.tap("✅ 订阅");
  const [s] = listSubscriptions();
  await waitFor(() => getSubscription(s.id)!.status === "checking", "循环自己在找");
  await tg.tap("📌 打开这条订阅");
  assert.match(screen(), /正在找/);
  assert.deepEqual(await tg.press(`sbx:${s.id}:chk`, tg.last().id, { user: { id: 42, is_bot: false, first_name: "a" }, chat: { id: 42, type: "private" } }), { text: "正在找，过一会儿再看", alert: false });
  await tg.tap("⏸ 暂停");
  open();
  await stopSubscribeWatcher();
  assert.equal(getSubscription(s.id)!.status, "idle");
  assert.equal(getSubscription(s.id)!.enabled, false);
  assert.equal(drive.share!.calls.receive, 0, "找的时候暂停了，找到也不存");

  await tg.say("/sub", { user: 42, chat: -5 });
  assert.equal(tg.messages.filter((m) => m.chatId === "-5" && m.from === "bot").length, 0);
  assert.deepEqual(tg.rejected, []);
});
