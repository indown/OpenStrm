/**
 * 订阅：打开一个分享以后认片、挑版本、定证据强弱（evaluate.ts）。文件名照真实资源频道里常见的写法造。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/services/subscribe/evaluate.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ListedEntry } from "../follow/diff.js";
import { evaluateShare, idTagIn, namedTitles, ownerOf, specTitles, type EvalInput, type EvalOutcome, type EvalPrefs, type WorkSpec } from "./evaluate.js";

const GB = 1024 ** 3;
const MB = 1024 ** 2;

/** 一个文件（id 就用路径）；没给大小的按一部正片的样子给 4 GB */
const f = (path: string, size = 4 * GB): ListedEntry => ({ path, isDir: false, id: `F:${path}`, size });
/** 一个目录，连同上级目录一起给（列表里目录都在） */
function dirs(...paths: string[]): ListedEntry[] {
  const all = new Set<string>();
  for (const p of paths) {
    const segs = p.split("/");
    for (let i = 1; i <= segs.length; i++) all.add(segs.slice(0, i).join("/"));
  }
  return [...all].map((p) => ({ path: p, isDir: true, id: `D:${p}` }));
}

const DUNE2: WorkSpec = { mediaType: "movie", tmdbId: 693134, season: 0, titles: new Set(specTitles(["沙丘2", "Dune: Part Two", "Dune: Part Two", "沙丘：第二部"])), years: ["2024"] };
const DUNE1: WorkSpec = { mediaType: "movie", tmdbId: 438631, season: 0, titles: new Set(specTitles(["沙丘", "Dune", "Dune"])), years: ["2021"] };
const BLOSSOMS: WorkSpec = { mediaType: "tv", tmdbId: 117552, season: 1, titles: new Set(specTitles(["繁花", "繁花", "Blossoms Shanghai"])), years: ["2023"] };
const JOY2: WorkSpec = { mediaType: "tv", tmdbId: 94427, season: 2, titles: new Set(specTitles(["庆余年", "庆余年", "Joy of Life"])), years: ["2019", "2024"] };

const PREFS: EvalPrefs = { prefer: "2160p", hdr: "any", excludeWords: [] };

function run(spec: WorkSpec, entries: ListedEntry[], over: Partial<EvalInput> = {}): EvalOutcome {
  return evaluateShare({ spec, prefs: PREFS, entries, shareTitle: "", postTitle: "", ...over });
}

function ok(out: EvalOutcome) {
  assert.ok(out.ok, `应该合格：${out.ok ? "" : `${out.verdict} ${out.note}`}`);
  return out.group;
}

function rejected(out: EvalOutcome, verdict: string): string {
  assert.ok(!out.ok, "应该不合格");
  assert.equal(out.verdict, verdict, out.note);
  return out.note;
}

const names = (out: EvalOutcome) => ok(out).files.map((e) => e.path);

test("片名的几种写法：中英文连写拆开；冒号前的主片名；剧集末尾的集数去掉、电影的续集编号不去", () => {
  assert.ok(namedTitles("沙丘2-Dune.Part.Two.2024.1080p.WEBRip.mkv", "movie").includes("沙丘2"));
  assert.ok(namedTitles("沙丘2-Dune.Part.Two.2024.1080p.WEBRip.mkv", "movie").includes("duneparttwo"));
  assert.ok(!namedTitles("流浪地球2.mkv", "movie").includes("流浪地球"), "电影末尾的数字是续集编号");
  assert.ok(namedTitles("凡人 138.mp4", "tv").includes("凡人"), "剧集末尾的数字多半是集数");
  assert.deepEqual(namedTitles("S01E18.1080p.mkv", "tv"), [], "只有季集标记的没有片名");
  assert.deepEqual(namedTitles("正片.mkv", "movie"), [], "「正片」不说明是哪一部");
  const spec = specTitles(["碟中谍8：最终清算", "Mission: Impossible - The Final Reckoning"]);
  assert.ok(spec.includes("碟中谍8"), "冒号前的主片名");
  assert.ok(spec.includes("missionimpossiblethefinalreckoning"));
});

