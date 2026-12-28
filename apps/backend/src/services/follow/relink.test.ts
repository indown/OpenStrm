/**
 * 一条新链接对一条订阅意味着什么（relink.ts）：关系、落点、新旧。
 * 文件名和三种发法都照 2026-11-27 真机看到的写（.claude/plans/follow-115.md、drive-notes.md 的 115 一节）。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/services/follow/relink.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ShareFollowEntry } from "@openstrm/shared";
import type { ListedEntry } from "./diff.js";
import { episodeLabel, knownProgress, looseEpisode, nameTitles, pathTitles, planRelink, planSupplement, quickRelation, strictEpisode, videosFirst, type RelinkInput } from "./relink.js";

const ep = (n: number) => `凡人修仙传 - S01E${String(n).padStart(2, "0")} - 标题${n}`;

/** 订阅盯的是剧的目录：里面一个 Season 1（1～count 集，各带一个 nfo）、tvshow.nfo、poster.jpg */
function known(count = 114): ShareFollowEntry[] {
  const out: ShareFollowEntry[] = [
    { path: "Season 1", isDir: true, id: "D1" },
    { path: "tvshow.nfo", isDir: false, id: "T1", sha1: "sha-tvshow" },
    { path: "poster.jpg", isDir: false, id: "P1", sha1: "sha-poster" },
  ];
  for (let n = 1; n <= count; n++) {
    out.push({ path: `Season 1/${ep(n)}.mp4`, isDir: false, id: `F${n}`, sha1: `sha-v${n}`, size: 2_000_000_000 });
    out.push({ path: `Season 1/${ep(n)}.nfo`, isDir: false, id: `N${n}`, sha1: `sha-n${n}`, size: 5000 });
  }
  return out;
}

const dir = (path: string, id: string): ListedEntry => ({ path, isDir: true, id });
const file = (path: string, id: string, sha1 = `sha-${id}`, size = 2_000_000_000): ListedEntry => ({ path, isDir: false, id, sha1, size });

const base = (over: Partial<RelinkInput>): RelinkInput => ({
  known: known(),
  scope: [""],
  sharerId: "u-zrk",
  sources: { titles: [], names: ["凡人修仙传 (2020)"] },
  link: { ownerId: "u-zrk", title: "凡人修仙传 (2020)" },
  entries: [],
  rootIsWatched: false,
  ...over,
});

const paths = (list: ListedEntry[]) => list.map((e) => e.path);

test("认季集：明写的、只有一个数字的、认不出的；附属文件和视频一个认法", () => {
  assert.deepEqual(strictEpisode("凡人修仙传 - S01E113 - 星海飞驰37.mp4"), { season: 1, from: 113, to: 113 });
  assert.deepEqual(strictEpisode("凡人修仙传 EP143_外海风云.mp4"), { season: null, from: 143, to: 143 });
  assert.deepEqual(strictEpisode("牧神记 EP31.mp4"), { season: null, from: 31, to: 31 });
  assert.deepEqual(strictEpisode("S01E18.2026.1080p.Disney+.WEB-DL.H264.AAC.mkv"), { season: 1, from: 18, to: 18 });
  assert.deepEqual(strictEpisode("凡人修仙传 - S01E113 - 星海飞驰37.nfo"), { season: 1, from: 113, to: 113 });
  assert.equal(strictEpisode("凡人 138.mp4"), null, "没有季集标记：明写的认法不认");
  assert.equal(strictEpisode("tvshow.nfo"), null);
  assert.equal(strictEpisode("poster.jpg"), null);

  assert.deepEqual(looseEpisode("凡人 138.mp4"), { season: null, from: 138, to: 138, loose: true });
  assert.equal(looseEpisode("24.mp4")?.from, 24);
  assert.equal(looseEpisode("牧神记 4k 高清 20.2160p.mp4")?.from, 20, "4k、2160p 不是集数");
  assert.equal(looseEpisode("凡人 140 4K.mp4")?.from, 140);
  assert.equal(looseEpisode("凡人修仙传 2020 143.mp4")?.from, 143, "还有别的数字时年份不算");
  assert.equal(looseEpisode("花絮.mp4"), null);

  assert.equal(episodeLabel({ season: 1, from: 113, to: 113 }), "S01E113");
  assert.equal(episodeLabel({ season: null, from: 143, to: 143 }), "第 143 集");
  assert.equal(episodeLabel({ season: 1, from: 1, to: 2 }), "S01E01-E02");
  assert.equal(episodeLabel({ season: null, from: 0, to: 0, date: "2026-11-27" }), "2026-11-27");
});

test("文件名里的片名：只有数字和季集标记的没有片名；扩展名不算片名；没写片名的看上级目录（季目录、花絮目录不算）", () => {
  assert.ok(nameTitles("凡人修仙传 EP143_外海风云.mp4").includes("凡人修仙传"));
  assert.ok(nameTitles("凡人 138.mp4").includes("凡人"));
  assert.deepEqual(nameTitles("24.mp4"), []);
  assert.deepEqual(nameTitles("S01E18.2026.1080p.Disney+.WEB-DL.H264.AAC.mkv"), []);
  // 年份后面没有别的标记时，扩展名不能被当成片名的一种写法：不然所有这样的文件都「同名」
  assert.deepEqual(nameTitles("流浪地球2 (2023).mkv"), ["流浪地球2", "流浪地球"], "末尾粘着数字的两种写法都算");
  assert.deepEqual(nameTitles("阿凡达 (2009).mkv"), ["阿凡达"]);
  assert.ok(!nameTitles("凡人 138.mp4").some((t) => t.includes("mp4")));

  assert.deepEqual(pathTitles("A剧/Season 1/S01E01.mkv"), ["a剧"]);
  assert.deepEqual(pathTitles("A剧/Extras/01.mkv"), ["a剧"]);
  assert.deepEqual(pathTitles("Season 1/S01E01.mkv"), [], "一路上都没写片名");
  assert.deepEqual(pathTitles("A剧/B剧 - S01E01.mkv"), ["b剧"], "自己写了就用自己的");
});

