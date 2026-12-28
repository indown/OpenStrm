import assert from "node:assert/strict";
import { test } from "node:test";
import type { ShareFollowSummary, SubscriptionCandidate, SubscriptionResult, SubscriptionSummary } from "@openstrm/shared";
import {
  airInput,
  airLabel,
  allAsk,
  attentionOf,
  candidateOrder,
  dateModeOf,
  dayLabel,
  defaultTaskId,
  driveName,
  fallbackChoice,
  fallbackOffText,
  fallbackWhen,
  gbLimit,
  gbLimitOk,
  hasLeftover,
  hasLeftoverPicks,
  intervalText,
  isFailing,
  landingText,
  laterText,
  matchesTitle,
  missingText,
  ownedNote,
  phaseView,
  shelfGroups,
  shelfViews,
  sizeLabel,
  subscriptionName,
  suggestedAir,
  tileLine,
  waitText,
} from "./subscribe";

const NOW = new Date(2026, 11, 14, 10).getTime();
const DAY = 86_400_000;

function sub(over: Partial<SubscriptionSummary> = {}): SubscriptionSummary {
  return {
    id: "s1",
    mediaType: "movie",
    tmdbId: 1,
    season: 0,
    title: "沙丘2",
    originalTitle: "Dune: Part Two",
    year: "2024",
    posterUrl: "",
    keyword: "",
    airFrom: "2026-12-20",
    airTo: "2026-12-20",
    taskId: "t1",
    subPath: "",
    mode: "auto",
    organize: null,
    followId: "",
    fallback: true,
    enabled: true,
    status: "idle",
    lastError: "",
    errorStreak: 0,
    lastCheckedAt: null,
    nextCheckAt: 0,
    resumedAt: null,
    missingNotified: false,
    pending: [],
    result: null,
    recent: [],
    createdAt: Math.floor(NOW / 1000),
    updatedAt: Math.floor(NOW / 1000),
    examinedCount: 0,
    phase: "waiting",
    intervalMinutes: null,
    dueAt: new Date(2026, 11, 20).getTime(),
    startAt: new Date(2026, 11, 20).getTime() - 6 * 3_600_000,
    fallbackPlan: null,
    fallbackOff: "unset",
    ...over,
  };
}

test("名字、日期、上线时间的说法", () => {
  assert.equal(subscriptionName(sub()), "沙丘2");
  assert.equal(subscriptionName(sub({ mediaType: "tv", title: "繁花", season: 2 })), "繁花 第 2 季");
  assert.equal(dayLabel("2026-12-20", NOW), "12 月 20 日");
  assert.equal(dayLabel("2027-01-05", NOW), "2027 年 1 月 5 日");
  assert.equal(airLabel(sub(), NOW), "12 月 20 日上线");
  assert.equal(airLabel(sub({ airFrom: "2026-12-20", airTo: "2026-12-31" }), NOW), "12 月 20 日 ~ 12 月 31 日之间上线");
  assert.equal(airLabel(sub({ airFrom: "", airTo: "" }), NOW), "没填上线时间");
  assert.equal(intervalText(60), "每小时找一次");
  assert.equal(intervalText(360), "6 小时找一次");
  assert.equal(intervalText(1440), "每天找一次");
  assert.equal(intervalText(null), "");
  assert.equal(sizeLabel(18 * 1024 ** 3), "18.0 GB");
  assert.equal(sizeLabel(800 * 1024 ** 2), "800 MB");
});