test("tmdbid 标签：方括号、圆括号、花括号都认", () => {
  assert.equal(idTagIn("凡人修仙传(2020)(tmdbid=106449).S01E201.mkv"), 106449);
  assert.equal(idTagIn("沙丘2 (2024) [tmdbid=693134]"), 693134);
  assert.equal(idTagIn("Dune Part Two {tmdb-693134}"), 693134);
  assert.equal(idTagIn("沙丘2 (2024)"), null);
  assert.equal(idTagIn("imdb-tt15239678"), null);
});

test("电影：文件名里片名和年份都对上是强证据", () => {
  const g = ok(run(DUNE2, [f("沙丘2-Dune.Part.Two.2024.2160p.WEB-DL.DDP5.1.Atmos.DV.H.265-FLUX.mkv", 18 * GB)]));
  assert.equal(g.strong, true);
  assert.equal(g.dir, "");
  assert.equal(g.dirId, "0");
  assert.equal(g.resolution, "2160p");
  assert.equal(g.videos, 1);
  assert.match(g.evidence, /片名「沙丘2」和年份 2024 都对得上/);
});

test("电影：年份写在上级目录名里、帖子标题里也算；文件名只写英文原名的也认得出", () => {
  assert.equal(ok(run(DUNE2, [...dirs("沙丘2 (2024)"), f("沙丘2 (2024)/Dune.Part.Two.2160p.mkv")])).strong, true);
  assert.equal(ok(run(DUNE2, [f("沙丘2.mkv")], { postTitle: "名称：沙丘2 (2024) 4K 杜比视界" })).strong, true);
  assert.equal(ok(run(DUNE2, [f("Dune.Part.Two.2024.1080p.BluRay.x264.mkv")])).strong, true);
});

test("tmdbid 对上的不看年份；写着别的 tmdbid 的不是这一部", () => {
  const g = ok(run(DUNE2, [f("沙丘2(tmdbid=693134).WEB-DL.mkv")]));
  assert.equal(g.strong, true);
  assert.match(g.evidence, /tmdbid=693134/);
  rejected(run(DUNE2, [f("沙丘2(tmdbid=438631).mkv")]), "unrelated");
});

test("片名自己带着年份样的数字：文件名、目录名、分享标题里的都不当年份；没有别的年份可对就是弱证据", () => {
  const BLADE: WorkSpec = { mediaType: "movie", tmdbId: 335984, season: 0, titles: new Set(specTitles(["银翼杀手2049", "Blade Runner 2049"])), names: ["银翼杀手2049", "Blade Runner 2049"], years: ["2017"] };
  const weak = (file: string, over: Partial<EvalInput> = {}) => {
    const g = ok(run(BLADE, [f(file)], over));
    assert.equal(g.strong, false, file);
    return g.evidence;
  };
  assert.equal(weak("银翼杀手2049.2160p.WEB-DL.mkv", { shareTitle: "银翼杀手2049", postTitle: "银翼杀手2049 4K" }), "片名「银翼杀手2049」对得上，但没有年份可对");
  // 英文的解析时把 2049 当成了年份、片名只剩 Blade Runner
  assert.equal(weak("Blade.Runner.2049.2160p.mkv"), "片名「Blade Runner 2049」对得上，但没有年份可对");
  const inDir = ok(run(BLADE, [...dirs("Blade Runner 2049"), f("Blade Runner 2049/movie.2160p.mkv")]));
  assert.deepEqual([inDir.strong, inDir.evidence], [false, "片名「Blade Runner 2049」对得上，但没有年份可对"], "目录名里的也一样");
  for (const file of ["Blade.Runner.2049.2017.2160p.mkv", "银翼杀手2049 (2017).mkv"]) assert.equal(ok(run(BLADE, [f(file)])).strong, true, file);
  assert.equal(ok(run(BLADE, [f("银翼杀手2049.2160p.mkv")], { postTitle: "银翼杀手2049 (2017) 4K" })).strong, true, "帖子标题另写了年份");
  rejected(run(BLADE, [f("Blade.Runner.1982.2160p.mkv")]), "unrelated");
  // 别名里带着上映年份的（TMDB 上常有）：那个数字就是年份，证据照样是强的
  const DUNE_ALIAS: WorkSpec = { ...DUNE1, titles: new Set(specTitles(["沙丘", "沙丘2021", "Dune 2021"])) };
  for (const file of ["沙丘.2021.2160p.mkv", "Dune.2021.2160p.mkv"]) assert.equal(ok(run(DUNE_ALIAS, [f(file)])).strong, true, file);
  const N1917: WorkSpec = { mediaType: "movie", tmdbId: 530915, season: 0, titles: new Set(specTitles(["1917"])), years: ["2019"] };
  assert.equal(ok(run(N1917, [f("1917.2160p.mkv")], { shareTitle: "1917" })).strong, false);
  assert.equal(ok(run(N1917, [f("1917.2019.2160p.mkv")], { shareTitle: "1917" })).strong, true);
});