test("盯的目录里不止一部剧：见没见过按各自的片名算，B 剧的第 5 集不因为 A 剧有第 5 集就算见过", () => {
  const mk = (show: string, id: string, n: number): ShareFollowEntry => ({ path: `${show}/${show} - S01E0${n}.mkv`, isDir: false, id: `${id}${n}`, sha1: `sha-${id}${n}` });
  const two: ShareFollowEntry[] = [
    { path: "A剧", isDir: true, id: "DA" },
    { path: "B剧", isDir: true, id: "DB" },
    ...[1, 2, 3, 4, 5].map((n) => mk("A剧", "a", n)),
    ...[1, 2, 3, 4].map((n) => mk("B剧", "b", n)),
  ];
  const entries: ListedEntry[] = [
    dir("A剧", "DA"),
    dir("B剧", "DB"),
    file("B剧/B剧 - S01E05.mkv", "b5"),
    // A 剧的第 5 集换了个版本：见过
    file("A剧/A剧.S01E05.2160p.mkv", "a5v2"),
  ];
  const plan = planRelink(base({ known: two, sources: { titles: [], names: [] }, entries, rootIsWatched: true, link: { ownerId: "u-zrk", title: "合集" } }));
  assert.deepEqual(paths(plan.added), ["B剧/B剧 - S01E05.mkv"]);
  assert.equal(plan.skipped.versions, 1);
  assert.deepEqual(knownProgress(two, { titles: [], names: [] }), { topSeason: null, maxEpisode: 0, firstGap: null }, "不止一部：标题上的集数说不准是哪部的，找新链接时不拿它筛");

  // 订阅里原来只有 A 剧，同一个文件夹里新放进来 B 剧：B 剧的第 5 集是新的（不能因为订阅里只有一部就当成 A 剧的第 5 集）
  const onlyA = two.filter((e) => !e.path.startsWith("B剧"));
  const plan3 = planRelink(base({ known: onlyA, sources: { titles: [], names: [] }, entries: [dir("A剧", "DA"), file("A剧/B剧 - S01E05.mkv", "b5")], rootIsWatched: true, link: { ownerId: "u-zrk", title: "合集" } }));
  assert.deepEqual(paths(plan3.added), ["A剧/B剧 - S01E05.mkv"]);
  assert.equal(plan3.skipped.versions, 0);

  // 文件名里都没写片名、靠目录名分的也一样
  const bare: ShareFollowEntry[] = [
    { path: "A剧", isDir: true, id: "DA" },
    { path: "B剧", isDir: true, id: "DB" },
    ...[1, 2, 3].map((n) => ({ path: `A剧/S01E0${n}.mkv`, isDir: false, id: `xa${n}`, sha1: `sxa${n}` })),
    ...[1, 2, 3, 4, 5].map((n) => ({ path: `B剧/S01E0${n}.mkv`, isDir: false, id: `xb${n}`, sha1: `sxb${n}` })),
  ];
  const plan2 = planRelink(base({ known: bare, sources: { titles: [], names: [] }, entries: [dir("A剧", "DA"), dir("B剧", "DB"), file("A剧/S01E04.mkv", "xa4"), file("B剧/S01E05.1080p.mkv", "xb5v2")], rootIsWatched: true, link: { ownerId: "u-zrk", title: "合集" } }));
  assert.deepEqual(paths(plan2.added), ["A剧/S01E04.mkv"]);
  assert.equal(plan2.skipped.versions, 1);
});

test("电影合集：片名末尾的数字撞了也是另一部，照样要；同一部换了版本的不再存；猜出来的数字不当集数给人看", () => {
  const movies: ShareFollowEntry[] = [
    { path: "流浪地球2 (2023).mkv", isDir: false, id: "m1", sha1: "s1" },
    { path: "阿凡达 (2009).mkv", isDir: false, id: "m2", sha1: "s2" },
  ];
  const entries: ListedEntry[] = [
    file("流浪地球2 (2023).mkv", "m1", "s1"),
    file("阿凡达 (2009).mkv", "m2", "s2"),
    file("疯狂动物城2 (2025).mkv", "m3"),
    file("流浪地球2 (2023) 4K.mkv", "m4"),
    file("没有数字的新片.mkv", "m5"),
  ];
  const plan = planRelink(base({ known: movies, sources: { titles: ["科幻合集"], names: [] }, entries, rootIsWatched: true, link: { ownerId: "u-zrk", title: "科幻合集" } }));
  assert.deepEqual(paths(plan.added), ["没有数字的新片.mkv", "疯狂动物城2 (2025).mkv"]);
  assert.equal(plan.skipped.versions, 1, "流浪地球2 的 4K 版");
  assert.equal(plan.episodes.size, 0);
});

test("新链接里用别的剧名的目录装着没写片名的文件：不是这部剧，不要", () => {
  const plan = planRelink(
    base({ known: known(142), link: { ownerId: "u-zrk", title: "本周更新" }, entries: [dir("牧神记", "X1"), file("牧神记/EP31.mp4", "X2"), dir("凡人修仙传", "X3"), file("凡人修仙传/EP143.mp4", "X4")] }),
  );
  assert.deepEqual(paths(plan.added), ["Season 1/EP143.mp4"]);
  assert.equal(plan.skipped.otherTitles, 1);
});

test("同文件夹再分享：新链接里是同一个文件夹（id 相同），只要没见过的集和它们的附属文件，落在原来的位置", () => {
  // 新链接的根是剧的目录（订阅盯的那个，它自己的 id 不在快照里），里面的 Season 1 和旧文件 id 都没变
  const entries: ListedEntry[] = [
    dir("凡人修仙传 (2020)", "SHOW"),
    dir("凡人修仙传 (2020)/Season 1", "D1"),
    file("凡人修仙传 (2020)/tvshow.nfo", "T1", "sha-tvshow-rescraped"),
    ...known()
      .filter((e) => e.path.startsWith("Season 1/"))
      .map((e) => file(`凡人修仙传 (2020)/${e.path}`, e.id!, e.sha1)),
    file(`凡人修仙传 (2020)/Season 1/${ep(115)}.mp4`, "F115"),
    file(`凡人修仙传 (2020)/Season 1/${ep(115)}.nfo`, "N115"),
    file(`凡人修仙传 (2020)/Season 1/${ep(116)}.mp4`, "F116"),
    file("凡人修仙传 (2020)/season01-poster.jpg", "SP01"),
  ];
  const plan = planRelink(base({ entries }));
  assert.equal(plan.relation, "same-folder");
  assert.deepEqual(paths(plan.added), [`Season 1/${ep(115)}.mp4`, `Season 1/${ep(115)}.nfo`, `Season 1/${ep(116)}.mp4`, "season01-poster.jpg"]);
  assert.equal(plan.added[0].id, "F115", "转存用新链接里的 id");
  assert.equal(episodeLabel(plan.episodes.get(`Season 1/${ep(115)}.mp4`)!), "S01E115");
  assert.deepEqual(plan.skipped, { versions: 0, unknown: [], otherTitles: 0 }, "重刮过的 tvshow.nfo 同名、不再来一份，也不算跳过");
});

