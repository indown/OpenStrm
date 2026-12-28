/**
 * 订阅的 Telegram 入口：订一部、管已有的、从搜索结果过去。服务都是桩，只验证「谁能做什么、调了什么、卡片上写了什么」；
 * 发出去的每一条都按 Telegram 的规矩过一遍（fake-telegram.ts 的 checkMessage）。
 * 真服务、真轮询的一条龙在 subscribe.itest.ts。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/services/telegram/subscribe.test.ts
 */
import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import type { AppSettings, SubscribePrepare, SubscriptionCandidate, SubscriptionSummary, TaskDefinition } from "@openstrm/shared";
import { HttpError } from "../../lib/http-error.js";
import { checkMessage, visibleText } from "../../test/fake-telegram.js";
import type { SettledResult } from "../pansou/search.js";
import type { CreateSubscriptionInput, WorkCandidate } from "../subscribe/service.js";
import type { BotLike, InlineKeyboard, TelegramUpdate } from "./bot.js";
import { __test_waitSearches, handleUpdate, setCommandDeps, type CommandDeps } from "./commands.js";
import { __test_clearPending } from "./session.js";
import { __test_waitSubscribeJobs } from "./subscribe.js";

/* ------------------------------- 聊天 ------------------------------- */

interface Shown {
  text: string;
  buttons: InlineKeyboard;
  edited: boolean;
}
let shown: Shown[] = [];
let answered: Array<{ text: string; alert: boolean }> = [];
const keep = (text: string, buttons: InlineKeyboard | undefined, edited: boolean) => {
  assert.equal(checkMessage(text, buttons), null, text);
  shown.push({ text: visibleText(text)!, buttons: buttons ?? [], edited });
};
const bot: BotLike = {
  async sendMessage(_chat, text, opts) {
    keep(text, opts?.buttons, false);
    return { ok: true, result: { message_id: 1 } };
  },
  async editMessage(_chat, _id, text, buttons) {
    keep(text, buttons, true);
    return { ok: true };
  },
  async answerCallback(_id, text, opts) {
    answered.push({ text: text ?? "", alert: opts?.alert === true });
    return { ok: true };
  },
};
const last = (): Shown => shown.at(-1)!;
const labels = (): string[] => last().buttons.flat().map((b) => b.text);

const chatOf = (user: number, chat?: number) => ({ id: chat ?? user, type: chat !== undefined && chat < 0 ? "supergroup" : "private" });
const say = (text: string, user = 42, chat?: number): Promise<void> =>
  handleUpdate(bot, { update_id: 1, message: { message_id: 9, from: { id: user, is_bot: false, first_name: "A" }, chat: chatOf(user, chat), date: 0, text } } as TelegramUpdate);
const press = (data: string, user = 42, chat?: number): Promise<void> =>
  handleUpdate(bot, { update_id: 2, callback_query: { id: "q", from: { id: user, is_bot: false, first_name: "A" }, message: { message_id: 10, chat: chatOf(user, chat), date: 0 }, data } });
const dataOf = (label: string, at = last()): string => {
  const all = at.buttons.flat();
  const hit = all.find((b) => b.text === label) ?? all.find((b) => b.text.includes(label));
  assert.ok(hit, `没有「${label}」：${all.map((b) => b.text).join(" | ")}`);
  return hit.callback_data;
};
const tap = (label: string, user = 42): Promise<void> => press(dataOf(label), user);

/* ------------------------------- 服务的桩 ------------------------------- */