test("理由是给人看的：外文片名写回原来的样子，年份从标题来的就说标题", () => {
  const names = ["沙丘2", "Dune: Part Two"];
  assert.match(ok(run({ ...DUNE2, names }, [f("Dune.Part.Two.2024.2160p.mkv")])).evidence, /^片名「Dune: Part Two」和年份 2024 都对得上$/);
  assert.match(ok(run({ ...DUNE2, names }, [f("沙丘2.2024.2160p.mkv")])).evidence, /^片名「沙丘2」和年份 2024 都对得上$/);
  assert.match(ok(run({ ...DUNE2, names }, [f("Dune.Part.Two.2160p.mkv")])).evidence, /^片名「Dune: Part Two」对得上，但没有年份可对$/);
  // 文件里没写年份、帖子标题里写了：2026-12-15 真机上看到的是「和年份 标题里的年份 都对得上」
  assert.match(ok(run({ ...DUNE2, names }, [f("沙丘2.2160p.mkv")], { postTitle: "沙丘2 (2024) 4K" })).evidence, /^片名「沙丘2」和标题里的年份都对得上$/);
  // 对上的是别名：TMDB 的写法没存，用文件名里原样的那一段
  const ALIAS = { ...DUNE1, names: ["沙丘", "Dune"], titles: new Set(specTitles(["沙丘", "Dune", "Dune: Part One"])) };
  assert.equal(ok(run(ALIAS, [f("Dune.Part.One.2021.2160p.UHD.BluRay.mkv")])).evidence, "片名「Dune Part One」和年份 2021 都对得上");
});

test("没有年份可对的是弱证据；片名只在分享 / 帖子标题里的也是弱证据", () => {
  const g = ok(run(DUNE2, [f("沙丘2.WEB-DL.2160p.mkv")]));
  assert.equal(g.strong, false);
  assert.match(g.evidence, /没有年份可对/);
  const h = ok(run(DUNE2, [f("movie.2160p.mkv")], { shareTitle: "沙丘2 4K" }));
  assert.equal(h.strong, false);
  assert.match(h.evidence, /只有分享 \/ 帖子标题对得上/);
  rejected(run(DUNE2, [f("01.mkv")], { shareTitle: "随便什么" }), "unrelated");
});

test("《沙丘》不吃《沙丘2》：片名要整个一样；同名的翻拍看年份", () => {
  rejected(run(DUNE1, [f("沙丘2.mkv")]), "unrelated");
  rejected(run(DUNE1, [f("Dune.Part.Two.2024.2160p.mkv")]), "unrelated");
  rejected(run(DUNE1, [f("沙丘.Dune.1984.1080p.BluRay.mkv")]), "other-year");
  assert.equal(ok(run(DUNE1, [f("沙丘.Dune.2021.2160p.mkv")])).strong, true);
  // 帖子标题里的年份对不上、文件里没写年份：也不是
  rejected(run(DUNE1, [f("沙丘.mkv")], { postTitle: "沙丘 1984 经典版" }), "other-year");
});

