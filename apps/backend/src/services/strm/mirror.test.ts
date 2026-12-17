/**
 * 网盘上改名 / 移动之后本地跟着动，在不分大小写、不分 Unicode 写法的盘上（macOS）别把刚挪过去的删了（.claude/plans/unicode-names.md）。
 * 整条链路（整理的执行、撤销）在 organize/run.itest.ts。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/services/strm/mirror.test.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import type { TaskDefinition } from "@openstrm/shared";
import { DATA_DIR } from "../../paths.js";
import { NFC, NFD, onFoldingDisk } from "../../test/spelling.js";
import { mirrorDelete, mirrorRelocate, mirrorRmdir } from "./mirror.js";

const ROOT = path.join(DATA_DIR, "mirror-test");
const task: TaskDefinition = { id: "m", account: "a", accountType: "115", originPath: "tv", targetPath: "mirror-test", strmPrefix: "/pan" };
const deps = { tasks: [task], settings: { strmExtensions: [".mkv"], downloadExtensions: [".nfo"] } };
const write = (rel: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(ROOT, rel)), { recursive: true });
  fs.writeFileSync(path.join(ROOT, rel), content);
};
const read = (rel: string) => (fs.existsSync(path.join(ROOT, rel)) ? fs.readFileSync(path.join(ROOT, rel), "utf8") : null);
/** 整理「先原地改名、再挪走」的一项：中间名字是 源目录/新名字 */
const move = (fromDir: string, from: string, toDir: string, to: string) =>
  mirrorRelocate({ oldPath: `/tv/${fromDir}/${from}`, newPath: `/tv/${toDir}/${to}`, isDir: false, oldPathAlt: `/tv/${fromDir}/${to}` }, deps);

beforeEach(() => fs.rmSync(ROOT, { recursive: true, force: true }));
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

test("目录只改了大小写或 Unicode 写法、本地的盘不分：刚挪过去的 nfo 不当成中间名字那份删掉；目录留着原来的名字，strm 内容是新路径", async () => {
  await onFoldingDisk(async () => {
    for (const [fromDir, toDir] of [["the matrix (1999)", "The Matrix (1999)"], [NFD, NFC]]) {
      write(`${fromDir}/old.nfo`, "本地改过的");
      write(`${fromDir}/old.strm`, `/pan/tv/${fromDir}/old.mkv`);
      assert.equal(await move(fromDir, "old.nfo", toDir, "new.nfo"), "moved");
      assert.equal(await move(fromDir, "old.mkv", toDir, "new.mkv"), "moved");
      assert.deepEqual(fs.readdirSync(path.join(ROOT, fromDir)).sort(), ["new.nfo", "new.strm"]);
      assert.equal(read(`${fromDir}/new.nfo`), "本地改过的");
      assert.equal(read(`${fromDir}/new.strm`), `/pan/tv/${toDir}/new.mkv`);
    }
    assert.deepEqual(fs.readdirSync(ROOT).sort(), ["the matrix (1999)", NFD].sort());
  });
});

test("文件、目录自己只改了写法、本地的盘不分：名字留着，strm 内容改成新路径", async () => {
  await onFoldingDisk(async () => {
    write(`${NFC}/${NFC}.strm`, `/pan/tv/${NFC}/${NFC}.mkv`);
    assert.equal(await mirrorRelocate({ oldPath: `/tv/${NFC}/${NFC}.mkv`, newPath: `/tv/${NFC}/${NFD}.mkv`, isDir: false }, deps), "moved");
    assert.equal(read(`${NFC}/${NFC}.strm`), `/pan/tv/${NFC}/${NFD}.mkv`);
    assert.equal(await mirrorRelocate({ oldPath: `/tv/${NFC}`, newPath: `/tv/${NFD}`, isDir: true }, deps), "moved");
    assert.equal(read(`${NFC}/${NFC}.strm`), `/pan/tv/${NFD}/${NFD}.mkv`);
    assert.deepEqual(fs.readdirSync(ROOT), [NFC]);
  });
});

test("删文件、删空目录也找得到本地那一份", async () => {
  await onFoldingDisk(async () => {
    write(`${NFC}/${NFC}.strm`, "x");
    write(`${NFC}/a.nfo`, "x");
    assert.equal(await mirrorRmdir(`/tv/${NFD}`, deps), false, "不是空的不删");
    assert.equal(await mirrorDelete(`/tv/${NFD}/${NFD}.mkv`, deps), true);
    assert.deepEqual(fs.readdirSync(path.join(ROOT, NFC)), ["a.nfo"]);
    fs.rmSync(path.join(ROOT, NFC, "a.nfo"));
    assert.equal(await mirrorRmdir(`/tv/${NFD}`, deps), true);
    assert.equal(fs.existsSync(path.join(ROOT, NFC)), false);
  });
});

test("挪到别的目录：中间名字那里真有另一份的照旧清掉", async () => {
  write("A/old.nfo", "正本");
  write("A/new.nfo", "监控在中间名字上另写的一份");
  assert.equal(await move("A", "old.nfo", "B", "new.nfo"), "moved");
  assert.equal(read("B/new.nfo"), "正本");
  assert.equal(read("A/new.nfo"), null);
});