test("同文件夹：从订阅盯的目录直接列（拿它的 id 在新链接里列得出来），路径原样", () => {
  const entries: ListedEntry[] = [dir("Season 1", "D1"), file(`Season 1/${ep(114)}.mp4`, "F114", "sha-v114"), file(`Season 1/${ep(115)}.mp4`, "F115")];
  const plan = planRelink(base({ entries, rootIsWatched: true, sharerId: "", link: { title: "随便什么标题" } }));
  assert.equal(plan.relation, "same-folder", "不靠分享者、不靠片名");
  assert.deepEqual(paths(plan.added), [`Season 1/${ep(115)}.mp4`]);
});

test("同文件夹：新出现的一季整个目录转存，里面的条目一起记下；旧集换个新目录放的整个跳过", () => {
  const s2 = [dir("Season 2", "D2"), file("Season 2/凡人修仙传 - S02E01 - 新篇.mp4", "G1"), file("Season 2/凡人修仙传 - S02E01 - 新篇.nfo", "GN1")];
  // 「4K 重制」是个新目录，里面全是见过的集（文件换了）
  const remaster = [dir("4K 重制", "D4K"), file(`4K 重制/${ep(1)}.mp4`, "R1"), file(`4K 重制/${ep(2)}.mp4`, "R2")];
  const plan = planRelink(base({ entries: [dir("Season 1", "D1"), ...s2, ...remaster], rootIsWatched: true }));
  assert.deepEqual(paths(plan.added), ["Season 2"]);
  assert.equal(plan.added[0].isDir, true);
  assert.deepEqual(paths(plan.covered), ["Season 2/凡人修仙传 - S02E01 - 新篇.mp4", "Season 2/凡人修仙传 - S02E01 - 新篇.nfo"]);
  assert.equal(plan.skipped.versions, 2);
});

test("同文件夹：见过的集换了文件名和文件（重压的版本）不再存一份；没有季集的新文件照原来追更的规矩要", () => {
  const entries: ListedEntry[] = [
    dir("Season 1", "D1"),
    file("Season 1/凡人修仙传.S01E05.2160p.HEVC.mkv", "V5"),
    file("Season 1/凡人修仙传 特别企划.mp4", "X1"),
  ];
  const plan = planRelink(base({ entries, rootIsWatched: true }));
  assert.deepEqual(paths(plan.added), ["Season 1/凡人修仙传 特别企划.mp4"]);
  assert.equal(plan.skipped.versions, 1);
});

test("只装新一集的分享（同一个分享者）：根就是一个文件，落到同一季最后一集所在的目录", () => {
  const plan = planRelink(base({ known: known(142), link: { ownerId: "u-zrk", title: "凡人修仙传 EP143_外海风云.mp4" }, entries: [file("凡人修仙传 EP143_外海风云.mp4", "E143")] }));
  assert.equal(plan.relation, "same-sharer");
  assert.deepEqual(paths(plan.added), ["Season 1/凡人修仙传 EP143_外海风云.mp4"]);
  assert.equal(episodeLabel(plan.episodes.get(plan.added[0].path)!), "第 143 集");
});

test("只有一个数字的文件名：接在见过的最大集数后面才算数，差太远的不要", () => {
  const near = planRelink(base({ known: known(137), link: { ownerId: "u-zrk", title: "凡人 138.mp4" }, entries: [file("凡人 138.mp4", "L138")] }));
  assert.equal(near.relation, "same-sharer", "「凡人」是「凡人修仙传」的开头，算同一部");
  assert.deepEqual(paths(near.added), ["Season 1/凡人 138.mp4"]);

  const far = planRelink(base({ known: known(137), link: { ownerId: "u-zrk", title: "凡人 500.mp4" }, entries: [file("凡人 500.mp4", "L500")] }));
  assert.deepEqual(far.added, []);
  assert.deepEqual(far.skipped.unknown, ["凡人 500.mp4"]);

  const seen = planRelink(base({ known: known(137), link: { ownerId: "u-zrk", title: "凡人 120.mp4" }, entries: [file("凡人 120.mp4", "L120")] }));
  assert.deepEqual(seen.added, []);
  assert.equal(seen.skipped.versions, 1, "第 120 集见过");

  // 文件名里什么片名都没有：靠分享标题 / 帖子标题
  const bare = planRelink(base({ known: known(137), link: { ownerId: "u-zrk", title: "138.mp4", hintTitle: "凡人修仙传 (2020) 更新 138" }, entries: [file("138.mp4", "B138")] }));
  assert.deepEqual(paths(bare.added), ["Season 1/138.mp4"]);
  const noHint = planRelink(base({ known: known(137), link: { ownerId: "u-zrk", title: "138.mp4" }, entries: [file("138.mp4", "B138")] }));
  assert.equal(noHint.relation, "unrelated", "哪儿都没写片名");
  assert.deepEqual(noHint.added, []);
});

test("换了文件夹重新分享、多数旧集的文件也换了：按季集对，只要没见过的集；三个以上 sha1 相同算同一批文件", () => {
  // 新文件夹：目录和文件的 id 全是新的；114 集里只有 3 集的 sha1 没变
  const entries: ListedEntry[] = [dir("凡人修仙传 (2020)", "NEWSHOW"), dir("凡人修仙传 (2020)/Season 1", "NEWD1")];
  for (let n = 1; n <= 114; n++) entries.push(file(`凡人修仙传 (2020)/Season 1/${ep(n)}.mp4`, `NV${n}`, n <= 3 ? `sha-v${n}` : `sha-new-v${n}`));
  entries.push(file(`凡人修仙传 (2020)/Season 1/${ep(115)}.mp4`, "NV115"), file(`凡人修仙传 (2020)/Season 1/${ep(115)}.nfo`, "NN115"));
  entries.push(file("凡人修仙传 (2020)/tvshow.nfo", "NT", "sha-tvshow-new"));
  // 换了分享者也认：同一批文件
  const plan = planRelink(base({ entries, link: { ownerId: "u-other", title: "凡人修仙传 (2020)" } }));
  assert.equal(plan.relation, "same-files");
  assert.deepEqual(paths(plan.added), [`Season 1/${ep(115)}.mp4`, `Season 1/${ep(115)}.nfo`]);
  assert.equal(plan.skipped.versions, 111, "114 集里 3 集文件没变，其余 111 集换了版本");

  // 一集 sha1 都对不上，但是同一个分享者：照样只要第 115 集
  const all = entries.map((e) => (e.sha1?.startsWith("sha-v") ? { ...e, sha1: `x-${e.sha1}` } : e));
  const sharer = planRelink(base({ entries: all }));
  assert.equal(sharer.relation, "same-sharer");
  assert.deepEqual(paths(sharer.added), [`Season 1/${ep(115)}.mp4`, `Season 1/${ep(115)}.nfo`]);
});

