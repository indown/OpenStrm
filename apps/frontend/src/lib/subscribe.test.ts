import assert from "node:assert/strict";
import { test } from "node:test";
import type { SubscriptionSummary } from "@openstrm/shared";
import { airInput, airLabel, dateModeOf, dayLabel, defaultTaskId, intervalText, ownedNote, phaseView, sizeLabel, subscriptionName, subscriptionOrder, suggestedAir } from "./subscribe";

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

test("列表先后：等你确认 / 出错的在前，在找的、等上线的，停了的，入库的最后", () => {
  const list = [
    sub({ id: "done", status: "done" }),
    sub({ id: "wait", phase: "waiting" }),
    sub({ id: "paused", enabled: false }),
    sub({ id: "hot", phase: "hot" }),
    sub({ id: "err", status: "error" }),
  ];
  assert.deepEqual(
    [...list].sort(subscriptionOrder).map((s) => s.id),
    ["err", "hot", "wait", "paused", "done"],
  );
});
