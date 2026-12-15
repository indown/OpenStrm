/**
 * 订一部时的默认值：按 TMDB 填哪天、默认存到哪个任务。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/services/subscribe/suggest.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { TaskDefinition } from "@openstrm/shared";
import { suggestAir, suggestTarget } from "./suggest.js";

const season = (n: number, airDate: string) => ({ season: n, name: "", airDate, episodeCount: 8 });

test("哪天上线：电影只认数字版日期，只有院线日期的不猜；剧集是那一季的首播日", () => {
  const movie = (digital: string, theatrical: string) => suggestAir({ mediaType: "movie", digital, theatrical, seasons: [] }, 0);
  assert.deepEqual(movie("2026-12-20", "2026-11-01"), { airFrom: "2026-12-20", airTo: "2026-12-20", from: "TMDB 上的数字版（流媒体）日期" });
  assert.deepEqual(movie("", "2026-12-15"), { airFrom: "", airTo: "", from: "TMDB 上只有院线日期（2026-12-15），流媒体哪天上还没有" });
  assert.equal(movie("", "").from, "TMDB 上还没有上线日期");

  const tv = { mediaType: "tv" as const, digital: "", theatrical: "", seasons: [season(3, "2026-07-03"), season(4, "")] };
  assert.deepEqual(suggestAir(tv, 3), { airFrom: "2026-07-03", airTo: "2026-07-03", from: "TMDB 上第 3 季的首播日" });
  assert.deepEqual(suggestAir(tv, 4), { airFrom: "", airTo: "", from: "TMDB 上第 4 季还没定日子" });
});

const task = (id: string, originPath: string, libraryType?: "movie" | "tv" | "mixed"): TaskDefinition => ({
  id, account: "a", originPath, targetPath: originPath, strmPrefix: "/mnt", ...(libraryType ? { organize: { libraryType } } : {}),
});

test("存到哪：上次订同一类时的 → 库类型对得上的 → 目录名像的 → 第一个", () => {
  const tasks = [task("m", "movies"), task("t", "tv"), task("x", "媒体库")];
  const sub = (mediaType: "movie" | "tv", taskId: string, subPath: string, createdAt: number) => ({ mediaType, taskId, subPath, createdAt });
  assert.deepEqual(suggestTarget(tasks, "tv", []), { taskId: "t", subPath: "" });
  assert.deepEqual(suggestTarget(tasks, "movie", []), { taskId: "m", subPath: "" });

  const typed = [...tasks, task("lib", "别的", "tv")];
  assert.equal(suggestTarget(typed, "tv", [])?.taskId, "lib", "设置里写明的库类型比目录名准");

  // 乱序给：要最近的那一次；电影的不影响剧集
  const before = [sub("tv", "x", "剧集", 200), sub("tv", "t", "", 100), sub("movie", "m", "2026", 300)];
  assert.deepEqual(suggestTarget(tasks, "tv", before), { taskId: "x", subPath: "剧集" });
  assert.deepEqual(suggestTarget(tasks, "movie", before), { taskId: "m", subPath: "2026" });
  assert.deepEqual(suggestTarget([task("t", "tv")], "tv", before), { taskId: "t", subPath: "" }, "那个任务没了，用再早一次的");

  assert.deepEqual(suggestTarget([task("only", "随便")], "tv", []), { taskId: "only", subPath: "" });
  assert.equal(suggestTarget([], "tv", before), null);
});