test("预告、花絮、样片、太小的都不是正片", () => {
  assert.match(rejected(run(DUNE2, [f("沙丘2 预告.mp4", 2 * GB)]), "extras"), /预告/);
  rejected(run(DUNE2, [f("Dune.Part.Two.2024.Trailer.mkv")]), "extras");
  rejected(run(DUNE2, [...dirs("沙丘2 (2024)/花絮"), f("沙丘2 (2024)/花絮/沙丘2.2024.mkv")]), "extras");
  assert.match(rejected(run(DUNE2, [f("沙丘2.2024.mkv", 300 * MB)]), "extras"), /太小/);
  // 正片和预告在一起：只要正片
  assert.deepEqual(names(run(DUNE2, [f("沙丘2.2024.2160p.mkv"), f("沙丘2.2024.预告.mkv", GB)])), ["沙丘2.2024.2160p.mkv"]);
});

test("枪版不要：发布组写法和中文说法；光秃秃的 TC 不算（繁体字幕也这么写）", () => {
  assert.match(rejected(run(DUNE2, [f("沙丘2.2024.HDCAM.1080p.mkv")]), "cam"), /枪版/);
  rejected(run(DUNE2, [f("沙丘2.2024.TS版.mp4")]), "cam");
  rejected(run(DUNE2, [f("沙丘2.2024.TELESYNC.mkv")]), "cam");
  assert.equal(ok(run(DUNE2, [f("沙丘2.2024.1080p.WEB-DL.简繁.TC.mkv")])).strong, true);
});

test("超过大小上限的不要；有小一点的版本就挑它", () => {
  const prefs: EvalPrefs = { ...PREFS, maxMovieBytes: 10 * GB };
  rejected(evaluateShare({ spec: DUNE2, prefs, entries: [f("沙丘2.2024.2160p.Remux.mkv", 60 * GB)], shareTitle: "", postTitle: "" }), "too-big");
  const g = ok(evaluateShare({ spec: DUNE2, prefs, entries: [f("沙丘2.2024.2160p.Remux.mkv", 60 * GB), f("沙丘2.2024.1080p.WEB-DL.mkv", 8 * GB)], shareTitle: "", postTitle: "" }));
  assert.deepEqual(
    g.files.map((e) => e.path),
    ["沙丘2.2024.1080p.WEB-DL.mkv"],
  );
});

test("不要的词：文件名、目录名里带的不要", () => {
  const prefs: EvalPrefs = { ...PREFS, excludeWords: ["韩版"] };
  rejected(evaluateShare({ spec: DUNE2, prefs, entries: [...dirs("韩版"), f("韩版/沙丘2.2024.mkv")], shareTitle: "", postTitle: "" }), "excluded");
});

test("电影一个目录几个版本只挑一个：分辨率按偏好、杜比视界 / HDR 按偏好", () => {
  const entries = [f("沙丘2.2024.2160p.DV.mkv", 20 * GB), f("沙丘2.2024.2160p.SDR.mkv", 16 * GB), f("沙丘2.2024.1080p.mkv", 8 * GB)];
  assert.deepEqual(names(run(DUNE2, entries)), ["沙丘2.2024.2160p.DV.mkv"], "不管 HDR 时同分挑大的");
  const pick = (prefs: Partial<EvalPrefs>) => names(evaluateShare({ spec: DUNE2, prefs: { ...PREFS, ...prefs }, entries, shareTitle: "", postTitle: "" }));
  assert.deepEqual(pick({ hdr: "avoid" }), ["沙丘2.2024.2160p.SDR.mkv"]);
  assert.deepEqual(pick({ prefer: "1080p" }), ["沙丘2.2024.1080p.mkv"]);
});

