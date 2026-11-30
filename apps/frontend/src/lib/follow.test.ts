import assert from "node:assert/strict";
import { test } from "node:test";
import { checkOutcome, DUE_SOON_MS, dueSoon, followCaveat, groupRelinkItems, linkModeOf, msUntilDue, relinkSkippedNotes, RELATION_META } from "./follow";

test("转存后追更的补充说明：只有 115 的分享要说（建好后不会更新）", () => {
  assert.match(followCaveat("115") ?? "", /不会再变/);
  assert.equal(followCaveat("quark"), null);
  assert.equal(followCaveat(undefined), null);
});

test("分享不会更新的订阅靠什么拿新集：会自己更新的不说；找不找、配没配资源搜索各一句", () => {
  assert.equal(linkModeOf({ frozen: false, find: "auto" }, true), null);
  assert.equal(linkModeOf({ find: "auto" }, true), null, "老接口没带 frozen 的当会自己更新");

  const auto = linkModeOf({ frozen: true, find: "auto" }, true)!;
  assert.deepEqual([auto.searching, auto.label], [true, "按片名找新链接"]);
  assert.equal(linkModeOf({ frozen: true, find: "ask" }, true)!.label, "按片名找新链接，找到先问");

  const noSearch = linkModeOf({ frozen: true, find: "auto" }, false)!;
  assert.deepEqual([noSearch.searching, noSearch.label], [false, "等新链接"]);
  assert.match(noSearch.hint, /还没配资源搜索/);

  const off = linkModeOf({ frozen: true, find: "off" }, true)!;
  assert.deepEqual([off.searching, off.label], [false, "等新链接"]);
  assert.match(off.hint, /在「编辑」里打开找新链接/);
  assert.doesNotMatch(linkModeOf({ frozen: true, find: "off" }, false)!.hint, /在「编辑」里打开/);
});

test("换链接的预览里跳过了什么：没有就不说，认不出的只列前几个", () => {
  assert.deepEqual(relinkSkippedNotes({ versions: 0, unknown: [], otherTitles: 0 }), []);
  const notes = relinkSkippedNotes({ versions: 3, unknown: ["a", "b", "c", "d", "e", "f"], otherTitles: 2 });
  assert.equal(notes.length, 3);
  assert.match(notes[0], /3 个存过的集/);
  assert.match(notes[1], /a、b、c、d、e 等 6 个/);
  assert.match(notes[2], /2 个文件写着别的片名/);
});

test("关系：片名对不上的不能续，别的来源要提醒", () => {
  assert.equal(RELATION_META.unrelated.ok, false);
  assert.equal(RELATION_META["other-source"].tone, "warning");
  assert.equal(RELATION_META["same-folder"].ok, true);
});

test("换链接的预览按落点目录分组：目录写完整的网盘路径、下面只写文件名；组的先后按清单里第一次出现的", () => {
  // 真机（2026-11-27）：整条路径写在一行，窄弹框里从词中间折行
  const items = [
    { path: "Season 1/凡人修仙传 - S01E115 - 星海飞驰39-thumb.jpg" },
    { path: "Season 1/凡人修仙传 - S01E115 - 星海飞驰39.mp4" },
    { path: "season02-poster.jpg" },
    { path: "Season 2" },
    { path: "特别篇/第 1 部/a.mkv" },
  ];
  const groups = groupRelinkItems(items, "tv/凡人修仙传 (2020)");
  assert.deepEqual(
    groups.map((g) => [g.dir, g.target, g.items.map((i) => i.name)]),
    [
      ["Season 1", "tv/凡人修仙传 (2020)/Season 1", ["凡人修仙传 - S01E115 - 星海飞驰39-thumb.jpg", "凡人修仙传 - S01E115 - 星海飞驰39.mp4"]],
      ["", "tv/凡人修仙传 (2020)", ["season02-poster.jpg", "Season 2"]],
      ["特别篇/第 1 部", "tv/凡人修仙传 (2020)/特别篇/第 1 部", ["a.mkv"]],
    ],
  );
  assert.equal(groups[0].items[1].item, items[1], "原来的条目带着走");
  assert.deepEqual(groupRelinkItems([], "tv"), []);
});