test("阶段：等上线数天数；上线头几天说第几天；过了上线时间说多久没找到；入库、停了、等你确认、出错各一句", () => {
  assert.deepEqual(phaseView(sub(), NOW), { label: "等上线", tone: "neutral", detail: "还有 6 天，到时候开始找" });
  const d20 = new Date(2026, 11, 20).getTime();
  assert.match(phaseView(sub({ phase: "hot", intervalMinutes: 60 }), d20 + DAY + 3_600_000).detail, /^上线第 2 天，每小时找一次$/);
  assert.match(phaseView(sub({ phase: "cold", intervalMinutes: 1440 }), d20 + 20 * DAY).detail, /过了上线时间 20 天还没找到，每天找一次/);
  assert.equal(phaseView(sub({ airFrom: "", airTo: "", phase: "warm", intervalMinutes: 360, dueAt: NOW }), NOW + 3_600_000).detail, "6 小时找一次");
  // 订的时候早就过了上线日：「多久没找到」从订阅时算，说订了几天
  assert.equal(phaseView(sub({ airFrom: "2024-04-16", airTo: "2024-04-16", phase: "cold", intervalMinutes: 1440, dueAt: NOW }), NOW + 20 * DAY).detail, "订了 20 天还没找到，每天找一次");
  assert.equal(phaseView(sub({ status: "done", result: { at: 0, code: "c", url: "", title: "", files: [], total: 3, target: "movies/沙丘2 (2024)", generated: 1 } }), NOW).label, "已入库");
  assert.equal(
    phaseView(sub({ status: "done", result: { at: 0, code: "c", url: "", title: "", files: [], total: 3, target: "", generated: 1, followId: "f", followName: "繁花 第 1 季", followMode: "created" } }), NOW).detail,
    "之后的集由追更「繁花 第 1 季」接着追",
  );
  assert.equal(phaseView(sub({ status: "done", result: { at: 0, code: "", url: "", title: "", files: [], total: 0, target: "", generated: 0, note: "本地已经有了" } }), NOW).label, "已经有了");
  assert.equal(phaseView(sub({ enabled: false, phase: "timeout" }), NOW).label, "已停");
  assert.equal(phaseView(sub({ enabled: false }), NOW).label, "已暂停");
  assert.equal(phaseView(sub({ status: "error", lastError: "资源搜索出错" }), NOW).detail, "资源搜索出错");
  const pending = sub({ pending: [{ code: "c", password: "", url: "", title: "", shareTitle: "", files: [], total: 1, bytes: 1, evidence: "", strong: false, at: 0 }] });
  assert.equal(phaseView(pending, NOW).label, "等你确认");
  assert.equal(phaseView(pending, NOW).detail, "找到 1 条拿不准的，看一眼再存");
  assert.equal(phaseView({ ...pending, mode: "ask" }, NOW).detail, "找到 1 条，等你确认", "一律先问的不说「拿不准」");
});

test("预填上线时间：电影用数字版日期，只有院线日期的不猜；剧集用这一季的首播日", () => {
  const movie = { mediaType: "movie" as const, digital: "2026-12-20", theatrical: "2026-10-01", seasons: [] };
  assert.deepEqual(suggestedAir(movie, 0, NOW), { mode: "exact", from: "2026-12-20", to: "2026-12-20", note: "TMDB 上的数字版（流媒体）日期：2026-12-20" });
  assert.match(suggestedAir({ ...movie, digital: "2026-11-01" }, 0, NOW).note, /已经过了，订了就开始找/);
  const theatrical = suggestedAir({ ...movie, digital: "" }, 0, NOW);
  assert.equal(theatrical.mode, "none");
  assert.match(theatrical.note, /只有院线日期（2026-10-01）/);
  const tv = { mediaType: "tv" as const, digital: "", theatrical: "", seasons: [{ season: 1, name: "", airDate: "2023-12-27", episodeCount: 30 }, { season: 2, name: "", airDate: "", episodeCount: 0 }] };
  assert.equal(suggestedAir(tv, 1, NOW).from, "2023-12-27");
  assert.equal(suggestedAir(tv, 2, NOW).mode, "none");
});

test("三种填法 → 提交的起止；不对的说原因；存进去的 → 填法", () => {
  assert.deepEqual(airInput("none", "x", "y"), { airFrom: "", airTo: "" });
  assert.deepEqual(airInput("exact", "2026-12-20", ""), { airFrom: "2026-12-20", airTo: "2026-12-20" });
  assert.deepEqual(airInput("window", "2027-01-01", "2027-03-31"), { airFrom: "2027-01-01", airTo: "2027-03-31" });
  assert.ok("error" in airInput("exact", "2026-02-30", ""));
  assert.ok("error" in airInput("window", "2027-03-01", "2027-01-01"));
  assert.equal(dateModeOf(sub()), "exact");
  assert.equal(dateModeOf(sub({ airTo: "2026-12-31" })), "window");
  assert.equal(dateModeOf(sub({ airFrom: "", airTo: "" })), "none");
});