test("整个文件夹搬了个地方再分享：目录的 id 和名字都变了、文件还是原来那些，靠文件认出来，落到订阅原来的目录名下", () => {
  // 真机（2026-11-27，swz1ptm3zrk → swzc5m83zrk）：剧目录从「凡人修仙传（2020）」换成了「凡人修仙传 (2020)」、两层目录的 id 都变了，
  // 113 集的 id 和 sha1 一个没变；新文件夹里多了第 114 集和几张剧目录下的图
  const OLD = "凡人修仙传（2020）";
  const NEW = "凡人修仙传 (2020)";
  const moved: ShareFollowEntry[] = [{ path: OLD, isDir: true, id: "OLD-SHOW" }, ...known().map((e) => ({ ...e, path: `${OLD}/${e.path}` }))];
  const entries: ListedEntry[] = [
    dir(NEW, "NEW-SHOW"),
    dir(`${NEW}/Season 1`, "NEW-D1"),
    file(`${NEW}/tvshow.nfo`, "T1", "sha-tvshow"),
    file(`${NEW}/backdrop.jpg`, "B1"),
  ];
  for (let n = 1; n <= 114; n++) entries.push(file(`${NEW}/Season 1/${ep(n)}.mp4`, `F${n}`, `sha-v${n}`), file(`${NEW}/Season 1/${ep(n)}.nfo`, `N${n}`, `sha-n${n}`));
  entries.push(file(`${NEW}/Season 1/${ep(115)}.mp4`, "F115"), file(`${NEW}/Season 1/${ep(115)}.nfo`, "N115"));
  const plan = planRelink(base({ known: moved, entries }));
  assert.equal(plan.relation, "same-folder");
  assert.deepEqual(paths(plan.added), [`${OLD}/backdrop.jpg`, `${OLD}/Season 1/${ep(115)}.mp4`, `${OLD}/Season 1/${ep(115)}.nfo`]);
  assert.deepEqual(plan.skipped, { versions: 0, unknown: [], otherTitles: 0 });
});

test("给人看的摘要里视频排前面，各自原来的先后不变", () => {
  const list = ["season02-poster.jpg", "Season 1/a - S01E02-thumb.jpg", "Season 1/a - S01E02.mp4", "Season 1/a - S01E02.nfo", "Season 1/a - S01E01.mkv", "Season 2"];
  assert.deepEqual(videosFirst(list, (p) => p), ["Season 1/a - S01E02.mp4", "Season 1/a - S01E01.mkv", "season02-poster.jpg", "Season 1/a - S01E02-thumb.jpg", "Season 1/a - S01E02.nfo", "Season 2"]);
  assert.deepEqual(videosFirst([{ path: "x.nfo" }, { path: "x.mkv" }], (e) => e.path), [{ path: "x.mkv" }, { path: "x.nfo" }]);
  assert.deepEqual(videosFirst([], (p: string) => p), []);
});

test("换了文件夹、同时多了新一季：新一季的目录跟着认出来的那一级走", () => {
  const entries: ListedEntry[] = [dir("凡人修仙传 (2020)", "NEWSHOW"), dir("凡人修仙传 (2020)/Season 1", "NEWD1"), dir("凡人修仙传 (2020)/Season 2", "NEWD2")];
  for (let n = 1; n <= 114; n++) entries.push(file(`凡人修仙传 (2020)/Season 1/${ep(n)}.mp4`, `NV${n}`, `sha-new-v${n}`));
  entries.push(file("凡人修仙传 (2020)/Season 2/凡人修仙传 - S02E01 - 新篇.mp4", "NS2"));
  const plan = planRelink(base({ entries }));
  assert.equal(plan.relation, "same-sharer");
  assert.deepEqual(paths(plan.added), ["Season 2"], "外面那层对上了订阅盯的目录，Season 2 是它下面新出现的目录");
  assert.deepEqual(paths(plan.covered), ["Season 2/凡人修仙传 - S02E01 - 新篇.mp4"]);
});

test("同一个分享者发的另一部剧：无关，什么都不要", () => {
  const plan = planRelink(base({ link: { ownerId: "u-zrk", title: "牧神记 EP31.mp4" }, entries: [file("牧神记 EP31.mp4", "M31")] }));
  assert.equal(plan.relation, "unrelated");
  assert.deepEqual(plan.added, []);
});

test("一个分享里好几部剧：只要片名对得上的，写着别的片名的数一下", () => {
  const plan = planRelink(
    base({
      known: known(142),
      link: { ownerId: "u-zrk", title: "本周更新" },
      entries: [file("凡人修仙传 EP143.mp4", "E143"), file("牧神记 EP31.mp4", "M31"), file("仙逆 EP70.mp4", "X70")],
    }),
  );
  assert.equal(plan.relation, "same-sharer");
  assert.deepEqual(paths(plan.added), ["Season 1/凡人修仙传 EP143.mp4"]);
  assert.equal(plan.skipped.otherTitles, 2);
});

test("别的来源：片名对得上、分享者不同、文件没有重叠", () => {
  const plan = planRelink(base({ known: known(142), link: { ownerId: "u-other", title: "凡人修仙传 4K" }, entries: [file("凡人修仙传.S01E143.2160p.WEB-DL.mkv", "O143"), file("凡人修仙传.S01E142.2160p.WEB-DL.mkv", "O142")] }));
  assert.equal(plan.relation, "other-source");
  assert.deepEqual(paths(plan.added), ["Season 1/凡人修仙传.S01E143.2160p.WEB-DL.mkv"]);
  assert.equal(plan.skipped.versions, 1);
  // 订阅上不知道分享者是谁（老订阅、原链接没了）：分享者这一条不成立
  assert.equal(planRelink(base({ sharerId: "-", link: { ownerId: "u-zrk", title: "凡人修仙传" }, entries: [file("凡人修仙传 EP115.mp4", "E")] })).relation, "other-source");
});

