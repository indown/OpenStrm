/**
 * 订阅：搜到的帖子里挑哪几条去打开（pick.ts）。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/services/subscribe/pick.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ResourceHit } from "@openstrm/shared";
import { titleTags } from "../pansou/tags.js";
import { specTitles } from "./evaluate.js";
import { describeSkipped, hasExcludedWord, onlySeasonOf, pickCandidates, seasonListed, yearsInText, yearsMismatch, type PickInput } from "./pick.js";

const hit = (code: string, title: string, over: Partial<ResourceHit> = {}): ResourceHit => ({
  key: `115:${code}`,
  kind: "115",
  panType: "115",
  panLabel: "115",
  url: `https://115.com/s/${code}?password=8023`,
  password: "8023",
  title,
  tags: titleTags(title),
  source: { type: "tg", name: "chan" },
  action: "share",
  ...over,
});

const base = (over: Partial<PickInput>): PickInput => ({
  hits: [],
  kind: "115",
  seen: new Set(),
  years: ["2024"],
  season: 0,
  airFrom: "",
  excludeWords: [],
  titles: new Set(),
  limit: 5,
  ...over,
});
const codes = (over: Partial<PickInput>) => pickCandidates(base(over)).candidates.map((c) => c.code);

test("标题里的年份：体积、分辨率、帧率的数字不算", () => {
  assert.deepEqual(yearsInText("沙丘2 (2024) 4K"), ["2024"]);
  assert.deepEqual(yearsInText("沙丘2【2048MB】2160p 2024年"), ["2024"]);
  assert.deepEqual(yearsInText("1080p 60fps"), []);
  assert.deepEqual(yearsInText("沙丘 2021 + 沙丘2 2024"), ["2021", "2024"]);
  assert.equal(yearsMismatch(["2023"], ["2024"]), false, "差 1 年以内算对上（跨年上映）");
  assert.equal(yearsMismatch(["2021"], ["2024"]), true);
  assert.equal(yearsMismatch(["2021", "2024"], ["2024"]), false, "合集帖：有一个对上就算");
  assert.equal(yearsMismatch([], ["2024"]), false, "没写年份不算对不上");
  assert.equal(yearsMismatch(["2021"], []), false, "订阅这边没有年份也不算");
  // 订剧集的第 2 季以后只看下限：开播以后的年份都行
  assert.equal(yearsMismatch(["2026"], ["2015"], true), false);
  assert.equal(yearsMismatch(["2014"], ["2015"], true), false, "差 1 年以内照样算");
  assert.equal(yearsMismatch(["2010"], ["2015"], true), true);
});

test("片名自己带的数字不是年份：银翼杀手2049、1917、神奇女侠1984；另外写着的才是", () => {
  const work = (titles: string[], ...years: string[]) => ({ titles: new Set(specTitles(titles)), years });
  const blade = work(["银翼杀手2049", "Blade Runner 2049"], "2017");
  assert.deepEqual(yearsInText("银翼杀手2049 4K 杜比视界", blade), []);
  assert.deepEqual(yearsInText("银翼杀手2049 (2017) 4K", blade), ["2017"]);
  assert.deepEqual(yearsInText("银翼杀手2049 Blade.Runner.2049.2017.2160p", blade), ["2017"], "中英文各写了一遍");
  assert.deepEqual(yearsInText("银翼杀手 2049 珍藏版", blade), [], "中间隔了空格");
  // 片名就是一个数字：头一个是片名，再出现的才是年份
  const old1984 = work(["1984"], "1956");
  assert.deepEqual(yearsInText("1984 4K", old1984), []);
  assert.deepEqual(yearsInText("1984 (1984)", old1984), ["1984"], "同名的另一部照样分得开");
  assert.deepEqual(yearsInText("1984 (1956)", old1984), ["1956"]);
  // 片名里没有数字的不受影响
  assert.deepEqual(yearsInText("沙丘 1984 经典版", work(["沙丘", "Dune"], "2021")), ["1984"]);
  // TMDB 的别名里常有带上映年份的写法：那个数字就是年份，别跟着扔了
  assert.deepEqual(yearsInText("沙丘 2021 4K", work(["沙丘", "沙丘2021", "Dune 2021"], "2021")), ["2021"]);

  const posts = (titles: string[], years: string[], ...list: string[]) =>
    pickCandidates(base({ titles: new Set(specTitles(titles)), years, hits: list.map((t, i) => hit(`c${i}`, t)) })).candidates.map((c) => c.title);
  assert.deepEqual(posts(["银翼杀手2049"], ["2017"], "银翼杀手2049 4K 杜比视界"), ["银翼杀手2049 4K 杜比视界"]);
  assert.deepEqual(posts(["1917"], ["2019"], "1917 4K", "1917 (1982)"), ["1917 4K"]);
  assert.deepEqual(posts(["2012"], ["2009"], "2012 4K"), ["2012 4K"]);
  assert.deepEqual(posts(["沙丘"], ["2021"], "沙丘 1984 经典版"), []);
});

test("标题说的季：单季、范围、几季并列都认；只说了一季才回那一季", () => {
  assert.equal(seasonListed("庆余年 第二季 4K", 2), true);
  assert.equal(seasonListed("庆余年 第二季 4K", 1), false);
  assert.equal(seasonListed("权力的游戏 S01-S08 合集", 5), true);
  assert.equal(seasonListed("权力的游戏 S01-S08 合集", 9), false);
  assert.equal(seasonListed("末日地堡 第一季+第三季", 3), true);
  assert.equal(seasonListed("末日地堡 第一季+第三季", 2), false);
  assert.equal(seasonListed("庆余年 4K", 3), true, "没写季的算有");
  assert.equal(onlySeasonOf("庆余年 第二季 4K"), 2);
  assert.equal(onlySeasonOf("庆余年.S02E05.2160p"), 2);
  assert.equal(onlySeasonOf("末日地堡 第三季 S03"), 3, "同一季写两遍还是一季");
  assert.equal(onlySeasonOf("权力的游戏 S01-S08 合集"), null);
  assert.equal(onlySeasonOf("末日地堡 第一季+第三季"), null);
  assert.equal(onlySeasonOf("庆余年 4K"), null);
});

test("标题写了几季的（「第一季+第三季」）：订其中哪一季都留着，订别的季才不看", () => {
  // 真机遇到的帖子：标签只留得下第一个季（「第 1 季」），订第 3 季的曾被当成别的季筛掉
  const hits = [hit("swsgklr3z1r", "末日地堡 (2023) 第一季+第三季 4K 内封简繁")];
  assert.deepEqual(codes({ hits, years: ["2023"], season: 3 }), ["swsgklr3z1r"]);
  assert.deepEqual(codes({ hits, years: ["2023"], season: 1 }), ["swsgklr3z1r"]);
  const other = pickCandidates(base({ hits, years: ["2023"], season: 2 }));
  assert.deepEqual(other.candidates, []);
  assert.equal(other.skipped["other-season"], 1);
  assert.deepEqual(codes({ hits: [hit("swaaaaa3zrk", "末日地堡 S01+S03 4K")], years: ["2023"], season: 3 }), ["swaaaaa3zrk"]);
});

test("不要的词：中文按子串、英文按整段（TC 不会藏掉 The Witcher）", () => {
  assert.equal(hasExcludedWord("沙丘2 抢先版", ["抢先"]), "抢先");
  assert.equal(hasExcludedWord("The Witcher S04", ["TC"]), null);
  assert.equal(hasExcludedWord("XX.2024.TC.1080p", ["TC"]), "TC");
  assert.equal(hasExcludedWord("XX", []), null);
});

test("只要任务那家网盘的；看过的、被追更用过的不打开；同一个码只算一次", () => {
  const hits = [
    hit("aaa", "沙丘2 4K"),
    hit("qqq", "沙丘2 夸克", { key: "quark:qqq", kind: "quark" }),
    hit("bbb", "沙丘2 1080p"),
    hit("aaa", "沙丘2 4K 重发"),
  ];
  const out = pickCandidates(base({ hits, seen: new Set(["bbb"]) }));
  assert.deepEqual(
    out.candidates.map((c) => c.code),
    ["aaa"],
  );
  assert.equal(out.total, 2, "别家网盘的不算搜到的，重复的只算一次");
  assert.deepEqual(out.skipped, { seen: 1 });
  assert.equal(out.candidates[0].password, "8023");
  assert.equal(out.candidates[0].source, "chan");
});

test("凭帖子就能排除的：枪版、带不要的词、年份对不上、不是这一季", () => {
  const hits = [
    hit("cam", "沙丘2 抢先版 HDCAM"),
    hit("ex", "沙丘2 韩版"),
    hit("old", "沙丘 (2021) 4K"),
    hit("ok", "沙丘2 (2024) 4K HDR"),
  ];
  const out = pickCandidates(base({ hits, excludeWords: ["韩版"] }));
  assert.deepEqual(
    out.candidates.map((c) => c.code),
    ["ok"],
  );
  assert.deepEqual(out.skipped, { cam: 1, excluded: 1, "other-year": 1 });
  assert.equal(describeSkipped(out.skipped), "1 条枪版、1 条带不要的词、1 条年份对不上");

  const tv = [hit("s1", "庆余年 第一季 全46集"), hit("s2", "庆余年 第二季 更新至12集"), hit("all", "庆余年 第1-2季 合集"), hit("none", "庆余年 4K")];
  assert.deepEqual(codes({ hits: tv, season: 2, years: ["2019", "2024"] }), ["s2", "all", "none"]);
  // 第 3 季还没定日子（只有开播年）：帖子写新一季的年份照样打开
  assert.deepEqual(codes({ hits: [hit("s3", "某剧 第三季 (2026) 4K")], season: 3, years: ["2015"] }), ["s3"]);
});

test("填了上线日的：上线日前 2 天以前发的不打开（枪版、预告、同名老片）；没日期的帖子不管", () => {
  const at = (d: string) => new Date(`${d}T12:00:00`).toISOString();
  const hits = [
    hit("early", "沙丘2 4K", { publishedAt: at("2026-12-01") }),
    hit("grace", "沙丘2 4K", { publishedAt: at("2026-12-18") }),
    hit("after", "沙丘2 4K", { publishedAt: at("2026-12-21") }),
    hit("nodate", "沙丘2 4K"),
  ];
  const out = pickCandidates(base({ hits, airFrom: "2026-12-20" }));
  assert.deepEqual(
    out.candidates.map((c) => c.code),
    ["after", "grace", "nodate"],
    "新发的在前，没日期的排最后",
  );
  assert.deepEqual(out.skipped, { early: 1 });
  assert.deepEqual(codes({ hits }), ["after", "grace", "early", "nodate"], "没填上线日的不按发布时间筛");
});

test("每轮上限", () => {
  const hits = Array.from({ length: 9 }, (_, i) => hit(`c${i}`, "沙丘2"));
  assert.equal(codes({ hits, limit: 5 }).length, 5);
});
