/**
 * 元数据双向同步的判定表（.claude/plans/meta-sync.md「判定」）。
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/services/meta-sync/decide.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { decideMetaSync, goneStillNeeded, MASS_DELETE_MIN, RECENT_MS, type DecideInput, type LocalMetaFile, type MetaStateRecord, type RemoteMetaFile } from "./decide.js";
import { NFC, NFD } from "../../test/spelling.js";

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const OLD = NOW - 3600_000; // 一小时前：不算刚改过
const OLDER = NOW - 7200_000;

const WL = new Set([".nfo", ".jpg", ".png", ".srt"]);
const VIDEO = new Set([".mkv", ".mp4"]);

function input(over: Partial<DecideInput>): DecideInput {
  return {
    whitelist: WL,
    strmExts: VIDEO,
    remotePaths: [],
    remoteMeta: [],
    local: [],
    localStrm: [],
    records: new Map(),
    sha1: new Map(),
    remoteHasHash: true,
    now: NOW,
    ...over,
  };
}
const L = (rel: string, size = 10, mtimeMs = OLD): LocalMetaFile => ({ rel, size, mtimeMs });
const R = (rel: string, id: string, size = 10, hash = "H1", contentAt = OLDER): RemoteMetaFile => ({ rel, id, size, hash, contentAt });
const rec = (remoteId: string, size = 10, mtime = OLD, sha = "H1"): MetaStateRecord => ({ localSize: size, localMtime: mtime, localSha1: sha, remoteId });

test("两边都有、内容一样（sha1 相同）→ 不动，记一条一致", () => {
  const r = decideMetaSync(
    input({ remotePaths: ["M/movie.nfo", "M/movie.mkv"], remoteMeta: [R("M/movie.nfo", "c1")], local: [L("M/movie.nfo")], sha1: new Map([["M/movie.nfo", "H1"]]) }),
  );
  assert.deepEqual(r.same, [{ local: "M/movie.nfo", remoteId: "c1", hash: "H1" }]);
  assert.deepEqual([r.uploads, r.downloads, r.deleteLocal], [[], [], []]);
});

test("两边都有、大小相同但本地 sha1 不知道：第一遍要算 sha1；第二遍还没有就算读不了", () => {
  const base = input({ remotePaths: ["a.nfo"], remoteMeta: [R("a.nfo", "c1")], local: [L("a.nfo")] });
  assert.deepEqual(decideMetaSync(base).needHash, ["a.nfo"]);
  const second = decideMetaSync({ ...base, hashPass: true });
  assert.deepEqual(second.needHash, []);
  assert.equal(second.skipped.unreadable, 1);
});

test("没有记录、内容不同：比时间——本地新就替换网盘上那份，网盘新就下载覆盖本地", () => {
  const localNewer = decideMetaSync(input({ remotePaths: ["a.nfo"], remoteMeta: [R("a.nfo", "c1", 20, "H2", OLDER)], local: [L("a.nfo", 10, OLD)] }));
  assert.deepEqual(localNewer.uploads, [{ local: "a.nfo", dir: "", name: "a.nfo", replace: [{ id: "c1", rel: "a.nfo" }], mkdirs: [] }]);
  const cloudNewer = decideMetaSync(input({ remotePaths: ["a.nfo"], remoteMeta: [R("a.nfo", "c1", 20, "H2", OLD)], local: [L("a.nfo", 10, OLDER)] }));
  assert.deepEqual(cloudNewer.downloads, [{ remote: "a.nfo", local: "a.nfo", remoteId: "c1", remoteHash: "H2" }]);
  assert.deepEqual(cloudNewer.uploads, []);
});

test("方向先看哪边变了：只有网盘换了 id，哪怕它的上传时间比本地旧，也是网盘赢（转存、还原进来的文件时间可能是旧的）", () => {
  const r = decideMetaSync(
    input({
      remotePaths: ["a.nfo"],
      remoteMeta: [R("a.nfo", "c2", 20, "H2", OLDER - 86_400_000)],
      local: [L("a.nfo", 10, OLD)],
      records: new Map([["a.nfo", rec("c1", 10, OLD)]]),
    }),
  );
  assert.deepEqual(r.downloads.map((d) => d.remote), ["a.nfo"]);
  assert.deepEqual(r.uploads, []);
});

test("只有本地改了（大小 / 修改时间和记录不同、网盘 id 没变）→ 本地赢，哪怕网盘那份时间更新", () => {
  const r = decideMetaSync(
    input({
      remotePaths: ["a.nfo"],
      remoteMeta: [R("a.nfo", "c1", 10, "H1", NOW - 1000_000)],
      local: [L("a.nfo", 12, OLD)],
      records: new Map([["a.nfo", rec("c1", 10, OLDER)]]),
    }),
  );
  assert.equal(r.uploads.length, 1);
  assert.deepEqual(r.uploads[0].replace, [{ id: "c1", rel: "a.nfo" }]);
});

test("两边都变了 → 比时间", () => {
  const records = new Map([["a.nfo", rec("c1", 10, OLDER - 1000)]]);
  const cloudNewer = decideMetaSync(input({ remotePaths: ["a.nfo"], remoteMeta: [R("a.nfo", "c2", 30, "H3", OLD + 1000)], local: [L("a.nfo", 12, OLD)], records }));
  assert.equal(cloudNewer.downloads.length, 1);
  const localNewer = decideMetaSync(input({ remotePaths: ["a.nfo"], remoteMeta: [R("a.nfo", "c2", 30, "H3", OLDER)], local: [L("a.nfo", 12, OLD)], records }));
  assert.equal(localNewer.uploads.length, 1);
});

test("两边都和记录对得上 → 什么都不做，也不用算 sha1", () => {
  const r = decideMetaSync(
    input({ remotePaths: ["a.nfo"], remoteMeta: [R("a.nfo", "c1")], local: [L("a.nfo", 10, OLD)], records: new Map([["a.nfo", rec("c1", 10, OLD, "")]]) }),
  );
  assert.deepEqual([r.needHash, r.same, r.uploads, r.downloads], [[], [], [], []]);
});

test("本地没改过时用记录里的 sha1，不用重算", () => {
  const r = decideMetaSync(
    input({ remotePaths: ["a.nfo"], remoteMeta: [R("a.nfo", "c2", 10, "H1")], local: [L("a.nfo", 10, OLD)], records: new Map([["a.nfo", rec("c1", 10, OLD, "H1")]]) }),
  );
  assert.deepEqual(r.needHash, []);
  assert.deepEqual(r.same, [{ local: "a.nfo", remoteId: "c2", hash: "H1" }], "网盘换了 id 但内容一样：只刷新记录");
});

test("同名几份：有一份和本地一样就不动；都不一样时网盘赢下最新的、本地赢把几份都删了再传", () => {
  const dupes = [R("a.nfo", "c1", 10, "H1", OLDER), R("a.nfo", "c2", 20, "H2", OLD - 10)];
  const same = decideMetaSync(input({ remotePaths: ["a.nfo"], remoteMeta: dupes, local: [L("a.nfo", 10, OLD)], sha1: new Map([["a.nfo", "H1"]]) }));
  assert.deepEqual(same.same.map((s) => s.remoteId), ["c1"]);
  assert.deepEqual([same.uploads, same.downloads], [[], []]);

  const cloudWins = decideMetaSync(input({ remotePaths: ["a.nfo"], remoteMeta: dupes, local: [L("a.nfo", 30, OLDER - 5000)] }));
  assert.deepEqual(cloudWins.downloads.map((d) => d.remoteId), ["c2"], "下 tp 最新的那份");

  const localWins = decideMetaSync(input({ remotePaths: ["a.nfo"], remoteMeta: dupes, local: [L("a.nfo", 30, OLD)] }));
  assert.deepEqual(localWins.uploads[0].replace.map((x) => x.id).sort(), ["c1", "c2"]);
});

test("配对不分大小写：本地 X.JPG 和网盘 X.jpg 是同一个；内容不同时下载覆盖用本地的名字", () => {
  const same = decideMetaSync(
    input({ remotePaths: ["M/Poster.jpg"], remoteMeta: [R("M/Poster.jpg", "c1")], local: [L("M/Poster.JPG")], sha1: new Map([["M/Poster.JPG", "H1"]]) }),
  );
  assert.deepEqual(same.same.map((s) => s.local), ["M/Poster.JPG"]);
  assert.deepEqual(same.uploads, [], "不会当成网盘上没有再传一份");

  const overwrite = decideMetaSync(input({ remotePaths: ["M/Poster.jpg"], remoteMeta: [R("M/Poster.jpg", "c1", 20, "H2", OLD)], local: [L("M/Poster.JPG", 10, OLDER)] }));
  assert.deepEqual(overwrite.downloads, [{ remote: "M/Poster.jpg", local: "M/Poster.JPG", remoteId: "c1", remoteHash: "H2" }]);
});

test("本地写法和网盘不同的（at 是网盘的写法，issue #14）：按 at 配对、算往哪里传；开文件、记录用本地的名字", () => {
  const same = decideMetaSync(
    input({ remotePaths: [`${NFD}/${NFD}.nfo`], remoteMeta: [R(`${NFD}/${NFD}.nfo`, "c1")], local: [{ ...L(`${NFC}/${NFC}.nfo`), at: `${NFD}/${NFD}.nfo` }], sha1: new Map([[`${NFC}/${NFC}.nfo`, "H1"]]) }),
  );
  assert.deepEqual([same.same.map((s) => s.local), same.uploads, same.downloads], [[`${NFC}/${NFC}.nfo`], [], []]);

  const onlyLocal = decideMetaSync(input({ remotePaths: [`${NFD}/a.mkv`], local: [{ ...L(`${NFC}/poster.jpg`), at: `${NFD}/poster.jpg` }] }));
  assert.deepEqual(onlyLocal.uploads, [{ local: `${NFC}/poster.jpg`, dir: NFD, name: "poster.jpg", replace: [], mkdirs: [] }]);
  assert.deepEqual(onlyLocal.deleteLocal, []);
});

test("网盘上有两个看着一样的（分得清写法的盘，Linux）：各归各的，传这个不能把那个当旧版删掉（评审）", () => {
  const twins = { remotePaths: [`M/${NFC}.nfo`, `M/${NFD}.nfo`], remoteMeta: [R(`M/${NFC}.nfo`, "c1", 20, "H2"), R(`M/${NFD}.nfo`, "c2", 30, "H3")] };
  const one = decideMetaSync(input({ ...twins, local: [L(`M/${NFC}.nfo`)] }));
  assert.deepEqual(one.uploads.map((u) => u.replace.map((x) => x.id)), [["c1"]]);
  assert.deepEqual(one.downloads.map((d) => d.remoteId), ["c2"]);
  const both = decideMetaSync(input({ ...twins, local: [L(`M/${NFC}.nfo`), L(`M/${NFD}.nfo`)] }));
  assert.deepEqual(both.skipped, {});
  assert.deepEqual(both.uploads.map((u) => u.replace.map((x) => x.id)), [["c1"], ["c2"]]);
});

test("附属文件跟着哪个视频：盘不分 Unicode 写法时也不分，视频没了的删本地、不传上去；分得清的盘照旧当两个名字", () => {
  const gone = [`S/${NFD}.strm`];
  const base = { remotePaths: ["S/other.mkv"], localStrm: gone, local: [L(`S/${NFC}-thumb.jpg`)] };
  const folded = decideMetaSync(input({ ...base, anySpelling: true }));
  assert.deepEqual([folded.deleteLocal, folded.uploads], [[`S/${NFC}-thumb.jpg`], []]);
  const strict = decideMetaSync(input(base));
  assert.deepEqual([strict.deleteLocal, strict.uploads.length], [[], 1]);

  const still = (over: object) => goneStillNeeded({ gone, remotePaths: ["S/other.mkv"], strmExts: VIDEO, localMeta: [`S/${NFC}-thumb.jpg`], ...over });
  assert.deepEqual(still({ anySpelling: true }), gone);
  assert.deepEqual(still({ anySpelling: true, remotePaths: [`S/${NFC}.mkv`] }), [], "视频又回来了（换了种写法）");
  assert.deepEqual(still({}), []);
});

test("本地两个只差大小写的文件配到同一个：都跳过，网盘那份也不下", () => {
  const r = decideMetaSync(input({ remotePaths: ["x.jpg"], remoteMeta: [R("x.jpg", "c1")], local: [L("X.JPG"), L("x.jpg")] }));
  assert.equal(r.skipped["case-conflict"], 2);
  assert.deepEqual([r.uploads, r.downloads, r.same], [[], [], []]);
});

test("本地有、网盘没有：父目录在 → 上传；父目录没了 → 删本地；附属目录（可以多层）→ 先建再传；中间夹着别的目录 → 删本地", () => {
  const remotePaths = ["Movie/movie.mkv", "Show/Season 1/e1.mkv"];
  const r = decideMetaSync(
    input({
      remotePaths,
      local: [
        L("Movie/poster.jpg"),
        L("Gone Movie/poster.jpg"),
        L("Movie/extrafanart/fanart1.jpg"),
        L("Movie/Extras/Behind The Scenes/bts.jpg"),
        L("Movie/extras/Other/x.jpg"),
        L("tvshow.nfo"),
      ],
    }),
  );
  const ups = new Map(r.uploads.map((u) => [u.local, u]));
  assert.deepEqual(ups.get("Movie/poster.jpg"), { local: "Movie/poster.jpg", dir: "Movie", name: "poster.jpg", replace: [], mkdirs: [] });
  assert.deepEqual(ups.get("Movie/extrafanart/fanart1.jpg")?.mkdirs, ["Movie/extrafanart"]);
  assert.deepEqual(ups.get("Movie/Extras/Behind The Scenes/bts.jpg")?.mkdirs, ["Movie/Extras", "Movie/Extras/Behind The Scenes"]);
  assert.ok(ups.has("tvshow.nfo"), "任务根下的直接上传");
  assert.deepEqual(r.deleteLocal.sort(), ["Gone Movie/poster.jpg", "Movie/extras/Other/x.jpg"]);
});

test("顶层空目录也算网盘上有这个目录", () => {
  const r = decideMetaSync(input({ remotePaths: ["Empty Show", "x.mkv"], local: [L("Empty Show/tvshow.nfo")] }));
  assert.deepEqual(r.uploads.map((u) => u.local), ["Empty Show/tvshow.nfo"]);
});

test("跟着网盘上已经没了的视频走的附属文件：本地删、不上传；跟着还在的视频、目录级的照常上传", () => {
  const r = decideMetaSync(
    input({
      remotePaths: ["S/Season 1/S01E06.mkv"],
      localStrm: ["S/Season 1/S01E05.strm", "S/Season 1/S01E06.strm"],
      local: [L("S/Season 1/S01E05.nfo"), L("S/Season 1/S01E05-thumb.jpg"), L("S/Season 1/S01E05.zh.srt"), L("S/Season 1/S01E06.nfo"), L("S/Season 1/season.nfo")],
    }),
  );
  assert.deepEqual(r.deleteLocal.sort(), ["S/Season 1/S01E05-thumb.jpg", "S/Season 1/S01E05.nfo", "S/Season 1/S01E05.zh.srt"]);
  assert.deepEqual(r.uploads.map((u) => u.local).sort(), ["S/Season 1/S01E06.nfo", "S/Season 1/season.nfo"]);
});

test("网盘有、本地没有 → 下载；还没被搜索收录的也下（导出里的路径就够）", () => {
  const r = decideMetaSync(input({ remotePaths: ["a.nfo", "b.nfo"], remoteMeta: [R("a.nfo", "c1")] }));
  assert.deepEqual(r.downloads.map((d) => d.remote).sort(), ["a.nfo", "b.nfo"]);
});

test("这一轮跳过：刚改过、0 字节、导出里有但没收录（本地也有）、搜索里有但对不上导出", () => {
  const r = decideMetaSync(
    input({
      remotePaths: ["a.nfo", "b.nfo", "c.nfo"],
      remoteMeta: [R("a.nfo", "c1", 99), R("ghost/x.nfo", "c9")],
      local: [L("a.nfo", 10, NOW - RECENT_MS + 1000), L("b.nfo", 0), L("c.nfo")],
    }),
  );
  assert.deepEqual(r.skipped, { "path-mismatch": 1, recent: 1, empty: 1, "not-indexed": 1 });
  assert.deepEqual([r.uploads, r.downloads, r.deleteLocal], [[], [], []]);
});

test("一轮要删的太多（像是导出不全）：这一轮不删，给提醒，调用方连 strm 的清理一起跳过", () => {
  const n = MASS_DELETE_MIN + 1;
  const local = Array.from({ length: n }, (_, i) => L(`Gone ${i}/poster.jpg`));
  const r = decideMetaSync(input({ remotePaths: ["other/x.mkv"], local }));
  assert.equal(r.massDelete, true);
  assert.deepEqual(r.deleteLocal, []);
  assert.equal(r.massDeleteCandidates.length, n, "要删的留着：过一阵子还是这样，调用方照删");
  assert.equal(r.skipped["mass-delete"], n);
  assert.match(r.warning ?? "", /不删/);
});

test("远端目录为空而本地有：整步跳过", () => {
  const r = decideMetaSync(input({ remotePaths: [], local: [L("a.nfo")] }));
  assert.match(r.warning ?? "", /远端目录为空/);
  assert.deepEqual([r.uploads, r.deleteLocal, r.downloads], [[], [], []]);
});

test("记录里两边都没了的路径：可以删", () => {
  const r = decideMetaSync(
    input({ remotePaths: ["a.nfo"], remoteMeta: [R("a.nfo", "c1")], local: [L("a.nfo")], sha1: new Map([["a.nfo", "H1"]]), records: new Map([["gone.nfo", rec("c0")], ["a.nfo", rec("c1", 10, OLD, "H1")]]) }),
  );
  assert.deepEqual(r.staleRecords, ["gone.nfo"]);
});

test("网盘不给哈希：只比大小；记录说本地改过、大小没变，也当内容变了", () => {
  const changed = decideMetaSync(
    input({
      remoteHasHash: false,
      remotePaths: ["a.nfo"],
      remoteMeta: [{ rel: "a.nfo", id: "c1", size: 10, contentAt: OLDER }],
      local: [L("a.nfo", 10, OLD)],
      records: new Map([["a.nfo", rec("c1", 10, OLDER - 5000, "")]]),
    }),
  );
  assert.equal(changed.uploads.length, 1);
  const fresh = decideMetaSync(input({ remoteHasHash: false, remotePaths: ["a.nfo"], remoteMeta: [{ rel: "a.nfo", id: "c1", size: 10 }], local: [L("a.nfo", 10, OLD)] }));
  assert.deepEqual(fresh.same.map((s) => s.remoteId), ["c1"]);
});

test("白名单外的不管", () => {
  const r = decideMetaSync(input({ remotePaths: ["a.mkv", "b.txt"], local: [L("c.txt")], remoteMeta: [R("b.txt", "x")] }));
  assert.deepEqual([r.uploads, r.downloads, r.deleteLocal], [[], [], []]);
});

test("刚下载 / 刚核对过的（和记录一样）不算「刚改过」：不跳过、也不计数", () => {
  const justNow = NOW - 30_000;
  const r = decideMetaSync(
    input({ remotePaths: ["a.nfo"], remoteMeta: [R("a.nfo", "c1")], local: [L("a.nfo", 10, justNow)], records: new Map([["a.nfo", rec("c1", 10, justNow)]]) }),
  );
  assert.deepEqual(r.skipped, {});
  assert.deepEqual([r.uploads, r.downloads, r.needHash], [[], [], []]);
  const edited = decideMetaSync(
    input({ remotePaths: ["a.nfo"], remoteMeta: [R("a.nfo", "c1")], local: [L("a.nfo", 12, justNow)], records: new Map([["a.nfo", rec("c1", 10, OLD)]]) }),
  );
  assert.equal(edited.skipped.recent, 1, "本地真改过、又是刚改的：这一轮先不动");
});

test("strm 已经清掉的视频（gone）照样当线索：跟着它的附属文件删本地，不上传", () => {
  const base = input({ remotePaths: ["S/e2.mkv"], local: [L("S/e1.nfo"), L("S/e1-thumb.jpg"), L("S/e2.nfo"), L("S/tvshow.nfo")] });
  assert.deepEqual(decideMetaSync(base).uploads.map((u) => u.local), ["S/e1.nfo", "S/e1-thumb.jpg", "S/e2.nfo", "S/tvshow.nfo"], "没有线索时只能当成本地新加的");
  const r = decideMetaSync({ ...base, gone: ["S/e1.strm"] });
  assert.deepEqual(r.deleteLocal, ["S/e1.nfo", "S/e1-thumb.jpg"]);
  assert.deepEqual(r.uploads.map((u) => u.local), ["S/e2.nfo", "S/tvshow.nfo"]);
  // 视频又回来了：网盘上有同名的，线索不算数
  assert.deepEqual(decideMetaSync({ ...base, remotePaths: ["S/e1.mkv", "S/e2.mkv"], gone: ["S/e1.strm"] }).deleteLocal, []);
});

test("要不要接着记：网盘上没再出现、本地还有跟着它的才记；按最长的名字认，别的目录同名的不算", () => {
  const need = (over: Partial<Parameters<typeof goneStillNeeded>[0]>) =>
    goneStillNeeded({ gone: ["S/e1.strm", "S/e2.strm"], remotePaths: ["S/x.mkv"], strmExts: VIDEO, localMeta: ["S/e1.nfo"], ...over });
  assert.deepEqual(need({}), ["S/e1.strm"]);
  assert.deepEqual(need({ localMeta: [] }), [], "跟着它的都处理完了");
  assert.deepEqual(need({ remotePaths: ["S/e1.mp4"] }), [], "视频又回来了（换了封装也算）");
  assert.deepEqual(need({ localMeta: ["T/e1.nfo"] }), [], "别的目录里同名的不算");
  assert.deepEqual(need({ gone: ["S/e1.strm"], remotePaths: ["S/e1.5.mkv"], localMeta: ["S/e1.5.nfo"] }), [], "e1.5.nfo 跟的是 e1.5，不是 e1");
});
