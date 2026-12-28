/**
 * 按片名找新链接：从搜索结果里挑哪几条去看（discover.ts）。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/services/follow/discover.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ResourceHit } from "@openstrm/shared";
import { pickCandidates, type PickInput } from "./discover.js";

const hit = (code: string, over: Partial<ResourceHit> = {}): ResourceHit => ({
  key: `115:${code}`,
  kind: "115",
  panType: "115",
  panLabel: "115",
  url: `https://115.com/s/${code}?password=8023`,
  password: "8023",
  title: `凡人修仙传 ${code}`,
  source: { type: "tg", name: "chan" },
  action: "share",
  ...over,
});

const base = (over: Partial<PickInput>): PickInput => ({ hits: [], kind: "115", seen: new Set(), lastCode: "swhsc313zrk", topSeason: 1, maxEpisode: 124, limit: 5, ...over });
const codes = (input: Partial<PickInput>) => pickCandidates(base(input)).map((c) => c.code);

test("只要这一家网盘的分享；用过的、看过的不再看；同一个码只算一次", () => {
  const hits = [
    hit("swaaaaa3zrk"),
    hit("swbbbbb3fbu"),
    hit("swaaaaa3zrk"),
    { ...hit("qqq"), key: "quark:qqq", kind: "quark" as const },
    { ...hit("mmm"), key: "magnet:mmm", kind: "magnet" as const },
  ];
  assert.deepEqual(codes({ hits }), ["swaaaaa3zrk", "swbbbbb3fbu"]);
  assert.deepEqual(codes({ hits, seen: new Set(["swaaaaa3zrk"]) }), ["swbbbbb3fbu"]);
});

test("先后：分享码后 4 位和上一条链接相同的在前，其余按发布时间从新到旧，没有日期的最后；每轮只看前几条", () => {
  const hits = [
    hit("swold003fbu", { publishedAt: "2026-11-01T00:00:00Z" }),
    hit("swnodat3w30"),
    hit("swnew003fbu", { publishedAt: "2026-11-20T00:00:00Z" }),
    hit("swsame03zrk", { publishedAt: "2026-10-01T00:00:00Z" }),
    hit("swsame13zrk", { publishedAt: "2026-11-10T00:00:00Z" }),
  ];
  assert.deepEqual(codes({ hits }), ["swsame13zrk", "swsame03zrk", "swnew003fbu", "swold003fbu", "swnodat3w30"]);
  assert.deepEqual(codes({ hits, limit: 2 }), ["swsame13zrk", "swsame03zrk"]);
  assert.deepEqual(codes({ hits, lastCode: "" }), ["swnew003fbu", "swsame13zrk", "swold003fbu", "swsame03zrk", "swnodat3w30"], "不知道上一条是哪个码就只按时间");
});

test("标题自己说明没有新集的不看：写了集数、不超过见过的最大集数；没写集数的、更后面的季的留着", () => {
  const hits = [
    hit("sw112xx3zrk", { tags: ["4K", "更新至 112 集"] }),
    hit("sw124xx3zrk", { tags: ["更新至 124 集"] }),
    hit("sw125xx3zrk", { tags: ["更新至 125 集"] }),
    hit("swfull03zrk", { tags: ["全 100 集", "完结"] }),
    hit("swnone03zrk", { tags: ["4K"] }),
    hit("sws2e033zrk", { tags: ["第 2 季", "更新至 3 集"] }),
    hit("sws1e033zrk", { tags: ["第 1 季", "更新至 3 集"] }),
    hit("swrange3zrk", { tags: ["1-130 集"] }),
  ];
  assert.deepEqual(codes({ hits, limit: 10 }).sort(), ["sw125xx3zrk", "swnone03zrk", "swrange3zrk", "sws2e033zrk"]);
  // 订阅里一集都没认出来：标题上的集数没法比，都留着
  assert.equal(codes({ hits, limit: 10, maxEpisode: 0, topSeason: null }).length, 8);
  // 订阅里的集没写季：标题写了季的说不准，留着
  assert.ok(codes({ hits, limit: 10, topSeason: null }).includes("sws1e033zrk"));
});

test("标题写了几季的（「第一季+第三季」）按最大的那一季算：比见过的季新就留着", () => {
  // 标签只留得下第一个季（「第 1 季」），光看标签会当成旧季、集数又没超过而不看
  const hits = [hit("swmulti33zrk", { title: "凡人修仙传 第一季+第三季 更新至 3 集", tags: ["第 1 季", "更新至 3 集"] })];
  assert.deepEqual(codes({ hits, topSeason: 2 }), ["swmulti33zrk"]);
  assert.deepEqual(codes({ hits, topSeason: 3 }), [], "最大的季也见过了、集数没超过：不看");
});

test("带出去的是链接、提取码、帖子标题、时间、频道", () => {
  const [c] = pickCandidates(base({ hits: [hit("swaaaaa3zrk", { publishedAt: "2026-11-20T00:00:00Z", title: "凡人修仙传 更新至 125 集" })] }));
  assert.deepEqual(c, { code: "swaaaaa3zrk", password: "8023", url: "https://115.com/s/swaaaaa3zrk?password=8023", title: "凡人修仙传 更新至 125 集", publishedAt: "2026-11-20T00:00:00Z", source: "chan" });
});

test("订阅前面有缺的集：标题写着「更新至 N 集」、N 不小于缺的那一集的照看（缺的那一集可能就在里面）；比缺的那一集还小的照旧不看", () => {
  // 订阅转过来的追更只见过第 2 集（入库时挑中的是最新发的那一集），缺第 1 集：「更新至 02 集」的整包里有它
  const hits = [hit("swpack23zrk", { tags: ["更新至 2 集"] }), hit("swpack13zrk", { tags: ["更新至 1 集"] })];
  assert.deepEqual(codes({ hits, maxEpisode: 2 }), [], "没有缺的：不超过见过的最大集数的都不看");
  assert.deepEqual(codes({ hits, maxEpisode: 2, firstGap: 1 }).sort(), ["swpack13zrk", "swpack23zrk"]);
  // 见过 1～5、7～9，缺第 6 集：「更新至 5 集」里没有它，不看
  const more = [hit("swupto53zrk", { tags: ["更新至 5 集"] }), hit("swupto63zrk", { tags: ["更新至 6 集"] }), hit("swupto93zrk", { tags: ["更新至 9 集"] })];
  assert.deepEqual(codes({ hits: more, maxEpisode: 9, firstGap: 6 }).sort(), ["swupto63zrk", "swupto93zrk"]);
});