test("电影分段的（CD1 / CD2）一起要", () => {
  const g = ok(run(DUNE2, [f("沙丘2.2024.1080p.CD1.mkv"), f("沙丘2.2024.1080p.CD2.mkv")]));
  assert.equal(g.videos, 2);
});

test("4K、1080P 两个子目录各一份：按偏好挑一组", () => {
  const entries = [
    ...dirs("繁花 (2023)/4K", "繁花 (2023)/1080P"),
    f("繁花 (2023)/4K/繁花.EP01.2160p.mp4", 3 * GB),
    f("繁花 (2023)/4K/繁花.EP02.2160p.mp4", 3 * GB),
    f("繁花 (2023)/1080P/繁花.EP01.1080p.mp4", GB),
    f("繁花 (2023)/1080P/繁花.EP02.1080p.mp4", GB),
  ];
  const g = ok(run(BLOSSOMS, entries));
  assert.equal(g.dir, "繁花 (2023)/4K");
  assert.equal(g.dirId, "D:繁花 (2023)/4K");
  assert.deepEqual(g.episodes, ["S01E01", "S01E02"]);
  assert.equal(g.strong, true, "片名、年份（上级目录）对上，订第 1 季、没写季算对上");
  const g2 = ok(evaluateShare({ spec: BLOSSOMS, prefs: { ...PREFS, prefer: "1080p" }, entries, shareTitle: "", postTitle: "" }));
  assert.equal(g2.dir, "繁花 (2023)/1080P");
});

test("订第 2 季以后：比开播晚的年份都算对得上（新一季的文件写新一季的年份），早于开播的才不要", () => {
  const LATE: WorkSpec = { mediaType: "tv", tmdbId: 1, season: 3, titles: new Set(specTitles(["某剧"])), years: ["2015"] };
  const g = ok(run(LATE, [f("某剧.2026.S03E01.2160p.mkv"), f("某剧.2026.S03E02.2160p.mkv")]));
  assert.equal(g.strong, true);
  rejected(run(LATE, [f("某剧.2010.S03E01.mkv")]), "other-year");
  // 订第 1 季的照旧严：差 1 年以上就不是
  rejected(run({ ...LATE, season: 1 }, [f("某剧.2026.S01E01.mkv")]), "other-year");
});

test("剧集：季对不上的不要；订第 2 季、文件没写季的是弱证据", () => {
  const s2 = ok(run(JOY2, [f("庆余年.S02E01.2024.2160p.WEB-DL.mkv"), f("庆余年.S02E02.2024.2160p.WEB-DL.mkv")]));
  assert.equal(s2.strong, true);
  assert.deepEqual(s2.episodes, ["S02E01", "S02E02"]);
  assert.match(rejected(run(JOY2, [f("庆余年.S01E01.2019.mkv")]), "other-season"), /第 1 季/);
  rejected(run(JOY2, [...dirs("庆余年/Season 1"), f("庆余年/Season 1/E01.mkv")]), "other-season");
  // 帖子标题说是第二季、文件里没写：不拒，但要问
  const weak = ok(run(JOY2, [f("庆余年 (2024) EP01.mkv"), f("庆余年 (2024) EP02.mkv")], { postTitle: "庆余年 第二季 4K 更新至02集" }));
  assert.equal(weak.strong, false);
  assert.match(weak.evidence, /没写是第几季/);
  // 帖子标题说是第一季、文件里没写：不是这一季
  rejected(run(JOY2, [f("庆余年 EP01.mkv")], { postTitle: "庆余年 第一季" }), "other-season");
  // 标题写了几季（「第一季+第二季」）、文件里没写：说不准是哪一季，不按第一个季拒，留着问
  const multi = ok(run(JOY2, [f("庆余年 (2024) EP01.mkv"), f("庆余年 (2024) EP02.mkv")], { postTitle: "庆余年 第一季+第二季 4K" }));
  assert.equal(multi.strong, false);
  assert.match(multi.evidence, /没写是第几季/);
});