test("一边没写季：另一边只有一季才按集数对；订阅里有两季时没写季的集说不准，当新的，落到最后一季", () => {
  const two: ShareFollowEntry[] = [
    { path: "Season 1", isDir: true, id: "D1" },
    { path: "Season 2", isDir: true, id: "D2" },
    ...Array.from({ length: 12 }, (_, i) => ({ path: `Season 1/某剧 - S01E${String(i + 1).padStart(2, "0")}.mkv`, isDir: false, id: `A${i}`, sha1: `a${i}` })),
    ...Array.from({ length: 8 }, (_, i) => ({ path: `Season 2/某剧 - S02E${String(i + 1).padStart(2, "0")}.mkv`, isDir: false, id: `B${i}`, sha1: `b${i}` })),
  ];
  const plan = planRelink(base({ known: two, sources: { titles: ["某剧"], names: [] }, link: { ownerId: "u-zrk", title: "某剧 EP09.mkv" }, entries: [file("某剧 EP09.mkv", "Z9"), file("某剧 EP05.mkv", "Z5")] }));
  assert.deepEqual(paths(plan.added), ["Season 2/某剧 EP05.mkv", "Season 2/某剧 EP09.mkv"]);

  // 订阅里没写季（EP01…），新链接写了 S01：只有这一季，按集数对
  const abs: ShareFollowEntry[] = Array.from({ length: 10 }, (_, i) => ({ path: `某剧 EP${String(i + 1).padStart(2, "0")}.mkv`, isDir: false, id: `C${i}`, sha1: `c${i}` }));
  const same = planRelink(base({ known: abs, sources: { titles: ["某剧"], names: [] }, link: { ownerId: "u-zrk", title: "某剧" }, entries: [file("某剧.S01E10.mkv", "Y10"), file("某剧.S01E11.mkv", "Y11")] }));
  assert.deepEqual(paths(same.added), ["某剧.S01E11.mkv"]);
  assert.equal(same.skipped.versions, 1);
});

test("范围：订阅只追某几个目录的，落在别处的不要", () => {
  const entries: ListedEntry[] = [dir("Season 1", "D1"), file(`Season 1/${ep(115)}.mp4`, "F115"), file("新海报.jpg", "NP"), dir("Season 2", "D2"), file("Season 2/凡人修仙传 - S02E01.mp4", "G1")];
  const plan = planRelink(base({ entries, rootIsWatched: true, scope: ["Season 1"] }));
  assert.deepEqual(paths(plan.added), [`Season 1/${ep(115)}.mp4`]);
  assert.deepEqual(plan.covered, []);
});

test("按日期播的按日期对", () => {
  const daily: ShareFollowEntry[] = [
    { path: "某综艺.2026-11-20.mp4", isDir: false, id: "d1", sha1: "s1" },
    { path: "某综艺.2026-11-27.mp4", isDir: false, id: "d2", sha1: "s2" },
  ];
  const plan = planRelink(base({ known: daily, sources: { titles: ["某综艺"], names: [] }, link: { ownerId: "u-zrk", title: "某综艺" }, entries: [file("某综艺.2026-11-27.1080p.mp4", "n1"), file("某综艺.2026-12-04.1080p.mp4", "n2")] }));
  assert.deepEqual(paths(plan.added), ["某综艺.2026-12-04.1080p.mp4"]);
  assert.equal(plan.skipped.versions, 1);
});

test("只看根目录先判断一眼：同文件夹、同分享者看得出来；整包分享的根只有一个目录，凭目录名和分享者", () => {
  const input = { known: known(), sharerId: "u-zrk", sources: { titles: [], names: ["凡人修仙传 (2020)"] } };
  assert.equal(quickRelation({ ...input, link: { ownerId: "u-other", title: "x" }, rootEntries: [dir("Season 1", "D1")] }), "same-folder");
  assert.equal(quickRelation({ ...input, link: { ownerId: "u-zrk", title: "凡人修仙传 (2020)" }, rootEntries: [dir("凡人修仙传 (2020)", "NEW")] }), "same-sharer");
  assert.equal(quickRelation({ ...input, link: { ownerId: "u-other", title: "凡人修仙传 (2020)" }, rootEntries: [dir("凡人修仙传 (2020)", "NEW")] }), "other-source");
  assert.equal(quickRelation({ ...input, link: { ownerId: "u-zrk", title: "牧神记" }, rootEntries: [dir("牧神记", "NEW")] }), "unrelated");
});

test("被盯的那个目录自己的 id：快照里没有它（快照从它里面记起），新链接里看到这个 id 就是同一个文件夹，不靠分享者和片名", () => {
  const input = { known: known(), sharerId: "-", sources: { titles: [], names: ["凡人修仙传 (2020)"] } };
  // 同一个文件夹再分享最常见的样子：根就是被盯的那个目录。只凭根目录也认得出，目录改了名、不知道分享者是谁都不碍事
  assert.equal(quickRelation({ ...input, watchId: "SHOW", link: { ownerId: "u-any", title: "换了个名字" }, rootEntries: [dir("换了个名字", "SHOW")] }), "same-folder");
  // 订阅盯的是分享根（没有这个 id）：照旧只能凭片名和分享者
  assert.equal(quickRelation({ ...input, link: { ownerId: "u-any", title: "凡人修仙传 (2020)" }, rootEntries: [dir("凡人修仙传 (2020)", "SHOW")] }), "other-source");
  // 同名的文件不算：只认目录
  assert.equal(quickRelation({ ...input, watchId: "SHOW", link: { ownerId: "u-any", title: "凡人修仙传 (2020)" }, rootEntries: [file("凡人修仙传 (2020).mkv", "SHOW")] }), "other-source");

  // 整棵看：被盯的目录里旧的全清走了、只留新的（id、sha1 一个都对不上），落点照样是确定的——新文件落到订阅原来的位置，不带季集的也要
  const entries: ListedEntry[] = [
    dir("凡人修仙传 第一季", "SHOW"),
    dir("凡人修仙传 第一季/Season 1", "D1-rebuilt"),
    file(`凡人修仙传 第一季/Season 1/${ep(115)}.mp4`, "F115"),
    file("凡人修仙传 第一季/新海报.jpg", "PX"),
  ];
  const plan = planRelink(base({ entries, sharerId: "-", link: { ownerId: "u-any", title: "x" }, watchId: "SHOW" }));
  assert.equal(plan.relation, "same-folder");
  assert.deepEqual(paths(plan.added), [`Season 1/${ep(115)}.mp4`, "新海报.jpg"]);
});

