/**
 * strm 内容检查规则：期望内容从本地路径推算、内容只取扩展名、编码开关两个方向都不重复编码。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/services/strm/inspect.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { TaskDefinition } from "@openstrm/shared";
import { strmContent } from "./naming.js";
import { episodeKey, inspectStrm, isForeignStrm, showDirOf } from "./inspect.js";
import { NFC, NFD } from "../../test/spelling.js";

const plain: TaskDefinition = { id: "t", account: "a", originPath: "tv", targetPath: "tv", strmPrefix: "/mnt/pan" };
const enc: TaskDefinition = { ...plain, id: "e", strmPrefix: "http://h/d", enablePathEncoding: true };

test("未编码任务：内容和本地路径对得上就是一致，网盘路径原样解析出来", () => {
  const r = inspectStrm(plain, "Show/S1/ep1.strm", "/mnt/pan/tv/Show/S1/ep1.mkv");
  assert.equal(r.matches, true);
  assert.equal(r.rewritable, true);
  assert.equal(r.reason, undefined);
  assert.equal(r.ext, ".mkv");
  assert.equal(r.expectedRemote, "tv/Show/S1/ep1.mkv");
  assert.equal(r.actualRemote, "tv/Show/S1/ep1.mkv");
});

test("originPath 带前导 / 时期望内容照写入方的样子带双斜杠", () => {
  const t = { ...plain, originPath: "/tv" };
  const r = inspectStrm(t, "Show/ep1.strm", "/mnt/pan//tv/Show/ep1.mkv");
  assert.equal(r.matches, true);
  assert.equal(r.actualRemote, "/tv/Show/ep1.mkv");
});

test("编码任务：期望按段编码；旧版整串 encodeURI 的内容判过期但可重写，路径能解回来", () => {
  const rel = "Why? (2020)/Re#1 100%.strm";
  const old = encodeURI("http://h/d/tv/Why? (2020)/Re#1 100%.mkv");
  const r = inspectStrm(enc, rel, old);
  assert.equal(r.matches, false);
  assert.equal(r.rewritable, true);
  assert.equal(r.expectedContent, "http://h/d/tv/Why%3F%20(2020)/Re%231%20100%25.mkv");
  assert.equal(r.actualRemote, "tv/Why? (2020)/Re#1 100%.mkv");
  assert.equal(inspectStrm(enc, rel, r.expectedContent).matches, true, "重写后的内容就是一致的");
});

test("编码开关两个方向：都按本地路径重算，不会出现 %2520", () => {
  const encodedContent = "/mnt/pan/tv/A%20B/ep%201.mkv";
  const off = inspectStrm(plain, "A B/ep 1.strm", encodedContent);
  assert.equal(off.matches, false);
  assert.equal(off.rewritable, true);
  assert.equal(off.expectedContent, "/mnt/pan/tv/A B/ep 1.mkv");
  assert.equal(off.actualRemote, "tv/A B/ep 1.mkv");

  const onTask = { ...plain, enablePathEncoding: true };
  const on = inspectStrm(onTask, "A B/ep 1.strm", "/mnt/pan/tv/A B/ep 1.mkv");
  assert.equal(on.matches, false);
  assert.equal(on.expectedContent, "/mnt/pan/tv/A%20B/ep%201.mkv");
  assert.ok(!on.expectedContent.includes("%2520"));
  assert.equal(inspectStrm(onTask, "A B/ep 1.strm", on.expectedContent).matches, true);
});

test("文件名里字面的 % 原样对得上就不解码", () => {
  const r = inspectStrm(plain, "100%25 done.strm", "/mnt/pan/tv/100%25 done.mkv");
  assert.equal(r.matches, true);
  assert.equal(r.actualRemote, "tv/100%25 done.mkv");
});

test("前缀已改：prefix-mismatch，解析不出网盘路径，但期望内容正确且可重写", () => {
  const t = { ...plain, strmPrefix: "/new" };
  const r = inspectStrm(t, "Show/ep1.strm", "/old/tv/Show/ep1.mkv");
  assert.equal(r.reason, "prefix-mismatch");
  assert.equal(r.actualRemote, null);
  assert.equal(r.rewritable, true);
  assert.equal(r.matches, false);
  assert.equal(r.expectedContent, "/new/tv/Show/ep1.mkv");
});

test("内容里的文件名和本地文件名对不上：name-mismatch，不可重写，但仍给出应有内容", () => {
  const r = inspectStrm(plain, "Show/ep1.strm", "/mnt/pan/tv/Show/ep2.mkv");
  assert.equal(r.reason, "name-mismatch");
  assert.equal(r.rewritable, false);
  assert.equal(r.actualRemote, null);
  assert.equal(r.expectedContent, "/mnt/pan/tv/Show/ep1.mkv");
});

test("空内容 / 没有扩展名 / 指向另一个 strm：empty、no-ext，不可重写", () => {
  assert.equal(inspectStrm(plain, "a.strm", "   \n").reason, "empty");
  assert.equal(inspectStrm(plain, "a.strm", "/mnt/pan/tv/a").reason, "no-ext");
  assert.equal(inspectStrm(plain, "a.strm", "/mnt/pan/tv/a.strm").reason, "no-ext");
  assert.equal(inspectStrm(plain, "a.strm", "/mnt/pan/tv/a").rewritable, false);
});

test("尾部换行算过期，可重写成规范内容", () => {
  const r = inspectStrm(plain, "Show/ep1.strm", "/mnt/pan/tv/Show/ep1.mkv\n");
  assert.equal(r.matches, false);
  assert.equal(r.rewritable, true);
  assert.equal(r.actualRemote, "tv/Show/ep1.mkv");
  assert.equal(r.expectedContent, "/mnt/pan/tv/Show/ep1.mkv");
});

test("文件名里带点：a.b.strm 的期望是 a.b.mkv，不是 a.mkv", () => {
  const r = inspectStrm(plain, "Show/a.b.strm", "/mnt/pan/tv/Show/a.b.mkv");
  assert.equal(r.matches, true);
  assert.equal(r.expectedRemote, "tv/Show/a.b.mkv");
  assert.equal(strmContent(plain.strmPrefix, r.expectedRemote, false), r.expectedContent);
});

test("只差 Unicode 写法的算一致，以内容里的为准：文件名不同、只有目录不同、编码过的都一样（issue #14）", () => {
  // 本地留着先建的那种写法（macOS 的盘），内容里写的是网盘上的写法
  const both = inspectStrm(plain, `${NFC}/${NFC}.strm`, `/mnt/pan/tv/${NFD}/${NFD}.mkv`);
  assert.equal(both.reason, undefined);
  assert.equal(both.matches, true);
  assert.equal(both.actualRemote, `tv/${NFD}/${NFD}.mkv`);
  assert.equal(both.expectedRemote, `tv/${NFD}/${NFD}.mkv`, "按本地的写法改会指向一个不存在的网盘路径");

  const dirOnly = inspectStrm(plain, `${NFC}/film.strm`, `/mnt/pan/tv/${NFD}/film.mkv`);
  assert.deepEqual([dirOnly.matches, dirOnly.actualRemote], [true, `tv/${NFD}/film.mkv`]);

  const encoded = inspectStrm(enc, `${NFC}/film.strm`, strmContent("http://h/d", `tv/${NFD}/film.mkv`, true));
  assert.deepEqual([encoded.matches, encoded.actualRemote], [true, `tv/${NFD}/film.mkv`]);
});

test("改了前缀、任务目录或编码开关要重写的：前面按任务的来，后面留着内容里的写法", () => {
  const moved = { ...plain, strmPrefix: "/new", originPath: "media/tv" };
  const r = inspectStrm(moved, `${NFC}/${NFC}.strm`, `/mnt/pan/tv/${NFD}/${NFD}.mkv`);
  assert.deepEqual([r.reason, r.rewritable], ["prefix-mismatch", true]);
  assert.equal(r.expectedContent, `/new/media/tv/${NFD}/${NFD}.mkv`);

  const turnedOn = inspectStrm({ ...plain, enablePathEncoding: true }, `${NFC}/${NFC}.strm`, `/mnt/pan/tv/${NFD}/${NFD}.mkv`);
  assert.equal(turnedOn.expectedContent, strmContent("/mnt/pan", `tv/${NFD}/${NFD}.mkv`, true));
});

test("只差大小写的看得出来，照旧算对不上", () => {
  const r = inspectStrm(plain, "show/ep1.strm", "/mnt/pan/tv/Show/ep1.mkv");
  assert.deepEqual([r.matches, r.expectedRemote, r.actualRemote], [false, "tv/show/ep1.mkv", "tv/Show/ep1.mkv"]);
});

test("内容编没编码看整段路径：目录编码过、文件名是英文的，网盘路径也要解出来", () => {
  const content = strmContent("http://h/d", "tv/某剧/S01E01.mkv", true);
  const r = inspectStrm(enc, "某剧/S01E01.strm", content);
  assert.deepEqual([r.matches, r.actualRemote], [true, "tv/某剧/S01E01.mkv"]);
  // 后来关掉了编码：内容还是编码的，照样解得出来，重写成不编码的
  const off = inspectStrm({ ...enc, enablePathEncoding: false }, "某剧/S01E01.strm", content);
  assert.deepEqual([off.matches, off.actualRemote, off.expectedContent], [false, "tv/某剧/S01E01.mkv", "http://h/d/tv/某剧/S01E01.mkv"]);
  // 任务目录改过名，整段对不上：开着编码就按编码过的解
  const elsewhere = inspectStrm(enc, "新名字/S01E01.strm", content);
  assert.equal(elsewhere.actualRemote, "tv/某剧/S01E01.mkv");
});

test("isForeignStrm：命中兄弟任务的前缀 + originPath 才算别人的；本任务改了 originPath 的旧内容仍归本任务", () => {
  const sib: TaskDefinition = { ...plain, id: "s", originPath: "tv2" };
  assert.equal(isForeignStrm("/mnt/pan/tv2/x.mkv", plain, [sib]), true);
  assert.equal(isForeignStrm("/mnt/pan/tv2/x%20y.mkv", plain, [sib]), true, "编码过的也认");
  assert.equal(isForeignStrm("/mnt/pan/tv/x.mkv", plain, [sib]), false);
  const renamed = { ...plain, originPath: "tv_new" };
  assert.equal(isForeignStrm("/mnt/pan/tv/x.mkv", renamed, [sib]), false, "谁也不命中 → 本任务的旧内容");
  assert.equal(isForeignStrm("/mnt/pan/tv/x.mkv", plain, [plain]), false, "自己不算兄弟");
});

test("episodeKey / showDirOf", () => {
  assert.deepEqual(episodeKey("Show.S01E01.1080p.mkv"), { season: 1, episode: 1 });
  assert.deepEqual(episodeKey("show s1e1.strm"), { season: 1, episode: 1 });
  assert.deepEqual(episodeKey("Show.S01E01E02.mkv"), { season: 1, episode: 1 });
  assert.equal(episodeKey("movie.mkv"), null);
  assert.equal(showDirOf("tv/Show/Season 01/ep.strm"), "tv/Show");
  assert.equal(showDirOf("Show/S02/ep.strm"), "Show");
  assert.equal(showDirOf("Show/第2季/ep.strm"), "Show");
  assert.equal(showDirOf("Show/Specials/ep.strm"), "Show");
  assert.equal(showDirOf("Show/ep.strm"), "Show");
  assert.equal(showDirOf("ep.strm"), "");
  assert.equal(showDirOf("Season 1/ep.strm"), "");
});