test("默认任务：上次选的 → 库类型对得上的 → 目录名像的 → 第一个（第一次订剧集别落进电影任务）", () => {
  const tasks = [
    { id: "m", originPath: "movies", targetPath: "movies" },
    { id: "t", originPath: "tv", targetPath: "tv" },
    { id: "a", originPath: "动漫", targetPath: "anime", organize: { libraryType: "tv" as const } },
  ];
  assert.equal(defaultTaskId(tasks, "tv", "t"), "t", "上次选的");
  assert.equal(defaultTaskId(tasks, "tv", "gone"), "a", "库类型对得上的");
  assert.equal(defaultTaskId(tasks.slice(0, 2), "tv", ""), "t", "目录名像剧集目录的");
  assert.equal(defaultTaskId(tasks.slice(0, 2), "movie", ""), "m");
  assert.equal(defaultTaskId([{ id: "x", originPath: "115" }], "movie", ""), "x", "都看不出来就第一个");
  assert.equal(defaultTaskId([], "movie", ""), "");
});

test("本地已经有了的：先问的、自动的、续到追更的各是各的说法，别一律说「不会再存」", () => {
  assert.match(ownedNote(false, "auto", false), /不会再存/);
  assert.match(ownedNote(false, "ask", false), /照样会先问你.*再存一份/);
  assert.match(ownedNote(true, "auto", false), /先问你/);
  assert.match(ownedNote(true, "auto", true), /只看追更见过没有/);
});

/* ------------------------------- 追更页：等你处理 ------------------------------- */

const cand = (over: Partial<SubscriptionCandidate> = {}): SubscriptionCandidate => ({
  code: "c", password: "", url: "", title: "", shareTitle: "", files: ["a.mkv"], total: 1, bytes: 1, evidence: "", strong: false, at: NOW, ...over,
});
const done = (over: Partial<SubscriptionResult> = {}, rest: Partial<SubscriptionSummary> = {}) =>
  sub({ status: "done", result: { at: NOW, code: "c", url: "", title: "", files: [], total: 2, target: "movies/x", generated: 1, ...over }, ...rest });
const failing = (id: string, lastError: string, over: Partial<SubscriptionSummary> = {}) => sub({ id, status: "error", errorStreak: 1, lastError, phase: "warm", ...over });
const follow = (id: string, pending: number, createdAt = 0) =>
  ({ id, name: id, createdAt, pending: Array.from({ length: pending }, (_, i) => ({ code: `${id}${i}` })) }) as unknown as ShareFollowSummary;

test("等你处理：先挑候选的（订阅、追更），再是入库时有一步没成的，没找成的在最后；没事的、停了的不进来", () => {
  const items = attentionOf(
    [
      failing("e", "连不上 PanSou"),
      done({ note: "转存成了，strm 没生成好：超时" }, { id: "left" }),
      sub({ id: "late", pending: [cand()], startAt: 200 }),
      sub({ id: "early", pending: [cand()], startAt: 100 }),
      sub({ id: "quiet" }),
      sub({ id: "paused", enabled: false, pending: [cand()] }),
      done({}, { id: "fine" }),
    ],
    [follow("f-new", 1, 2), follow("f-old", 2, 1), follow("f-none", 0)],
  );
  assert.deepEqual(items.map((x) => x.key), ["pick:early", "pick:late", "link:f-old", "link:f-new", "leftover:left", "failing:连不上 PanSou"]);
});

test("等你处理：同一个原因的错合成一件，原因不同的分开", () => {
  const items = attentionOf([failing("a", "连不上 PanSou"), failing("b", "任务不存在：t9"), failing("c", "连不上 PanSou")]);
  assert.deepEqual(
    items.map((x) => (x.kind === "failing" ? [x.message, x.subs.map((s) => s.id).sort()] : x.key)),
    [["连不上 PanSou", ["a", "c"]], ["任务不存在：t9", ["b"]]],
  );
});