test("按片名找到的链接不回头补（noBackfill）：订阅开始之前的集不要，数进 older；人给的链接照旧整份算", () => {
  // 订在单集分享上，订阅只见过第 190 集。真机（2026-11-29）：同一个分享者以前发的整包会被当成 340 个「没见过」，自动转存 200 GB 上下
  const knownOne: ShareFollowEntry[] = [{ path: "凡人修仙传.S01E190.第190集.2160p.mkv", isDir: false, id: "K190", sha1: "sha-k190" }];
  const older = file("凡人修仙传.S01E189.第189集.2160p.mkv", "X189");
  const newer = file("凡人修仙传.S01E191.第191集.2160p.mkv", "X191");
  const one = (entries: ListedEntry[], noBackfill: boolean) => planRelink(base({ known: knownOne, entries, noBackfill }));
  assert.deepEqual(paths(one([newer], true).added), ["凡人修仙传.S01E191.第191集.2160p.mkv"]);
  const back = one([older], true);
  assert.deepEqual(paths(back.added), []);
  assert.equal(back.skipped.older, 1);
  assert.equal(back.relation, "same-sharer", "关系照旧，只是没有要续的");
  assert.deepEqual(paths(one([older], false).added), ["凡人修仙传.S01E189.第189集.2160p.mkv"], "人给的链接不限：想补哪一集自己贴");
  assert.equal(one([older], false).skipped.older, undefined);

  // 以前发的整包：订阅之前的旧集一集都不要；包里更新的照样要，连同它的附属文件
  const pack: ListedEntry[] = [dir("凡人修仙传 (2020)", "PK"), dir("凡人修仙传 (2020)/Season 1", "PK1")];
  for (const n of [1, 2, 3, 189, 191]) pack.push(file(`凡人修仙传 (2020)/Season 1/${ep(n)}.mp4`, `P${n}`), file(`凡人修仙传 (2020)/Season 1/${ep(n)}.nfo`, `PN${n}`));
  const plan = one(pack, true);
  assert.deepEqual(paths(plan.added), [`${ep(191)}.mp4`, `${ep(191)}.nfo`]);
  assert.equal(plan.skipped.older, 4);
  assert.equal(one(pack, false).added.filter((e) => e.path.endsWith(".mp4")).length, 5);

  // 和「最早一集」比，不和「最新一集」比：候选是新的先看，续上第 195 集之后，夹在中间的 191～194 还得能续
  const after195 = [...knownOne, { path: "凡人修仙传.S01E195.第195集.2160p.mkv", isDir: false, id: "K195", sha1: "sha-k195" }];
  assert.deepEqual(paths(planRelink(base({ known: after195, entries: [newer], noBackfill: true })).added), ["凡人修仙传.S01E191.第191集.2160p.mkv"]);
  assert.deepEqual(paths(planRelink(base({ known: after195, entries: [older], noBackfill: true })).added), []);
});

test("不回头补：同一个文件夹里，订阅之前的旧集和它的附属文件不要；中间缺的、更新的、不带季集的新文件照样要；新目录里装着旧集的不整个搬", () => {
  // 订阅见过第 50～124 集，其中缺第 100 集
  const k = known(124).filter((e) => {
    const n = Number(/S01E(\d+) /.exec(e.path)?.[1] ?? 999);
    return n === 999 || (n >= 50 && n !== 100);
  });
  const entries: ListedEntry[] = [
    dir("Season 1", "D1"),
    file(`Season 1/${ep(49)}.mp4`, "F49"),
    file(`Season 1/${ep(49)}.nfo`, "N49"),
    file(`Season 1/${ep(100)}.mp4`, "F100"),
    file(`Season 1/${ep(100)}.nfo`, "N100"),
    file(`Season 1/${ep(125)}.mp4`, "F125"),
    file(`Season 1/${ep(125)}.nfo`, "N125"),
    file("season01-poster.jpg", "SP"),
    dir("补档", "BD"),
    file(`补档/${ep(49)}.mp4`, "B49"),
  ];
  const plan = planRelink(base({ known: k, entries, rootIsWatched: true, noBackfill: true }));
  assert.equal(plan.relation, "same-folder");
  assert.deepEqual(paths(plan.added), [`Season 1/${ep(100)}.mp4`, `Season 1/${ep(100)}.nfo`, `Season 1/${ep(125)}.mp4`, `Season 1/${ep(125)}.nfo`, "season01-poster.jpg"]);
  assert.equal(plan.skipped.older, 2, "两处的第 49 集");
  const all = paths(planRelink(base({ known: k, entries, rootIsWatched: true })).added);
  assert.ok(all.includes(`Season 1/${ep(49)}.mp4`) && all.includes(`Season 1/${ep(49)}.nfo`) && all.includes("补档"), "不限的时候（人给的链接）旧集和整个新目录都要");
});