test("合集分享里只挑这一部；附属文件跟着视频走，广告文件、目录级的图不带", () => {
  const entries = [
    ...dirs("国产剧/繁花 (2023)", "国产剧/狂飙 (2023)"),
    f("国产剧/繁花 (2023)/繁花.S01E01.mkv"),
    f("国产剧/繁花 (2023)/繁花.S01E01.chs.ass", 50_000),
    f("国产剧/繁花 (2023)/繁花.S01E01.nfo", 2_000),
    f("国产剧/繁花 (2023)/poster.jpg", 300_000),
    f("国产剧/繁花 (2023)/【更多资源】加群.mp4", 20 * MB),
    f("国产剧/狂飙 (2023)/狂飙.S01E01.mkv"),
  ];
  const g = ok(run(BLOSSOMS, entries));
  assert.equal(g.dir, "国产剧/繁花 (2023)");
  assert.deepEqual(
    g.files.map((e) => e.path.split("/").pop()),
    ["繁花.S01E01.mkv", "繁花.S01E01.chs.ass", "繁花.S01E01.nfo"],
  );
});

test("附属文件归哪个视频：名字整个对上、或者后面紧跟分隔符的，取最长的；不按开头（评审：1.mp4 认领了 10.chs.ass）", () => {
  assert.equal(ownerOf("10.chs.ass", ["1.mp4", "10.mp4"]), "10.mp4");
  assert.equal(ownerOf("1.chs.ass", ["1.mp4", "10.mp4"]), "1.mp4");
  assert.equal(ownerOf("Movie.Extended.chs.ass", ["Movie.mkv", "Movie.Extended.mkv"]), "Movie.Extended.mkv");
  assert.equal(ownerOf("Movie-thumb.jpg", ["Movie.mkv"]), "Movie.mkv");
  assert.equal(ownerOf("movie.nfo", ["Movie.mkv"]), "Movie.mkv", "不分大小写");
  assert.equal(ownerOf("Movie2.chs.ass", ["Movie.mkv"]), null);
  // 挑中的是短名字的那个版本（大一些）：长名字那个版本的字幕不带——按开头认的话两份字幕都会带上
  const g = ok(
    run(DUNE2, [
      f("沙丘2.2024.2160p.mkv", 18 * GB),
      f("沙丘2.2024.2160p.chs.ass", 50_000),
      f("沙丘2.2024.2160p.Extended.mkv", 16 * GB),
      f("沙丘2.2024.2160p.Extended.chs.ass", 50_000),
    ]),
  );
  assert.deepEqual(
    g.files.map((e) => e.path),
    ["沙丘2.2024.2160p.mkv", "沙丘2.2024.2160p.chs.ass"],
  );
});

test("剧集同一集两个版本放在一起：只留分高的", () => {
  const g = ok(run(BLOSSOMS, [f("繁花 (2023) S01E01 2160p.mkv", 3 * GB), f("繁花 (2023) S01E01 1080p.mkv", GB), f("繁花 (2023) S01E02 1080p.mkv", GB)]));
  assert.deepEqual(
    g.files.map((e) => e.path),
    ["繁花 (2023) S01E01 2160p.mkv", "繁花 (2023) S01E02 1080p.mkv"],
  );
});

test("片名本身带花絮、枪版那几个字的（《幕后玩家》）：不当成花絮", () => {
  const spec: WorkSpec = { mediaType: "movie", tmdbId: 1, season: 0, titles: new Set(specTitles(["幕后玩家"])), years: ["2018"] };
  assert.equal(ok(run(spec, [f("幕后玩家.2018.1080p.mkv")])).strong, true);
});

test("没有视频；都不合格时报最像这一部的原因", () => {
  rejected(run(DUNE2, [f("沙丘2.nfo", 2_000), f("poster.jpg", 100_000)]), "empty");
  // 一个写的是别的片、一个是这一部的枪版：报枪版（离「能用」最近的那个原因）
  rejected(run(DUNE2, [f("流浪地球2.2023.mkv"), f("沙丘2.2024.HDCAM.mkv")]), "cam");
});