test("没找成：正在重找的还算（状态换成了「在找」，原因留着）；停了的、只是一句说明的不算；候选和出错可以同时有", () => {
  assert.ok(isFailing(failing("a", "x", { status: "checking" })), "重找的那一两分钟里这一行不能消失");
  assert.ok(!isFailing(failing("a", "x", { enabled: false })));
  assert.ok(!isFailing(sub({ lastError: "等你确认的已有 10 条，先不找新的" })), "没有连续失败，那句是说明");
  // 还没到上线时间的：下一次本来就排在上线那天，没什么要人处理的，留在时间轴上（评审）
  const early = failing("a", "x", { phase: "waiting" });
  assert.ok(!isFailing(early));
  assert.deepEqual([attentionOf([early]), shelfViews([early]).live.length], [[], 1]);
  const both = attentionOf([failing("a", "x", { pending: [cand()] })]);
  assert.deepEqual(both.map((x) => x.key), ["pick:a", "failing:x"]);
});

test("入库时有一步没成：存了东西又带着一句话的才算；本来就有、一个都没存的只是说明", () => {
  assert.ok(hasLeftover(done({ note: "有没转存成的：限流" })));
  assert.ok(!hasLeftover(done({ note: "网盘上已经有这些集了，没有再转存", total: 0 })));
  assert.ok(!hasLeftover(done({ code: "", note: "本地已经有了", total: 0 })));
  assert.ok(!hasLeftover(done()));
});

/* ------------------------------- 追更页：等上线 ------------------------------- */