test("订阅开始之前怎么算：比那一季见过的最早一集还早；没见过的季比见过的最早一季还早；特别篇只和特别篇比；按日期的比日期；中间缺的、说不准的都不算", () => {
  const sources = { titles: [], names: ["某剧"] };
  const vid = (name: string, i: number): ShareFollowEntry => ({ path: name, isDir: false, id: `K${i}`, sha1: `sha-k${i}` });
  /** 订阅见过这些文件时，新链接根下的这个文件（同一个分享者发的）要不要 */
  const taken = (knownNames: string[], name: string): boolean => {
    const plan = planRelink({ known: knownNames.map(vid), scope: [""], sharerId: "u1", sources, link: { ownerId: "u1", title: "某剧" }, entries: [file(name, "NEW")], rootIsWatched: false, noBackfill: true });
    assert.equal(plan.added.length + (plan.skipped.older ?? 0), 1, `${name}：要么要、要么算订阅之前的`);
    return plan.added.length === 1;
  };
  const s1 = ["某剧 - S01E05.mkv", "某剧 - S01E07.mkv"];
  assert.equal(taken(s1, "某剧 - S01E08.mkv"), true);
  assert.equal(taken(s1, "某剧 - S01E06.mkv"), true, "中间缺的那一集照样补");
  assert.equal(taken(s1, "某剧 - S01E04.mkv"), false);
  assert.equal(taken(s1, "某剧 - S01E04-E05.mkv"), true, "一个文件两集，有一集不早于最早那一集就要");
  assert.equal(taken(s1, "某剧 - S02E01.mkv"), true, "新一季");
  assert.equal(taken(["某剧 - S02E01.mkv", "某剧 - S02E02.mkv"], "某剧 - S01E09.mkv"), false, "比见过的最早一季还早的季");
  assert.equal(taken(["某剧 - S01E01.mkv", "某剧 - S03E01.mkv"], "某剧 - S02E01.mkv"), true, "夹在中间的季");
  assert.equal(taken(s1, "某剧 EP04.mkv"), false, "没写季的，和订阅最早的那一季比");
  assert.equal(taken(s1, "某剧 EP06.mkv"), true);
  assert.equal(taken(["某剧 EP05.mkv"], "某剧 - S01E04.mkv"), false, "订阅没写季、新链接只有一季，按集数比");
  assert.equal(taken(["某剧 EP05.mkv"], "某剧 - S01E06.mkv"), true);
  // 订阅只有一季时，没写季的和这一季是同一套编号，一起找最早的一集（续上过一集没写季的，不能把它当成新的起点）
  assert.equal(taken(["某剧 - S01E01.mkv", "某剧 EP20.mkv"], "某剧 EP07.mkv"), true);
  assert.equal(taken(["某剧 EP01.mkv", "某剧 - S01E05.mkv"], "某剧 - S01E03.mkv"), true);
  assert.equal(taken(["某剧 EP03.mkv", "某剧 - S01E05.mkv"], "某剧 - S01E02.mkv"), false);
  // 订阅有两季：写了季的各比各的，没写季的和最早一季比
  const two = ["某剧 - S01E05.mkv", "某剧 - S02E03.mkv"];
  assert.equal(taken(two, "某剧 - S02E02.mkv"), false);
  assert.equal(taken(two, "某剧 - S02E04.mkv"), true);
  assert.equal(taken(two, "某剧 - S01E04.mkv"), false);
  assert.equal(taken(two, "某剧 EP04.mkv"), false);
  assert.equal(taken(s1, "某剧 - S00E01.mkv"), true, "没见过特别篇：说不准，不算");
  assert.equal(taken([...s1, "某剧 - S00E02.mkv"], "某剧 - S00E01.mkv"), false);
  assert.equal(taken(["某剧 2026-11-20.mkv", "某剧 2026-11-22.mkv"], "某剧 2026-11-21.mkv"), true);
  assert.equal(taken(["某剧 2026-11-20.mkv", "某剧 2026-11-22.mkv"], "某剧 2026-11-19.mkv"), false);
  assert.equal(taken([], "某剧 - S01E01.mkv"), true, "订阅什么都没见过");
});

test("订阅转过来的追更（fromSeason）：订的那一季里更早的集不算订阅之前，更早的季、特别篇照旧；人建的追更不变", () => {
  const sources = { titles: [], names: ["某剧"] };
  const vid = (name: string, i: number): ShareFollowEntry => ({ path: name, isDir: false, id: `K${i}`, sha1: `sha-k${i}` });
  /** 订阅见过这些文件时，按片名找到的链接根下的这个文件（同一个分享者发的）要不要 */
  const taken = (knownNames: string[], name: string, fromSeason: number | null): boolean => {
    const plan = planRelink({ known: knownNames.map(vid), scope: [""], sharerId: "u1", sources, link: { ownerId: "u1", title: "某剧" }, entries: [file(name, "NEW")], rootIsWatched: false, noBackfill: true, fromSeason });
    assert.equal(plan.added.length + (plan.skipped.older ?? 0) + plan.skipped.versions, 1, `${name}：要、算订阅之前的、见过的，三样占一样`);
    return plan.added.length === 1;
  };
  // 订阅入库时挑中的只是最新发的第 2 集（一集一条分享）：同一个人发的第 1 集后来才搜到
  const e2 = ["某剧.S01E02.2160p.mkv"];
  assert.equal(taken(e2, "某剧.S01E01.2160p.mkv", null), false, "人建的追更：订在第 2 集上，第 1 集是订阅之前的");
  assert.equal(taken(e2, "某剧.S01E01.2160p.mkv", 1), true, "订的是第 1 季：第 1 集照要");
  assert.equal(taken(e2, "某剧 第01集.mkv", 1), true, "没写季的：订阅只见过这一季，是同一套编号");
  assert.equal(taken(["某剧 第02集.mkv"], "某剧.S01E01.mkv", 1), true, "订阅的文件没写季也一样");
  assert.equal(taken(["某剧 第02集.mkv"], "某剧 第01集.mkv", 1), true);
  assert.equal(taken(e2, "某剧.S01E02.1080p.mkv", 1), false, "见过的集换了版本，不再存一份");
  // 订第 2 季（续到已有的追更）：第 2 季从头要，第 1 季里订阅之前的照旧不补
  const s1s2 = ["某剧.S01E05.mkv", "某剧.S01E06.mkv", "某剧.S02E02.mkv"];
  assert.equal(taken(s1s2, "某剧.S02E01.mkv", null), false);
  assert.equal(taken(s1s2, "某剧.S02E01.mkv", 2), true);
  assert.equal(taken(s1s2, "某剧.S01E04.mkv", 2), false, "更早的季照旧比那一季见过的最早一集");
  assert.equal(taken(["某剧.S02E02.mkv"], "某剧.S01E09.mkv", 2), false, "比订的那一季还早的季");
  assert.equal(taken(s1s2, "某剧 EP01.mkv", 2), false, "订阅有两季时没写季的说不准是哪一季的，照原来的比");
  assert.equal(taken([...e2, "某剧.S00E02.mkv"], "某剧.S00E01.mkv", 1), false, "特别篇只和特别篇比");
});

test("订阅追到哪了：缺的第一集（firstGap）从见过的最早一集数起；订阅转过来的这一季从第 1 集数起", () => {
  const sources = { titles: [], names: ["某剧"] };
  const of = (names: string[], fromSeason: number | null = null) => knownProgress(names.map((n, i) => ({ path: n, isDir: false, id: `K${i}` })), sources, fromSeason);
  assert.deepEqual(of(["某剧.S01E01.mkv", "某剧.S01E02.mkv", "某剧.S01E03.mkv"]), { topSeason: 1, maxEpisode: 3, firstGap: null });
  assert.deepEqual(of(["某剧.S01E05.mkv", "某剧.S01E07.mkv"]), { topSeason: 1, maxEpisode: 7, firstGap: 6 }, "中间缺的");
  assert.equal(of(["某剧.S01E02.mkv"]).firstGap, null, "人建的追更：订在第 2 集上，前面的不算缺");
  assert.equal(of(["某剧.S01E02.mkv"], 1).firstGap, 1, "订的是第 1 季：缺第 1 集");
  assert.equal(of(["某剧 第03集.mkv", "某剧 第04集.mkv"], 1).firstGap, 1, "没写季的也从第 1 集数");
  assert.equal(of(["某剧.S01E01.mkv", "某剧.S01E02.mkv"], 1).firstGap, null);
  assert.equal(of(["某剧.S01E09.mkv", "某剧.S02E02.mkv"], 2).firstGap, 1, "看最后一季");
  assert.equal(of(["某剧.S01E09.mkv", "某剧.S02E02.mkv"], 1).firstGap, null, "订的不是最后一季：按见过的最早一集数");
  assert.equal(of([], 1).firstGap, null);
});