const day = (offset: number): string => {
  const d = new Date(Date.now() + offset * 86_400_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const task = (id: string, originPath: string, over: Partial<TaskDefinition> = {}): TaskDefinition => ({ id, account: "115", accountType: "115", originPath, targetPath: originPath, strmPrefix: "/mnt", ...over });

let settings: AppSettings;
let tasks: TaskDefinition[];
let tmdbOn: boolean;
let tmdbError: Error | null;
let searchOn: boolean;
let works: Record<string, WorkCandidate[]>;
let preps: Record<string, SubscribePrepare>;
let subs: SubscriptionSummary[];
let calls: Array<[string, unknown]>;
let createError: Error | null;
let checkResult: (id: string) => Promise<{ subscription: SubscriptionSummary; run: { at: number; text: string } | null }>;
let hits: SettledResult;

const prep = (over: Partial<SubscribePrepare> & Pick<SubscribePrepare, "mediaType" | "tmdbId" | "title" | "year">): SubscribePrepare => ({
  originalTitle: over.title, posterUrl: "", overview: "", status: "", seasons: [], theatrical: "", digital: "", nextEpisode: null, defaultSeason: 0, owned: [], follows: [], existing: [], fallback: null, ...over,
});
const season = (n: number, airDate: string) => ({ season: n, name: "", airDate, episodeCount: 10 });

const sub = (over: Partial<SubscriptionSummary> & Pick<SubscriptionSummary, "id">): SubscriptionSummary => ({
  mediaType: "movie", tmdbId: 1, season: 0, title: "沙丘3", originalTitle: "Dune: Part Three", year: "2026", posterUrl: "", keyword: "", airFrom: "", airTo: "",
  taskId: "m", subPath: "", mode: "auto", organize: null, followId: "", fallback: true, enabled: true, status: "idle", lastError: "", errorStreak: 0, lastCheckedAt: null, nextCheckAt: 0,
  resumedAt: null, missingNotified: false, pending: [], result: null, recent: [], createdAt: 1, updatedAt: 1, examinedCount: 0, phase: "warm", intervalMinutes: 360, dueAt: 0, startAt: 0,
  fallbackPlan: null, fallbackOff: "unset", ...over,
});
const candidate = (code: string, over: Partial<SubscriptionCandidate> = {}): SubscriptionCandidate => ({
  code, password: "8023", url: `https://115.com/s/${code}?password=8023`, title: `帖子 <${code}>`, shareTitle: "", source: "频道", files: ["a.mkv"], total: 10, bytes: 90 * 1024 ** 3,
  resolution: "2160p", evidence: "片名和年份都对得上", strong: true, at: 1, ...over,
});
/** 真的订阅 id 是 uuid：按钮数据放不放得下要按它算 */
const ID = "3f0c9a52-7c1e-4f5e-9a53-2f4b8d0e6a11";

const deps: Partial<CommandDeps> = {
  settings: () => settings,
  listTasks: () => tasks,
  accounts: () => [
    { name: "115", kind: "115", share: true },
    { name: "夸克", kind: "quark", share: true },
    { name: "ol", kind: "openlist", share: false },
  ],
  listSubdirs: async (t, segments) => {
    if (t.originPath === "还没建") throw new Error("目录不存在：还没建");
    return segments.length === 0 ? ["剧集", "电影"] : [];
  },
  resourceSearchConfigured: () => searchOn,
  searchResources: async () => hits,
  searchLibrary: () => ({ hits: [], total: 0, expired: 0, indexing: 0 }),
  libraryHasSources: () => false,
  tmdbConfigured: () => tmdbOn,
  searchWorks: async (query, year) => {
    calls.push(["searchWorks", year ? [query, year] : query]);
    if (tmdbError) throw tmdbError;
    return works[year ? `${query}/${year}` : query] ?? [];
  },
  prepareSubscribe: async (mediaType, tmdbId) => preps[`${mediaType}:${tmdbId}`],
  listSubscriptions: () => subs,
  createSubscription: async (input) => {
    calls.push(["create", input]);
    if (createError) throw createError;
    const p = preps[`${input.mediaType}:${input.tmdbId}`];
    const waiting = Boolean(input.airFrom && input.airFrom > day(1));
    const s = sub({ id: ID, mediaType: input.mediaType, tmdbId: input.tmdbId, season: input.season ?? 0, title: p.title, year: p.year, airFrom: input.airFrom ?? "", airTo: input.airTo ?? "", mode: input.mode ?? "auto", taskId: input.taskId, phase: waiting ? "waiting" : "warm", startAt: waiting ? new Date(`${input.airFrom}T00:00:00`).getTime() - 6 * 3600_000 : 0 });
    subs = [...subs, s];
    return s;
  },
  updateSubscription: (id, input) => {
    calls.push(["update", [id, input]]);
    subs = subs.map((s) => (s.id === id ? { ...s, ...(input as Partial<SubscriptionSummary>) } : s));
    return subs.find((s) => s.id === id)!;
  },
  removeSubscription: (id) => {
    calls.push(["remove", id]);
    subs = subs.filter((s) => s.id !== id);
  },
  checkSubscription: (id) => (calls.push(["check", id]), checkResult(id)),
  resolveSubscribeCandidate: async (id, code, action) => {
    calls.push(["pick", [id, code, action]]);
    if (code === "busy") return { ok: false, name: "沙丘3", message: "正在找，稍后再试", busy: true };
    return { ok: action === "reject" || code === "good", name: "沙丘3", message: action === "reject" ? "好，这条不再提了" : code === "good" ? "入库了" : "这条分享现在不合格了，已经收起", left: leftAfterPick };
  },
};
/** 点完一条候选以后，这条订阅还等着人点的有几条 */
let leftAfterPick = 0;
const called = (name: string): unknown[] => calls.filter(([n]) => n === name).map(([, args]) => args);

const DUNE3: WorkCandidate = { mediaType: "movie", tmdbId: 1170608, title: "沙丘3", originalTitle: "Dune: Part Three", year: "2026" };
const DUNE2: WorkCandidate = { mediaType: "movie", tmdbId: 693134, title: "沙丘2", originalTitle: "Dune: Part Two", year: "2024" };
const SILO: WorkCandidate = { mediaType: "tv", tmdbId: 125988, title: "末日地堡", originalTitle: "Silo", year: "2023" };
const JOY: WorkCandidate = { mediaType: "tv", tmdbId: 94427, title: "庆余年", originalTitle: "庆余年", year: "2019" };

beforeEach(() => {
  settings = { telegram: { botToken: "t", chatId: "42", allowedUsers: [42, 43], allowShareReceive: true } };
  tasks = [task("m", "movies"), task("t", "tv"), task("o", "ol/movies", { account: "ol", accountType: "openlist" })];
  tmdbOn = true;
  tmdbError = null;
  searchOn = true;
  works = { 沙丘3: [DUNE3, DUNE2], 沙丘: [{ ...DUNE3, tmdbId: 841, title: "沙丘", year: "1984" }, { ...DUNE3, tmdbId: 438631, title: "沙丘", year: "2021" }], 末日地堡: [{ ...DUNE3, tmdbId: 7, title: "末日地堡特辑", year: "2024" }, SILO], 庆余年: [JOY] };
  preps = {
    "movie:1170608": prep({ ...DUNE3, originalTitle: "Dune: Part Three", theatrical: day(-1) }),
    "movie:841": prep({ ...DUNE3, tmdbId: 841, title: "沙丘", year: "1984" }),
    "movie:438631": prep({ ...DUNE3, tmdbId: 438631, title: "沙丘", year: "2021" }),
    "tv:125988": prep({ ...SILO, originalTitle: "Silo", defaultSeason: 4, seasons: [season(1, "2023-05-05"), season(2, "2024-11-15"), season(3, "2026-07-03"), season(4, day(200))] }),
    "tv:94427": prep({ ...JOY, defaultSeason: 3, seasons: [season(1, "2019-11-26"), season(2, "2024-05-16"), season(3, "")] }),
  };
  subs = [];
  calls = [];
  createError = null;
  checkResult = async (id) => ({ subscription: subs.find((s) => s.id === id)!, run: null });
  hits = { keyword: "", complete: true, counts: {}, items: [] };
  shown = [];
  answered = [];
  __test_clearPending();
  setCommandDeps(deps);
});
after(() => setCommandDeps(null));

/* ------------------------------- 订一部 ------------------------------- */

test("名字整个对上的只有一部：直接出卡片，点一下就订上", async () => {
  await say("/sub 沙丘3");
  const card = last();
  assert.match(card.text, /📌 沙丘3 \(2026\)\n电影 · Dune: Part Three/);
  assert.match(card.text, /上线：没填，订了就开始找\nTMDB 上只有院线日期（\d{4}-\d\d-\d\d），流媒体哪天上还没有；知道的话点「上线时间」填/);
  assert.match(card.text, /存到：movies\/沙丘3 \(2026\)\n找到以后：把握大的自动存，拿不准的先问你/);
  assert.doesNotMatch(card.text, /⚠️|追更/);
  assert.deepEqual(labels(), ["✅ 订阅", "📅 上线时间", "📁 存到哪", "🙋 改成先问我", "↩️ 不是这部", "取消"]);

  const ok = dataOf("✅ 订阅");
  await press(ok);
  assert.deepEqual(called("create"), [{ mediaType: "movie", tmdbId: 1170608, airFrom: "", airTo: "", taskId: "m", subPath: "", mode: "auto", followId: "" }]);
  assert.match(last().text, /✅ 订上了：沙丘3\n马上开始找，要两三分钟。\n找到了发消息告诉你。/);
  assert.equal(dataOf("打开这条订阅"), `sub:${ID}`);

  await press(ok);
  assert.equal(called("create").length, 1, "连点两下只订一次");
  assert.deepEqual(answered.at(-1), { text: "已过期，重新发一次 /sub 片名", alert: true });
});

test("有几部的先问是哪一部，选错了能回去；书名号去掉", async () => {
  await say("/sub 《沙丘》");
  assert.deepEqual(called("searchWorks"), ["沙丘"]);
  assert.match(last().text, /「沙丘」在 TMDB 上有几部/);
  assert.deepEqual(labels(), ["🎬 沙丘 (1984)", "🎬 沙丘 (2021)", "取消"]);
  await tap("1984");
  assert.match(last().text, /沙丘 \(1984\)/);
  await tap("不是这部");
  await tap("2021");
  assert.match(last().text, /沙丘 \(2021\)/);
  await tap("✅ 订阅");
  assert.equal((called("create")[0] as CreateSubscriptionInput).tmdbId, 438631);
});

test("按原名搜：只有一部的原名对得上就是它；另有一部正好叫这个名字的，列出来让人选，带上原名", async () => {
  works["dune part three"] = [{ ...DUNE3, tmdbId: 9, title: "沙丘3 制作特辑", originalTitle: "The Making of Dune: Part Three" }, DUNE3];
  await say("/sub dune part three");
  assert.match(last().text, /📌 沙丘3 \(2026\)/);

  works["Silo"] = [{ ...SILO, tmdbId: 70000, title: "Silo", year: "2017" }, SILO];
  await say("/sub Silo S03");
  assert.deepEqual(labels(), ["📺 Silo (2017)", "📺 末日地堡 · Silo (2023)", "取消"]);
  await tap("末日地堡");
  assert.match(last().text, /📌 末日地堡 第 3 季/);
});

test("剧集：写了季的只要剧集、直接选到那一季；换季日期跟着换；没写季用在播 / 没播的那一季", async () => {
  const plain = works["末日地堡"];
  works["末日地堡"] = [{ ...DUNE3, tmdbId: 7, title: "末日地堡", year: "2024" }, SILO];
  await say("/sub 末日地堡 第三季");
  works["末日地堡"] = plain;
  assert.match(last().text, /📌 末日地堡 第 3 季 \(2023\)\n剧集 · Silo/, "同名的电影不算");
  assert.match(last().text, /上线：2026-07-03，订了就开始找\nTMDB 上第 3 季的首播日/);
  assert.match(last().text, /存到：tv\/末日地堡 \(2023\)\/Season 3/);
  assert.match(last().text, /转成追更，接着追新集/);

  await tap("换一季");
  assert.deepEqual(labels().map((l) => l.replace(/ · .*/, "")), ["第 4 季", "✓ 第 3 季", "第 2 季", "第 1 季", "↩️ 返回"]);
  await tap("第 4 季");
  assert.match(last().text, new RegExp(`末日地堡 第 4 季[\\s\\S]*上线：${day(200)}，${day(199)} 18:00 开始找`));
  await tap("✅ 订阅");
  assert.deepEqual(called("create"), [{ mediaType: "tv", tmdbId: 125988, season: 4, airFrom: day(200), airTo: day(200), taskId: "t", subPath: "", mode: "auto", followId: "" }]);
  assert.match(last().text, new RegExp(`✅ 订上了：末日地堡 第 4 季\\n${day(199)} 18:00 开始找，不用管它。`));

  subs = [];
  await say("/sub 末日地堡");
  assert.match(last().text, /第 4 季/);
  await say("/sub 末日地堡 第九季");
  assert.match(last().text, /第 4 季[\s\S]*⚠️ TMDB 上还没有第 9 季，先按第 4 季填的/);
  await tap("换一季");
  await tap("第 2 季");
  assert.doesNotMatch(last().text, /还没有第 9 季/, "自己选过就不用再说");
});

test("整句搜不到时再试：末尾的年份、末尾的数字当季；能整句搜到的不拆", async () => {
  // TMDB 按年份找会带上那年重映的老片：名字和年份都对上的才算
  works["沙丘/2021"] = [...works["沙丘"]];
  await say("/sub 沙丘 2021");
  assert.deepEqual(called("searchWorks"), ["沙丘 2021", ["沙丘", "2021"]]);
  assert.match(last().text, /📌 沙丘 \(2021\)/);

  // 整句搜出来的都不叫这个名字：也再按年份找一遍；按年份也没有的用整句搜到的
  calls = [];
  works["沙丘 2021"] = [{ ...DUNE3, tmdbId: 5, title: "沙丘漫谈", originalTitle: "" }, { ...DUNE3, tmdbId: 6, title: "沙丘幕后", originalTitle: "" }];
  await say("/sub 沙丘 2021");
  assert.match(last().text, /📌 沙丘 \(2021\)/);
  delete works["沙丘/2021"];
  await say("/sub 沙丘 2021");
  assert.deepEqual(labels(), ["🎬 沙丘漫谈 (2026)", "🎬 沙丘幕后 (2026)", "取消"]);

  // 末尾的数字只是猜，整句搜到了就不拆：《流浪地球3》不能变成某部剧的第 3 季
  calls = [];
  works["流浪地球3"] = [{ ...DUNE3, tmdbId: 7, title: "流浪地球3（上）", originalTitle: "" }, { ...DUNE3, tmdbId: 8, title: "流浪地球3（下）", originalTitle: "" }];
  works["流浪地球"] = [{ ...SILO, title: "流浪地球" }];
  await say("/sub 流浪地球3");
  assert.deepEqual(called("searchWorks"), ["流浪地球3"]);
  assert.deepEqual(labels(), ["🎬 流浪地球3（上） (2026)", "🎬 流浪地球3（下） (2026)", "取消"]);

  calls = [];
  await say("/sub 庆余年3");
  assert.deepEqual(called("searchWorks"), ["庆余年3", "庆余年"]);
  assert.match(last().text, /庆余年 第 3 季/);

  calls = [];
  works["银翼杀手2049"] = [{ ...DUNE3, title: "银翼杀手2049", year: "2017" }];
  await say("/sub 银翼杀手2049");
  assert.deepEqual(called("searchWorks"), ["银翼杀手2049"]);

  // 片名里有一段长得像季的：拆开搜不到就拿原样的搜，电影也算
  calls = [];
  works["S1m0ne"] = [{ mediaType: "movie", tmdbId: 9296, title: "西蒙妮", originalTitle: "S1m0ne", year: "2002" }];
  preps["movie:9296"] = prep(works["S1m0ne"][0]);
  await say("/sub S1m0ne");
  assert.deepEqual(called("searchWorks"), ["m0ne", "S1m0ne"]);
  assert.match(last().text, /📌 西蒙妮 \(2002\)/);

  // 找到一长串的：名字对得上的排在前面，别被挤出去
  works["怪物"] = [...Array.from({ length: 12 }, (_, i) => ({ ...DUNE3, tmdbId: 100 + i, title: `怪物 ${i}`, originalTitle: "" })), { ...DUNE3, title: "怪物" }, { ...SILO, title: "怪物" }];
  await say("/sub 怪物");
  assert.deepEqual(labels().slice(0, 3), ["🎬 怪物 (2026)", "📺 怪物 (2023)", "🎬 怪物 0 (2026)"]);
  assert.equal(labels().length, 11);

  await say("/sub 没有这部");
  assert.match(last().text, /TMDB 上没搜到「没有这部」：换个写法再试/);
});

test("上线时间：日历上点一天、整个月、一段、不知道", async () => {
  const month = day(200).slice(0, 7);
  await say("/sub 末日地堡");
  await tap("上线时间");
  assert.match(last().text, new RegExp(`📅 末日地堡 第 4 季 哪天上线？（现在填的是 ${day(200)}）\\n点上线那天。只知道大概的，点「整个 ${Number(month.slice(5))} 月」`));
  assert.ok(labels().includes(`[${Number(day(200).slice(8))}]`), "停在填着的那个月、那天标出来");

  await tap("▶");
  await tap("整个");
  assert.match(last().text, /上线：\d{4}-\d\d-01 ~ \d{4}-\d\d-\d\d 之间，\d{4}-\d\d-\d\d 18:00 开始找\n存到/, "自己点的日期，下面不再说是 TMDB 的");

  await tap("上线时间");
  await tap("选一段时间");
  assert.match(last().text, /先点最早的那一天/);
  await tap("10");
  assert.match(last().text, /最早 \d{4}-\d\d-10，再点最晚的那一天/);
  await tap("▶");
  await tap("5");
  assert.match(last().text, /上线：\d{4}-\d\d-10 ~ \d{4}-\d\d-05 之间/);

  await tap("上线时间");
  await tap("不知道");
  assert.match(last().text, /上线：没填，订了就开始找\n存到/);

  await tap("上线时间");
  const before = last().text;
  await press(dataOf("↩️ 返回"));
  assert.notEqual(last().text, before);
  await tap("✅ 订阅");
  const { airFrom, airTo } = called("create")[0] as CreateSubscriptionInput;
  assert.deepEqual([airFrom, airTo], ["", ""]);
});

test("存到哪：选任务、进子文件夹；选完回到卡片，「不换了」也回到卡片", async () => {
  await say("/sub 末日地堡");
  await tap("存到哪");
  assert.deepEqual(labels(), ["📁 movies", "📁 tv", "↩️ 返回"], "OpenList 的账号存不了分享，不列");
  await tap("📁 movies");
  assert.match(last().text, /📌 订阅 末日地堡\n存到：movies/);
  await tap("剧集");
  await tap("就存这里");
  assert.match(last().text, /存到：movies\/剧集\/末日地堡 \(2023\)\/Season 4/);
  assert.equal(called("create").length, 0, "选目录只是填一项，还没订");

  await tap("存到哪");
  await tap("📁 tv");
  await tap("不换了");
  assert.match(last().text, /存到：movies\/剧集\//);
  await tap("✅ 订阅");
  const input = called("create")[0] as CreateSubscriptionInput;
  assert.deepEqual([input.taskId, input.subPath], ["m", "剧集"]);
});

test("任务多的分页，后面的也选得到", async () => {
  tasks = Array.from({ length: 23 }, (_, i) => task(`t${i}`, `库${i}`));
  await say("/sub 沙丘3");
  await tap("存到哪");
  assert.equal(labels().filter((l) => l.startsWith("📁")).length, 10);
  assert.match(last().text, /第 1\/3 页/);
  await tap("下一页");
  await tap("下一页");
  assert.deepEqual(labels(), ["📁 库20", "📁 库21", "📁 库22", "⬅️ 上一页", "↩️ 返回"]);
  await tap("库22");
  await tap("就存这里");
  assert.match(last().text, /存到：库22\//);
});

test("任务的目录读不到（还没建、账号一时连不上）也能选：到时候会自己建", async () => {
  tasks = [...tasks, task("n", "还没建")];
  await say("/sub 沙丘3");
  await tap("存到哪");
  await tap("还没建");
  assert.match(last().text, /存到：还没建\/沙丘3 \(2026\)[\s\S]*⚠️ 没读到子文件夹（目录不存在：还没建），先按放在任务目录下填的/);
  await tap("存到哪");
  await tap("movies");
  await tap("就存这里");
  assert.doesNotMatch(last().text, /没读到/);
  await tap("✅ 订阅");
  assert.equal((called("create")[0] as CreateSubscriptionInput).taskId, "m");
});

test("两家网盘都有任务：写明只找哪一家的，换任务跟着变；只有一家的不啰嗦", async () => {
  await say("/sub 沙丘3");
  assert.doesNotMatch(last().text, /只找/);
  tasks = [...tasks, task("q", "影视", { account: "夸克", accountType: "quark" })];
  await say("/sub 沙丘3");
  assert.match(last().text, /存到：movies\/沙丘3 \(2026\)\n只找 ?115.*的分享：跟着存到的任务走/);
  await tap("存到哪");
  assert.match(last().text, /任务是哪家网盘的，就只找哪家的分享/);
  assert.deepEqual(labels(), ["📁 115 · movies", "📁 115 · tv", "📁 夸克 · 影视", "↩️ 返回"]);
  await tap("影视");
  await tap("就存这里");
  assert.match(last().text, /存到：影视\/沙丘3 \(2026\)\n只找 ?夸克.*的分享/);
});

test("设置里配了备用网盘：卡片写明找不到时换哪家、存进哪；选了同一家的任务、配的任务用不了，各有说法", async () => {
  tasks = [...tasks, task("q", "影视", { account: "夸克", accountType: "quark" })];
  preps["movie:1170608"].fallback = { taskId: "q", kind: "quark", originPath: "影视", subPath: "电影", afterHours: 24 };
  await say("/sub 沙丘3");
  assert.match(last().text, /存到：movies\/沙丘3 \(2026\)\n115 网盘上找不到时：上线 1 天后还没有能存的，也去夸克网盘找，存进 影视\/电影\/沙丘3 \(2026\)\n找到以后/);
  assert.doesNotMatch(last().text, /只找/, "会换的就不说「只找」");
  await tap("存到哪");
  assert.match(last().text, /就先找哪家的分享；找不到时按设置页「订阅」里配的换另一家/);
  await tap("影视");
  await tap("就存这里");
  assert.match(last().text, /存到：影视\/沙丘3 \(2026\)\n只找 ?夸克.*的分享/, "选了和备用同一家的任务：不换，照旧说只找哪家");

  preps["movie:1170608"].fallback = { taskId: "gone", kind: null, originPath: "", subPath: "", afterHours: 24, problem: "任务不存在：gone" };
  await say("/sub 沙丘3");
  assert.match(last().text, /⚠️ 设置里配的备用任务用不了：任务不存在：gone/);
});

test("默认存到上次订同一类时的地方", async () => {
  subs = [sub({ id: "a", mediaType: "tv", tmdbId: 5, season: 1, taskId: "m", subPath: "剧集", status: "done", createdAt: 9 })];
  await say("/sub 末日地堡");
  assert.match(last().text, /存到：movies\/剧集\/末日地堡/);
});

test("这部剧已经有 115 的追更：默认续上，能改成另建；换到没有它的任务就不续了", async () => {
  preps["tv:125988"].follows = [{ id: "f1", name: "末日地堡 <S3>", taskId: "t", frozen: true, enabled: true, status: "idle" }];
  await say("/sub 末日地堡");
  assert.match(last().text, /存到：续到追更「末日地堡 <S3>」，跟着它原来的位置，只存它没见过的/);
  assert.doesNotMatch(last().text, /转成追更/);
  await tap("不续那条追更");
  assert.match(last().text, /存到：tv\/末日地堡 \(2023\)\/Season 4/);
  await tap("续到追更");
  await tap("✅ 订阅");
  assert.equal((called("create")[0] as CreateSubscriptionInput).followId, "f1");

  // 说了不续，再在同一个任务里挑目录：别又给改回去（续上的不看选的目录）
  subs = [];
  await say("/sub 末日地堡");
  await tap("不续那条追更");
  await tap("存到哪");
  await tap("📁 tv");
  await tap("剧集");
  await tap("就存这里");
  assert.match(last().text, /存到：tv\/剧集\/末日地堡 \(2023\)\/Season 4/);

  await say("/sub 末日地堡");
  await tap("存到哪");
  await tap("📁 movies");
  await tap("就存这里");
  assert.ok(!labels().some((l) => l.includes("追更")));
  await tap("✅ 订阅");
  assert.equal((called("create")[1] as CreateSubscriptionInput).followId, "");
});

test("要留意的写在卡片上：本地已经有了、夸克在追、没配资源搜索；说法跟着先问 / 自动变", async () => {
  searchOn = false;
  preps["movie:1170608"].owned = [{ taskId: "m", taskLabel: "movies", path: "沙丘3 (2026)", seasons: [] }] as unknown as SubscribePrepare["owned"];
  await say("/sub 沙丘3");
  assert.match(last().text, /⚠️ 本地已经有了，把握大的到时候不会再存（沙丘3 \(2026\)）/);
  assert.match(last().text, /⚠️ 还没配资源搜索，订得上，但不会去找/);
  await tap("改成先问我");
  assert.match(last().text, /找到以后：一律先问你，你点了才存[\s\S]*⚠️ 本地已经有了。找到了照样会先问，点头就会再存一份/);
  await tap("✅ 订阅");
  assert.equal((called("create")[0] as CreateSubscriptionInput).mode, "ask");
  assert.match(last().text, /还没配资源搜索，暂时不会去找/);

  preps["tv:125988"].follows = [{ id: "q1", name: "末日地堡", taskId: "t", frozen: false, enabled: true, status: "idle" }];
  await say("/sub 末日地堡");
  assert.match(last().text, /⚠️ 这部剧已经在追了（「末日地堡」），它的分享自己会更新/);
});

test("已经订了的：不给「订阅」，给打开那一条；另一季照样能订", async () => {
  subs = [sub({ id: ID, mediaType: "tv", tmdbId: 125988, season: 4, title: "末日地堡", taskId: "t" })];
  await say("/sub 末日地堡");
  assert.match(last().text, /⚠️ 第 4 季已经订了/);
  assert.ok(!labels().includes("✅ 订阅"));
  assert.equal(dataOf("打开已经订的那条"), `sub:${ID}`);
  await tap("换一季");
  await tap("第 3 季");
  assert.ok(labels().includes("✅ 订阅"));
});

test("订不了的说清楚为什么：开关没开、没配 TMDB、没有能存的任务、TMDB 连不上、没给片名", async () => {
  settings.telegram!.allowShareReceive = false;
  await say("/sub 沙丘3");
  assert.match(last().text, /要先到 OpenStrm 的 Telegram 页打开「允许转存分享」/);
  settings.telegram!.allowShareReceive = true;

  tmdbOn = false;
  await say("/subscribe 沙丘3");
  assert.match(last().text, /订阅要先配 TMDB/);
  tmdbOn = true;

  const all = tasks;
  tasks = [all[2], task("half", "x", { strmPrefix: "" })];
  await say("/sub 沙丘3");
  assert.match(last().text, /没有 115 \/ 夸克账号的任务/, "OpenList 的、没填 strm 前缀的都存不了");
  tasks = all;

  tmdbError = new Error("TMDB 没有回应：timeout <html>");
  await say("/sub 沙丘3");
  assert.match(last().text, /❌ 没订成：TMDB 没有回应：timeout <html>/);
  tmdbError = null;

  await say("/sub 《》");
  assert.match(last().text, /用法：\/sub 片名/);
  assert.equal(called("create").length, 0);
});

test("没订成的卡片还在，能再点一次", async () => {
  createError = new HttpError(409, "这部已经订了");
  await say("/sub 沙丘3");
  const ok = dataOf("✅ 订阅");
  await press(ok);
  assert.match(last().text, /❌ 操作失败：这部已经订了/);
  createError = null;
  await press(ok);
  assert.match(last().text, /✅ 订上了/);
});

test("只有发起的人能点；中间把开关关了就订不了", async () => {
  await say("/sub 沙丘3");
  const card = last();
  await press(dataOf("✅ 订阅", card), 43);
  assert.deepEqual(answered.at(-1), { text: "这不是你发起的操作", alert: true });
  settings.telegram!.allowShareReceive = false;
  await press(dataOf("✅ 订阅", card));
  assert.match(answered.at(-1)!.text, /允许转存分享/);
  assert.equal(called("create").length, 0);
  await press(dataOf("✅ 订阅", card), 7);
  assert.equal(answered.at(-1)!.text, "没有权限");
});

test("通知发不到人手上的，订上时说一声", async () => {
  for (const telegram of [{ ...settings.telegram, chatId: "" }, { ...settings.telegram, notify: { follow: false } }]) {
    settings = { telegram };
    subs = [];
    await say("/sub 沙丘3");
    await tap("✅ 订阅");
    assert.match(last().text, /「追更和订阅」的通知没开（或者没填 chat id），找到了不会告诉你/);
  }
});

/* ------------------------------- 已有的 ------------------------------- */

test("/sub 不带片名：要人管的在前，点序号打开；多了翻页；看列表不用开关", async () => {
  settings.telegram!.allowShareReceive = false;
  await say("/sub");
  assert.match(last().text, /没有在等的订阅/);

  subs = [
    sub({ id: "w2", title: "晚上线", phase: "waiting", startAt: new Date(2027, 5, 1, 18).getTime() }),
    sub({ id: "w1", title: "先上线", phase: "waiting", startAt: new Date(2027, 0, 1, 18).getTime() }),
    sub({ id: "off", title: "停了的", enabled: false }),
    sub({ id: "ask", title: "等你的 <b>", pending: [candidate("c1"), candidate("c2")] }),
    sub({ id: "busy", title: "在找的" }),
    sub({ id: "done", title: "入库了的", status: "done" }),
  ];
  await say("/sub");
  assert.match(last().text, /在等的订阅（5 条）/);
  assert.match(last().text, /1\. 等你的 <b>\n\s+找到 2 条，等你确认\n2\. 在找的\n\s+在找，每 6 小时找一次\n3\. 先上线\n\s+等上线，2027-01-01 18:00 开始找\n4\. 晚上线[\s\S]*5\. 停了的\n\s+暂停着/);
  assert.match(last().text, /入库了的 1 条到网页「追更」页看/);
  assert.deepEqual(last().buttons, [[1, 2, 3, 4].map((n) => ({ text: String(n), callback_data: `sub:${["ask", "busy", "w1", "w2"][n - 1]}` })), [{ text: "5", callback_data: "sub:off" }]]);

  subs = Array.from({ length: 10 }, (_, i) => sub({ id: `s${i}`, title: `片 ${i}` }));
  await say("/sub");
  assert.match(last().text, /第 1\/2 页/);
  await tap("下一页");
  assert.match(last().text, /第 2\/2 页[\s\S]*9\. 片 8/);
  assert.equal(dataOf("10"), "sub:s9");
  await press("sbl:99");
  assert.match(last().text, /第 2\/2 页/, "页码超了画最后一页");
});

test("一条订阅的卡片：现状、候选和按钮；没有的说一声", async () => {
  subs = [
    sub({ id: ID, airFrom: day(5), airTo: day(5), phase: "waiting", startAt: new Date(`${day(5)}T00:00:00`).getTime() - 6 * 3600_000, recent: [{ at: Date.now() - 7200_000, text: "搜到 5 条，都看过了" }], pending: [] }),
  ];
  await press(`sub:${ID}`);
  assert.match(last().text, new RegExp(`📌 沙丘3 \\(2026\\)\\n等上线，${day(4)} 18:00 开始找\\n\\n上线：${day(5)}\\n存到：movies/沙丘3 \\(2026\\)\\n找到以后：把握大的自动存，拿不准的先问你\\n最近一次（2 小时前）：搜到 5 条，都看过了`));
  assert.deepEqual(labels(), ["🔎 现在找一次", "⏸ 暂停", "📅 上线时间", "🙋 改成先问我", "🗑 删除", "↩️ 全部订阅"]);

  subs = [sub({ id: ID, mode: "ask", pending: [candidate("good"), candidate("x".repeat(40)), candidate("c3"), candidate("c4"), candidate("c5")] })];
  await press(`sub:${ID}`);
  assert.match(last().text, /等你确认的：\n1\. 帖子 <good>（频道）\n\s+10 个文件 · 90\.0 GB · 2160p\n\s+片名和年份都对得上/);
  assert.match(last().text, /还有 1 条，处理完前面的再列/);
  assert.equal(dataOf("✅ 存第 1 条"), `spa:${ID}:good`);
  assert.equal(dataOf("第 1 条不是"), `spr:${ID}:good`);
  assert.ok(!labels().includes("✅ 存第 2 条"), "按钮数据放不下的只列出来");
  assert.ok(labels().includes("⚡ 改成自动存"));

  await press("sub:gone");
  assert.deepEqual(answered.at(-1), { text: "这条订阅已经不在了", alert: true });
});

test("一条订阅的卡片：找不到时换哪家、几时起；备用网盘上找到的候选标出来；备用存进去的入库标出来", async () => {
  const opensAt = new Date(2027, 0, 2, 0, 0).getTime();
  subs = [sub({ id: ID, fallbackPlan: { kind: "quark", taskId: "q", path: "影视/沙丘3 (2026)", opensAt }, fallbackOff: null })];
  await press(`sub:${ID}`);
  assert.match(last().text, /存到：movies\/沙丘3 \(2026\)\n找不到时：2027-01-02 00:00 起也找夸克网盘，存进 影视\/沙丘3 \(2026\)\n找到以后/);

  subs = [sub({ id: ID, fallbackPlan: { kind: "quark", taskId: "q", path: "影视/沙丘3 (2026)", opensAt: 1 }, fallbackOff: null, pending: [candidate("c1", { fallback: { taskId: "q", subPath: "", kind: "quark" } })] })];
  await press(`sub:${ID}`);
  assert.match(last().text, /找不到时：也在找夸克网盘/);
  assert.match(last().text, /10 个文件 · 90\.0 GB · 2160p · 备用的夸克网盘/);

  subs = [sub({ id: ID, status: "done", result: { at: 1, code: "c1", url: "", title: "沙丘3 1080p", files: ["a.mkv"], total: 1, target: "影视/沙丘3 (2026)", generated: 1, fallback: { taskId: "q", kind: "quark" } } })];
  await press(`sub:${ID}`);
  assert.match(last().text, /1 个文件 → 影视\/沙丘3 \(2026\)（备用的夸克网盘）/);
});

test("候选：存成了就完事；没存成、说不是的，留个按钮回到这条订阅", async () => {
  subs = [sub({ id: ID })];
  await press(`spa:${ID}:good`);
  assert.match(last().text, /✅ 订阅「沙丘3」\n入库了/);
  assert.deepEqual(labels(), []);
  await press(`spa:${ID}:bad`);
  assert.match(last().text, /❌ 订阅「沙丘3」\n这条分享现在不合格了/);
  assert.equal(dataOf("打开这条订阅"), `sub:${ID}`);
  await press(`spr:${ID}:c2`);
  assert.equal(dataOf("打开这条订阅"), `sub:${ID}`);
});

test("剧集入库了还留着候选（一季的几集分在几条分享里）：列表里算在等、排在前面；卡片上列出来、说只补哪几集；点完还有剩的留个按钮回去", async () => {
  const result = { at: 1, code: "c", url: "", title: "繁花 第02集", files: ["E02.mkv"], total: 1, target: "tv/繁花 (2023)/Season 1", generated: 1, followId: "f1", followName: "繁花 第 1 季", followMode: "created" as const };
  subs = [
    sub({ id: "busy", title: "在找的" }),
    sub({ id: "fine", title: "入库了的", status: "done", result }),
    sub({ id: ID, mediaType: "tv", season: 1, title: "繁花", year: "2023", status: "done", result, pending: [candidate("good", { missing: ["S01E01"] }), candidate("c2", { missing: [] })] }),
  ];
  await say("/sub");
  assert.match(last().text, /在等的订阅（2 条）/);
  assert.match(last().text, /1\. 繁花 第 1 季\n\s+入库了，转成追更「繁花 第 1 季」接着追；还有 2 条候选里有没存过的集，等你确认\n2\. 在找的/);
  assert.match(last().text, /入库了的 1 条到网页「追更」页看/);

  await press(`sub:${ID}`);
  assert.match(last().text, /这几条里还有没存过的集：\n1\. 帖子 <good>（频道）\n\s+10 个文件 · 90\.0 GB · 2160p\n\s+片名和年份都对得上\n\s+只补没存过的：S01E01\n2\. [\s\S]*\n\s+只补没存过的集/);
  assert.deepEqual(labels(), ["✅ 补第 1 条", "第 1 条不是", "✅ 补第 2 条", "第 2 条不是", "🗑 删除", "↩️ 全部订阅"], "入库了的没有「现在找一次」「暂停」");
  assert.equal(dataOf("✅ 补第 1 条"), `spa:${ID}:good`);

  // 补完一条还有剩的：留个按钮回到这条订阅；都办完了就完事
  leftAfterPick = 1;
  await press(`spa:${ID}:good`);
  assert.equal(dataOf("打开这条订阅"), `sub:${ID}`);
  leftAfterPick = 0;
  await press(`spa:${ID}:good`);
  assert.deepEqual(labels(), []);

  // 删的时候说清楚候选也一起没了
  await press(`sbx:${ID}:del`);
  assert.match(last().text, /等你确认的 2 条也一起没了/);
});

test("点候选时正忙（等了两分钟前一条还没办完）：那条消息和按钮原样留着，另外说一声（评审）", async () => {
  subs = [sub({ id: ID })];
  const before = shown.length;
  await press(`spa:${ID}:busy`);
  assert.equal(shown.length, before + 1);
  assert.equal(last().edited, false, "没去改原来那条消息：候选还在，按钮不能收走");
  assert.match(last().text, /^⏳ 订阅「沙丘3」\n正在找，稍后再试。那条消息上的按钮还在，过一会儿再点一次。$/);
});

test("暂停不用开关，别的都要；继续、先问 / 自动改完卡片跟着变", async () => {
  subs = [sub({ id: ID })];
  settings.telegram!.allowShareReceive = false;
  await press(`sbx:${ID}:off`);
  assert.deepEqual(called("update"), [[ID, { enabled: false }]]);
  assert.match(last().text, /暂停着/);
  assert.deepEqual(labels(), ["▶ 继续找", "📅 上线时间", "🙋 改成先问我", "🗑 删除", "↩️ 全部订阅"]);
  for (const verb of ["on", "ask", "auto", "day", "del", "rm", "chk"]) {
    await press(`sbx:${ID}:${verb}`);
    assert.match(answered.at(-1)!.text, /允许转存分享/, verb);
  }
  assert.equal(called("update").length, 1);
  assert.equal(called("remove").length + called("check").length, 0);

  settings.telegram!.allowShareReceive = true;
  await press(`sbx:${ID}:on`);
  await tap("改成先问我");
  assert.deepEqual(called("update").slice(1), [[ID, { enabled: true }], [ID, { mode: "ask" }]]);
  assert.match(last().text, /一律先问你/);
  await press(`sbx:${ID}:nope`);
  assert.equal(answered.at(-1)!.text, "不认识的操作");
});

test("日历停在哪个月：填着的、院线的还没到就停在那；已经过去的停在这个月，不用从几年前往后翻", async () => {
  const at = (date: string) => `${Number(date.slice(0, 4))} 年 ${Number(date.slice(5, 7))} 月`;
  const month = async (airFrom: string) => {
    subs = [sub({ id: ID, airFrom, airTo: airFrom })];
    await press(`sbx:${ID}:day`);
    return labels().find((l) => / 年 /.test(l));
  };
  assert.equal(await month(day(90)), at(day(90)));
  assert.equal(await month("2021-12-03"), at(day(0)));
  assert.match(last().text, /（现在填的是 2021-12-03）/);
  assert.equal(await month(""), at(day(0)));
  assert.doesNotMatch(last().text, /现在填的/);

  subs = [];
  preps["movie:1170608"].theatrical = day(70);
  await say("/sub 沙丘3");
  await tap("上线时间");
  assert.ok(labels().includes(at(day(70))), "院线都还没上，流媒体只会更晚");
});

test("改已有订阅的上线时间", async () => {
  subs = [sub({ id: ID, airFrom: "2027-03-10", airTo: "2027-03-10" })];
  await press(`sub:${ID}`);
  await tap("上线时间");
  assert.match(last().text, /📅 沙丘3 哪天上线/);
  assert.ok(labels().includes("[10]"));
  assert.equal(dataOf("↩️ 返回"), `sub:${ID}`);
  const calendar = last();
  await tap("选一段时间");
  await tap("12");
  await press(dataOf("20"), 43);
  assert.equal(answered.at(-1)!.text, "这不是你发起的操作");
  await tap("20");
  assert.deepEqual(called("update"), [[ID, { airFrom: "2027-03-12", airTo: "2027-03-20" }]]);
  assert.match(last().text, /上线：2027-03-12 ~ 2027-03-20 之间/);
  await press(dataOf("15", calendar));
  assert.equal(called("update").length, 1, "改好了那张日历就作废");
});

test("删除要再点一次；删完回到列表", async () => {
  subs = [sub({ id: ID, pending: [candidate("c1")] })];
  await press(`sbx:${ID}:del`);
  assert.match(last().text, /删掉「沙丘3」的订阅？\n之后不再找这一部，等你确认的 1 条也一起没了。已经存进网盘的、转成的追更都不动/);
  assert.equal(called("remove").length, 0);
  assert.equal(dataOf("不删"), `sub:${ID}`);
  const sure = dataOf("确定删除");
  await press(sure);
  assert.deepEqual(called("remove"), [ID]);
  assert.match(last().text, /删了「沙丘3」的订阅/);
  await press(sure);
  assert.equal(answered.at(-1)!.text, "这条订阅已经不在了");
  await tap("全部订阅");
  assert.match(last().text, /没有在等的订阅/);
});

test("现在找一次：放到后台，期间机器人照样理人；找完改那条消息", async () => {
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => (finish = resolve));
  subs = [sub({ id: ID })];
  checkResult = async (id) => {
    await gate;
    subs = [sub({ id, recent: [{ at: Date.now(), text: "搜到 2 条，1 条等你确认" }], pending: [candidate("c1")] })];
    return { subscription: subs[0], run: subs[0].recent[0] };
  };
  await press(`sbx:${ID}:chk`);
  assert.match(last().text, /在找「沙丘3」…要一两分钟，找完改这条消息/);
  await say("/ping");
  assert.match(last().text, /Pong/);
  finish();
  await __test_waitSubscribeJobs();
  assert.equal(last().edited, true);
  assert.match(last().text, /^📌 沙丘3[\s\S]*最近一次（刚刚）：搜到 2 条，1 条等你确认[\s\S]*等你确认的/);

  checkResult = async () => ({ subscription: subs[0], run: null });
  await press(`sbx:${ID}:chk`);
  await __test_waitSubscribeJobs();
  assert.match(last().text, /^🔎 找了一次，没有新的动静/);

  checkResult = async () => {
    throw new HttpError(409, "正在找，稍后再试");
  };
  await press(`sbx:${ID}:chk`);
  await __test_waitSubscribeJobs();
  assert.match(last().text, /^❌ 没找成：正在找，稍后再试\n\n📌 沙丘3/);

  checkResult = async () => {
    subs = [];
    throw new HttpError(404, "订阅在找的时候被删了");
  };
  await press(`sbx:${ID}:chk`);
  await __test_waitSubscribeJobs();
  assert.match(last().text, /订阅在找的时候被删了/);

  subs = [sub({ id: ID, status: "checking" })];
  calls = [];
  await press(`sbx:${ID}:chk`);
  assert.equal(called("check").length, 0, "循环正在找它，不再来一次");
  assert.deepEqual(labels()[0], "🔄 刷新");

  // 以前的消息上还有这个按钮，这期间停了（网页上暂停的、太久没找到自己停的）：找到把握大的会直接存，先得继续
  subs = [sub({ id: ID, enabled: false })];
  await press(`sbx:${ID}:chk`);
  assert.equal(called("check").length, 0);
  assert.equal(answered.at(-1)!.text, "这条停着，要找先点「继续找」");
  assert.equal(labels()[0], "▶ 继续找");
});

test("以前的消息，期间已经入库了：改成入库后的样子，只剩删", async () => {
  subs = [sub({ id: ID, status: "done", result: { at: 1, code: "c", url: "", title: "沙丘3 4K", files: ["a.mkv"], total: 2, target: "movies/沙丘3 (2026)", generated: 1 } })];
  await press(`sbx:${ID}:chk`);
  assert.equal(called("check").length, 0);
  assert.equal(answered.at(-1)!.text, "这条已经入库了");
  assert.match(last().text, /入库了\n\n2 个文件 → movies\/沙丘3 \(2026\)\n来自：沙丘3 4K/);
  assert.deepEqual(labels(), ["🗑 删除", "↩️ 全部订阅"]);
  await tap("删除");
  await tap("确定删除");
  assert.deepEqual(called("remove"), [ID]);
});

/* ------------------------------- 从搜索过去 ------------------------------- */

test("/s 的结果底下、没搜到时都有「订阅」，拿同一个词去订；开关没开、没配 TMDB 的没有", async () => {
  const search = async (kw: string) => {
    await say(`/s ${kw}`);
    await __test_waitSearches();
  };
  await search("沙丘3");
  assert.match(last().text, /没搜到「沙丘3」/);
  await tap("📌 订阅");
  assert.equal(shown.at(-2)!.text, "🔎 在 TMDB 上找「沙丘3」…");
  assert.equal(shown.at(-2)!.edited, false, "另发一条，搜索的那条留着");
  assert.match(last().text, /📌 沙丘3 \(2026\)/);

  hits = { keyword: "", complete: true, counts: {}, items: [{ key: "1", kind: "115", panType: "115", panLabel: "115", url: "https://115.com/s/sw1?password=x", title: "沙丘3 抢先版", source: { type: "tg", name: "c" }, action: "share" }] };
  await search("沙丘3");
  const list = last();
  await press(dataOf("📌 订阅", list), 43);
  assert.equal(answered.at(-1)!.text, "这不是你发起的搜索");
  await press(dataOf("📌 订阅", list));
  assert.match(last().text, /📌 沙丘3 \(2026\)/);

  tmdbOn = false;
  await search("沙丘3");
  assert.ok(!labels().some((l) => l.includes("订阅")));
  tmdbOn = true;
  settings.telegram!.allowShareReceive = false;
  hits.items = [];
  await search("沙丘3");
  assert.deepEqual(labels(), []);
});

test("/help 和命令菜单里有它", async () => {
  await say("/help");
  assert.match(last().text, /\/sub 片名 订阅：还没上线的先订上，到时间自动找、自动存（已开启）/);
  settings.telegram!.allowShareReceive = false;
  await say("/help");
  assert.match(last().text, /要开「允许转存分享」/);
});