const at = (month: number, day: number, year = 2026) => new Date(year, month - 1, day).getTime();
const iso = (month: number, day: number, year = 2026) => `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
/** 还没到时间的一部：上线日那天 */
const ahead = (id: string, month: number, day: number, year = 2026, over: Partial<SubscriptionSummary> = {}) =>
  sub({ id, airFrom: iso(month, day, year), airTo: iso(month, day, year), dueAt: at(month, day, year), startAt: at(month, day, year) - 6 * 3_600_000, ...over });
/** 在找的一部 */
const hunt = (id: string, phase: SubscriptionSummary["phase"], month: number, day: number, over: Partial<SubscriptionSummary> = {}) =>
  ahead(id, month, day, 2026, { phase, intervalMinutes: 60, ...over });

test("在等的、停了的、入库了的各放各的；在「等你处理」里的不重复放", () => {
  const views = shelfViews([
    sub({ id: "wait" }),
    hunt("hunt", "warm", 12, 5),
    sub({ id: "pick", pending: [cand()] }),
    failing("err", "x"),
    sub({ id: "paused", enabled: false }),
    sub({ id: "paused-pick", enabled: false, pending: [cand()] }),
    done({}, { id: "done" }),
    done({ note: "strm 没生成好" }, { id: "left" }),
  ]);
  assert.deepEqual(views.live.map((s) => s.id), ["wait", "hunt"]);
  assert.deepEqual(views.paused.map((s) => s.id), ["paused", "paused-pick"]);
  assert.deepEqual(views.done.map((s) => s.id), ["done", "left"]);
});

test("时间轴：在找 → 7 天内 → 各个月；跨年的月份带上年份；每段里近的在前", () => {
  const groups = shelfGroups(
    "live",
    [
      ahead("jan", 1, 5, 2027),
      ahead("d22", 12, 22),
      ahead("d21", 12, 21),
      ahead("d15", 12, 15),
      ahead("d30", 12, 30),
      hunt("old", "warm", 12, 5),
      hunt("window", "window", 12, 1, { airTo: iso(1, 14, 2027), dueAt: at(1, 14, 2027) }),
      hunt("hot", "hot", 12, 13),
    ],
    NOW,
  );
  assert.deepEqual(
    groups.map((g) => [g.label, g.active, g.tiles.map((t) => t.sub.id)]),
    [
      // 刚上线的在最前，有一段时间的其次，过了日子还没找到的在后
      ["在找", true, ["hot", "window", "old"]],
      ["7 天内", false, ["d15", "d21"]],
      ["12 月", false, ["d22", "d30"]],
      ["2027 年 1 月", false, ["jan"]],
    ],
  );
});

test("时间轴：在找的先后和海报下写的是同一笔账——刚上线的看上线日，没找到的看找了几天", () => {
  // 上线以后才订的：「多久没找到」从订阅那一刻算（dueAt），晚订的 dueAt 更新，但它上线得更早（2026-12-15 真 TMDB 数据上看到排反了）
  const groups = shelfGroups(
    "live",
    [
      hunt("day3", "hot", 12, 12, { dueAt: NOW - 1000 }),
      hunt("day2", "hot", 12, 13, { dueAt: NOW - 5000 }),
      hunt("late9", "warm", 6, 1, { dueAt: NOW - 9 * DAY }),
      hunt("late5", "warm", 1, 1, { dueAt: NOW - 5 * DAY }),
    ],
    NOW,
  );
  assert.deepEqual(groups[0].tiles.map((t) => [t.sub.id, t.line]), [["day2", "上线第 2 天"], ["day3", "上线第 3 天"], ["late5", "5 天没找到"], ["late9", "9 天没找到"]]);
});

test("时间轴：入库了的按入库的月份倒着排；停了的分自己停的和太久没找到的；没有就是空的", () => {
  const landed = shelfGroups("done", [done({ at: at(11, 25) }, { id: "nov" }), done({ at: at(12, 13) }, { id: "new" }), done({ at: at(12, 30, 2025) }, { id: "last-year" }), done({ at: at(12, 1) }, { id: "dec" })], NOW);
  assert.deepEqual(
    landed.map((g) => [g.label, g.tiles.map((t) => t.sub.id)]),
    [["最近 7 天", ["new"]], ["12 月", ["dec"]], ["11 月", ["nov"]], ["2025 年 12 月", ["last-year"]]],
  );
  const stopped = shelfGroups("paused", [sub({ id: "mine", enabled: false }), sub({ id: "auto", enabled: false, phase: "timeout" })], NOW);
  assert.deepEqual(stopped.map((g) => [g.label, g.tiles.map((t) => t.sub.id)]), [["太久没找到", ["auto"]], ["暂停的", ["mine"]]]);
  assert.deepEqual(shelfGroups("live", [], NOW), []);
});

test("海报下那一句：近的说星期几、几天后，远的说日子，一段时间的带「起」", () => {
  const line = (s: SubscriptionSummary) => tileLine(s, NOW).line;
  assert.equal(line(ahead("a", 12, 15)), "明天");
  assert.equal(line(ahead("a", 12, 17)), "周四，3 天后");
  assert.equal(line(ahead("a", 12, 21)), "周一，7 天后");
  assert.equal(line(ahead("a", 12, 22)), "12 月 22 日");
  assert.equal(line(ahead("a", 1, 5, 2027)), "1 月 5 日", "年份在这一段的名字上");
  assert.equal(line(ahead("a", 12, 17, 2026, { airTo: iso(12, 31) })), "周四起，3 天后");
  assert.equal(line(ahead("a", 1, 12, 2027, { airTo: iso(2, 26, 2027) })), "1 月 12 日起");
  assert.equal(line(ahead("a", 12, 14)), "今天", "浏览器和服务器时区不同时，服务器说还没到、日子已经是今天");
});

test("海报下那一句：在找的说第几天、几天没找到，满 14 天提醒", () => {
  assert.deepEqual(tileLine(hunt("a", "hot", 12, 13), NOW), { line: "上线第 2 天", warn: false });
  assert.deepEqual(tileLine(hunt("a", "window", 12, 1, { airTo: iso(1, 14, 2027), dueAt: at(1, 14, 2027) }), NOW), { line: "1 月 14 日前上线", warn: false });
  assert.deepEqual(tileLine(hunt("a", "warm", 12, 5), NOW), { line: "9 天没找到", warn: false });
  assert.deepEqual(tileLine(hunt("a", "cold", 11, 30), NOW), { line: "14 天没找到", warn: true });
  assert.deepEqual(tileLine(hunt("a", "warm", 12, 5, { airFrom: "", airTo: "", dueAt: NOW - 3_600_000 }), NOW), { line: "刚开始找", warn: false });
  // 填的是一段时间，到了最后一天：阶段换了，可它已经找了两个星期，不是刚开始（评审）
  const last = hunt("a", "warm", 12, 1, { airTo: iso(12, 14), dueAt: at(12, 14) });
  assert.deepEqual(tileLine(last, NOW), { line: "最晚今天上线", warn: false });
  assert.equal(tileLine({ ...last, dueAt: at(12, 14) + 8 * 3_600_000 }, NOW).line, "最晚今天上线", "服务器在别的时区，那一天的 0 点差几个小时");
  assert.equal(tileLine(last, NOW + DAY).line, "1 天没找到");
  // 停了很久又继续的：从继续那一刻起算，这才是刚开始
  assert.equal(tileLine({ ...last, airFrom: iso(6, 1), airTo: iso(6, 30), dueAt: NOW - 1000 }, NOW).line, "刚开始找");
  assert.equal(tileLine(hunt("a", "warm", 12, 5, { status: "checking" }), NOW).line, "正在找…");
});

test("海报下那一句：停了的写上线日（还有候选的先说候选），入库了的写哪天、转成追更、有一步没成", () => {
  const paused = (over: Partial<SubscriptionSummary>) => tileLine(sub({ enabled: false, ...over }), NOW);
  assert.equal(paused({ airFrom: iso(11, 25) }).line, "11 月 25 日上线");
  assert.equal(paused({ airFrom: iso(4, 16, 2024) }).line, "2024 年 4 月上线");
  assert.equal(paused({ airFrom: "" }).line, "没填上线时间");
  assert.deepEqual(paused({ pending: [cand(), cand()] }), { line: "2 条等你确认", warn: true });
  assert.equal(tileLine(done({ at: at(12, 1) }), NOW).line, "12 月 1 日入库");
  assert.equal(tileLine(done({ followMode: "created" }), NOW).line, "转成追更了");
  assert.equal(tileLine(done({ followMode: "continued" }), NOW).line, "续到追更了");
  assert.equal(tileLine(done({ code: "", note: "本地已经有了", total: 0 }), NOW).line, "本来就有");
  assert.deepEqual(tileLine(done({ note: "strm 没生成好" }), NOW), { line: "有一步没成", warn: true });
});

test("多久以后、存到哪、按片名找", () => {
  const MIN = 60_000;
  assert.equal(laterText(NOW - 5 * MIN, NOW), "马上");
  assert.equal(laterText(NOW + 40 * MIN, NOW), "大约 40 分钟后");
  assert.equal(laterText(NOW + 170 * MIN, NOW), "大约 3 小时后");
  assert.equal(laterText(NOW + 50 * 60 * MIN, NOW), "大约 2 天后");
  assert.equal(landingText(sub({ subPath: "2026" }), "movies"), "movies/2026/沙丘2 (2024)");
  assert.equal(landingText(sub({ mediaType: "tv", title: "繁花", season: 2, year: "" }), "tv"), "tv/繁花/Season 2");
  assert.equal(landingText(sub(), null), "（任务已删除）/沙丘2 (2024)");
  assert.ok(matchesTitle(sub(), "沙丘 2"), "空格不算");
  assert.ok(matchesTitle(sub(), "part TWO"), "原名也认，大小写不算");
  assert.ok(!matchesTitle(sub(), "繁花"));
  assert.ok(matchesTitle(sub(), "  "), "没填就是全部");
});

test("设置页的大小上限：空着是不限；填得不对的回 NaN 拦住保存，不能当成不限（评审）", () => {
  assert.equal(gbLimit(""), undefined);
  assert.equal(gbLimit("  "), undefined);
  assert.equal(gbLimit("5"), 5);
  assert.equal(gbLimit("2.5"), 2.5);
  for (const bad of ["5000", "0", "-1", "abc", "5GB"]) assert.ok(Number.isNaN(gbLimit(bad)), bad);
  assert.ok(gbLimitOk(undefined) && gbLimitOk(1000) && gbLimitOk(0.5));
  assert.ok(!gbLimitOk(Number.NaN) && !gbLimitOk(1001) && !gbLimitOk(0));
});

test("备用网盘：等多久、几时起也找、不换的原因的说法；没配的不说", () => {
  assert.equal(waitText(24), "1 天");
  assert.equal(waitText(72), "3 天");
  assert.equal(waitText(6), "6 小时");
  assert.equal(driveName("quark"), "夸克网盘");
  assert.equal(driveName("115"), "115 网盘");
  const opensAt = new Date(2026, 11, 15, 0, 0).getTime();
  assert.equal(fallbackWhen({ kind: "quark", opensAt }, NOW), "12 月 15 日 00:00 起也找夸克网盘");
  assert.equal(fallbackWhen({ kind: "quark", opensAt: new Date(2027, 0, 2, 8, 30).getTime() }, NOW), "2027 年 1 月 2 日 08:30 起也找夸克网盘", "明年的带年份");
  assert.equal(fallbackWhen({ kind: "quark", opensAt }, opensAt), "也在找夸克网盘");
  assert.equal(fallbackOffText("unset"), "");
  assert.equal(fallbackOffText(null), "");
  for (const off of ["off", "follow", "gone", "same"] as const) assert.ok(fallbackOffText(off));
});

test("订阅弹框里换不换：没配不说；配的任务用不了、续追更、和选的任务同一家都说为什么不换；能换的给勾选框", () => {
  const fb = { taskId: "tq", kind: "quark" as const, originPath: "qm", subPath: "", afterHours: 24 };
  assert.deepEqual(fallbackChoice(null, "115", false), { kind: "none" });
  assert.deepEqual(fallbackChoice(fb, "115", false), { kind: "on", fb });
  const gone = fallbackChoice({ ...fb, kind: null, problem: "任务不存在：tq" }, "115", false);
  assert.ok(gone.kind === "off" && /用不了：任务不存在/.test(gone.reason));
  const follow = fallbackChoice(fb, "115", true);
  assert.ok(follow.kind === "off" && /续到已有的追更不换网盘/.test(follow.reason));
  const same = fallbackChoice(fb, "quark", false);
  assert.ok(same.kind === "off" && /也在夸克网盘，这一条不换/.test(same.reason));
});

test("候选的先后：首选那家的在前，同一家里证据强的在前；有备用网盘上找到的就不说「拿不准」", () => {
  const fb = { taskId: "tq", subPath: "", kind: "quark" as const };
  const list = [
    { code: "q-strong", strong: true, fallback: fb },
    { code: "p-weak", strong: false },
    { code: "q-weak", strong: false, fallback: fb },
    { code: "p-strong", strong: true },
  ];
  assert.deepEqual(
    [...list].sort(candidateOrder).map((c) => c.code),
    ["p-strong", "p-weak", "q-strong", "q-weak"],
  );
  const weak = cand({ code: "w" });
  const held = cand({ code: "q", strong: true, fallback: fb });
  assert.equal(allAsk(sub({ pending: [weak] })), false);
  assert.equal(allAsk(sub({ pending: [weak, held] })), true);
  assert.equal(allAsk(sub({ mode: "ask", pending: [weak] })), true);
  assert.match(phaseView(sub({ pending: [weak, held] }), NOW).detail, /^找到 2 条，等你确认$/);
});

test("入库了还留着候选（一季的几集分在几条分享里）：照样进「等你处理」，说清是补没存过的集；电影、没留候选的不算", () => {
  const left = done({ followMode: "created", followName: "繁花 第 1 季" }, { id: "more", mediaType: "tv", season: 1, title: "繁花", pending: [{ ...cand(), missing: ["S01E01"] }, { ...cand(), code: "c2", missing: [] }] });
  assert.equal(hasLeftoverPicks(left), true);
  assert.equal(hasLeftoverPicks(done({ followMode: "created" })), false);
  assert.equal(hasLeftoverPicks(sub({ pending: [cand()] })), false, "还没入库的是普通的等确认");
  assert.deepEqual(
    attentionOf([left, done({}, { id: "fine" }), sub({ id: "ask", pending: [cand()], startAt: 1 })]).map((x) => x.key),
    ["pick:ask", "pick:more"],
  );
  // 入库了的那一格里也照旧在；海报下那一句和弹框里都说还有候选
  assert.deepEqual(shelfViews([left]).done.map((x) => x.id), ["more"]);
  assert.deepEqual(tileLine(left, NOW), { line: "2 条等你确认", warn: true });
  assert.equal(phaseView(left, NOW).detail, "之后的集由追更「繁花 第 1 季」接着追；还有 2 条候选里有没存过的集，等你确认");
  assert.equal(missingText(["S01E01", "S01E03"]), "没存过的：S01E01、S01E03");
  assert.equal(missingText(["E1", "E2", "E3", "E4", "E5", "E6", "E7"]), "没存过的：E1、E2、E3、E4、E5、E6 等 7 集");
  assert.equal(missingText([]), "只补没存过的集", "文件太多、名字没记全：说不准是哪几集");
});