test("订阅补集（planSupplement）：追更没见过的集要，见过的（换了版本的也是）不要；没写季的按订的那一季；附属文件跟着视频；落到这一季最后一集所在的目录", () => {
  const sources = { titles: ["某剧"], names: [] };
  const item = (name: string, attachments: string[] = []) => ({ video: file(name, `V-${name}`), attachments: attachments.map((a) => file(a, `A-${a}`, `sha-${a}`, 5000)) });
  // 订阅入库时存了第 2 集（盯分享根）：别的分享里的第 1 集、第 3 集补进来，第 2 集的另一个版本不要
  const root: ShareFollowEntry[] = [{ path: "某剧.2026.S01E02.2160p.mkv", isDir: false, id: "K2", sha1: "sha-k2" }];
  const plan = planSupplement({
    known: root,
    sources,
    season: 1,
    items: [item("某剧.2026.S01E01.2160p.mkv", ["某剧.2026.S01E01.2160p.chs.ass"]), item("某剧.2026.S01E02.1080p.mkv", ["某剧.2026.S01E02.1080p.chs.ass"]), item("某剧 第03集.mp4"), item("某剧 花絮.mp4")],
  });
  assert.deepEqual(paths(plan.added), ["某剧.2026.S01E01.2160p.mkv", "某剧.2026.S01E01.2160p.chs.ass", "某剧 第03集.mp4"]);
  assert.equal(plan.seen, 1);
  assert.deepEqual(plan.unknown, ["某剧 花絮.mp4"], "认不出是哪一集的不要");
  assert.deepEqual([...plan.episodes.values()].map(episodeLabel), ["S01E01", "S01E03"], "没写季的按订的那一季");
  assert.equal(plan.added[0].id, "V-某剧.2026.S01E01.2160p.mkv", "id 是那条分享里的，转存要用");

  // 一次给的几个文件里同一集有两份：只要头一份
  const twice = planSupplement({ known: root, sources, season: 1, items: [item("某剧.S01E01.2160p.mkv"), item("某剧.S01E01.1080p.mkv")] });
  assert.deepEqual(paths(twice.added), ["某剧.S01E01.2160p.mkv"]);
  assert.equal(twice.seen, 1);

  // 追更的文件没写季（第02集）：写了季的第 2 集也算见过
  assert.deepEqual(paths(planSupplement({ known: [{ path: "某剧 第02集.mp4", isDir: false, id: "K" }], sources, season: 1, items: [item("某剧.S01E02.mkv"), item("某剧.S01E01.mkv")] }).added), ["某剧.S01E01.mkv"]);

  // 续到已有的追更（第 1 季在 Season 1，第 2 季刚续上一集在 Season 2）：第 2 季的另一集落到 Season 2，第 1 季见过的不动
  const seasons: ShareFollowEntry[] = [
    { path: "Season 1", isDir: true, id: "D1" },
    { path: "Season 1/某剧.S01E01.mkv", isDir: false, id: "A1" },
    { path: "Season 2", isDir: true, id: "D2" },
    { path: "Season 2/某剧.S02E02.mkv", isDir: false, id: "B2" },
  ];
  const next = planSupplement({ known: seasons, sources, season: 2, items: [item("某剧.S02E01.mkv"), item("某剧.S02E02.mkv"), item("某剧 第03集.mkv")] });
  assert.deepEqual(paths(next.added), ["Season 2/某剧.S02E01.mkv", "Season 2/某剧 第03集.mkv"]);
  assert.equal(next.seen, 1);

  // 落点上已经有同名的文件：不再来一份
  assert.deepEqual(planSupplement({ known: [{ path: "某剧.S01E01.mkv", isDir: false, id: "K" }], sources, season: 1, items: [item("某剧.S01E01.mkv")] }).added, []);

  // 追更里存的是中文名的文件，另一条分享写的是英文名（订阅按 TMDB 的各种写法认的，是同一部）：同一集照样算见过
  const english = planSupplement({ known: root, sources, season: 1, items: [item("Some.Show.2026.S01E02.2160p.mkv"), item("Some.Show.2026.S01E01.2160p.mkv")] });
  assert.deepEqual(paths(english.added), ["Some.Show.2026.S01E01.2160p.mkv"]);
  assert.equal(english.seen, 1, "写着追更不认识的片名，也不会把见过的第 2 集再存一份");
  // 盯的目录里不止一部的（续到人建的追更）：按片名分，写着追更里没有的片名的算没见过
  const two: ShareFollowEntry[] = [
    { path: "某剧.S01E02.mkv", isDir: false, id: "A" },
    { path: "另一部.S01E05.mkv", isDir: false, id: "B" },
  ];
  assert.deepEqual(paths(planSupplement({ known: two, sources, season: 1, items: [item("某剧.S01E02.1080p.mkv"), item("某剧.S01E05.mkv"), item("Some.Show.S01E02.mkv")] }).added), ["某剧.S01E05.mkv", "Some.Show.S01E02.mkv"]);

  // 文件名里没有季集标记（「某剧 01.mp4」）：订阅已经认过片名，最后那个数字就是集数；一个数字都没有的认不出
  const bare = planSupplement({
    known: [{ path: "某剧 02.mp4", isDir: false, id: "K" }],
    sources,
    season: 1,
    items: [item("某剧 01.mp4"), item("某剧 02 4K.mp4"), item("某剧 4K 03.2160p.mp4"), item("某剧.mp4"), item("某剧.2026.2160p.WEB-DL.mkv")],
  });
  assert.deepEqual(paths(bare.added), ["某剧 01.mp4", "某剧 4K 03.2160p.mp4"]);
  assert.deepEqual([...bare.episodes.values()].map(episodeLabel), ["S01E01", "S01E03"]);
  assert.equal(bare.seen, 1);
  assert.deepEqual(bare.unknown, ["某剧.mp4", "某剧.2026.2160p.WEB-DL.mkv"], "只剩一个年份的不当成第 2026 集");
});