test("到点了的订阅页面要盯着：后台循环马上会查它，不盯的话行上一直写着「下次 即将」", () => {
  const now = 1_800_000_000_000;
  assert.equal(dueSoon({ enabled: true, nextCheckAt: now - 5_000 }, now), true, "已经过点");
  assert.equal(dueSoon({ enabled: true, nextCheckAt: now + 30_000 }, now), true, "还差半分钟以内");
  assert.equal(dueSoon({ enabled: true, nextCheckAt: now + 31_000 }, now), false);
  assert.equal(dueSoon({ enabled: false, nextCheckAt: now - 5_000 }, now), false, "停着的不会被查");
});

test("离最近一条开着的订阅到点还有多久：页面拿它定闹钟——到点是时间走出来的，列表数据不会跟着变", () => {
  const now = 1_800_000_000_000;
  const HOUR = 3600_000;
  assert.equal(msUntilDue([], now), null);
  assert.equal(msUntilDue([{ enabled: false, nextCheckAt: now + 1000 }], now), null, "停着的不会被查，不用等它");
  assert.equal(
    msUntilDue([{ enabled: true, nextCheckAt: now + 6 * HOUR }, { enabled: false, nextCheckAt: now + 1000 }, { enabled: true, nextCheckAt: now + HOUR }], now),
    HOUR - DUE_SOON_MS,
    "取最近的一条",
  );
  assert.equal(msUntilDue([{ enabled: true, nextCheckAt: now - 5_000 }, { enabled: true, nextCheckAt: now + HOUR }], now), 0, "已经有到点的");
  // 和 dueSoon 一个口径：等完这么久，dueSoon 正好成立
  const f = { enabled: true, nextCheckAt: now + 90_000 };
  const wait = msUntilDue([f], now)!;
  assert.equal(dueSoon(f, now + wait - 1), false);
  assert.equal(dueSoon(f, now + wait), true);
});

test("手动检查之后的提示：分享不会更新的订阅找到候选要说找到了，没找到说没找到新链接；别的照旧", () => {
  const pending = (code: string) => ({ code, password: "", url: "u", title: "t", relation: "same-folder" as const, ownerId: "", files: [], total: 1, at: 0 });
  const frozen = { name: "凡人", frozen: true, pending: [pending("a")] };
  const run = (over: Record<string, unknown> = {}) => ({ at: 0, added: [], skipped: [], generated: 0, ...over });
  // 真机（2026-11-27）：「先问我」找到了一条候选，提示却是「没有新增」
  assert.deepEqual(checkOutcome(frozen, { pending: [pending("b"), pending("a")] }, null), { tone: "info", text: "「凡人」找到 1 条像是新一期的链接，看一眼再决定转不转存" });
  assert.deepEqual(checkOutcome(frozen, { pending: [pending("a")] }, null), { tone: "info", text: "「凡人」没有找到新的链接" });
  // 这次没去找、订阅上留了一句为什么（等确认的攒满了、名字里拿不出片名）：照着说，不说成「没有找到」
  const note = "等你确认的链接已有 10 条，先不找新的：处理掉几条再接着找";
  assert.deepEqual(checkOutcome(frozen, { pending: [pending("a")], status: "idle", lastError: note }, null), { tone: "info", text: `「凡人」${note}` });
  // 找到了新候选的照旧说找到了；出错状态下订阅上的那句是错误，不当说明用
  assert.match(checkOutcome(frozen, { pending: [pending("b"), pending("a")], status: "idle", lastError: note }, null).text, /找到 1 条/);
  assert.deepEqual(checkOutcome(frozen, { pending: [pending("a")], status: "error", lastError: "网盘空间不足" }, null), { tone: "info", text: "「凡人」没有找到新的链接" });
  assert.deepEqual(checkOutcome({ name: "宝珠", pending: [] }, { pending: [] }, null), { tone: "info", text: "「宝珠」没有新增" });
  assert.deepEqual(checkOutcome(frozen, { pending: [] }, run({ added: ["a", "b"], generated: 2 })), { tone: "success", text: "「凡人」新增 2 个，生成 2 个 strm" });
  assert.deepEqual(checkOutcome(frozen, { pending: [] }, run({ error: "搜索出错" })), { tone: "error", text: "「凡人」检查出错：搜索出错" });
  assert.deepEqual(checkOutcome(frozen, { pending: [] }, run({ skipped: ["x"] })), { tone: "info", text: "「凡人」有 1 项变化被跳过，详情见最近动态" });
});
