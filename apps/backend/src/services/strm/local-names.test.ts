/**
 * 网盘的名字在本地该用哪个名字去开（issue #14，.claude/plans/unicode-names.md）。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/services/strm/local-names.test.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { after, before, test } from "node:test";
import { DATA_DIR } from "../../paths.js";
import { diskFolds, NFC, NFD, onFoldingDisk } from "../../test/spelling.js";
import { hasTwoSpellings, matchLocalNames, nameKeyOn, nameRules, onDisk, pairNames } from "./local-names.js";
import { nameKey } from "./naming.js";

const ROOT = path.join(DATA_DIR, "local-names-test");
before(() => {
  fs.mkdirSync(path.join(ROOT, NFC, "Season 1"), { recursive: true });
  fs.writeFileSync(path.join(ROOT, NFC, `${NFC}.strm`), "");
  fs.mkdirSync(path.join(ROOT, "the matrix"), { recursive: true });
});
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

test("pairNames：只差写法的认成同一个，来回换得对；只有本地有的跟着所在目录换", () => {
  const local = [NFC, `${NFC}/${NFC}.strm`, `${NFC}/film.strm`, `${NFC}/poster.jpg`, `${NFC}/extras`, `${NFC}/extras/x.jpg`, "the matrix", "the matrix/the matrix.strm", "别的", "别的/a.strm"];
  const names = pairNames([`${NFD}/${NFD}.strm`, `${NFD}/film.strm`, "The Matrix/The Matrix.strm", "别的/a.strm", "新的/b.strm"], local, nameKey);
  assert.ok(names);
  const remote = [NFD, `${NFD}/${NFD}.strm`, `${NFD}/film.strm`, `${NFD}/poster.jpg`, `${NFD}/extras`, `${NFD}/extras/x.jpg`, "The Matrix", "The Matrix/The Matrix.strm", "别的", "别的/a.strm"];
  assert.deepEqual(local.map(names.respell), remote);
  assert.deepEqual(remote.map(names.locate), local);
  assert.equal(names.locate(`${NFD}/new.strm`), `${NFC}/new.strm`, "新文件落进已有的那个目录");
  assert.equal(names.locate("新的/b.strm"), "新的/b.strm");
  assert.equal(names.aliases.get(`${NFD}/film.strm`), `${NFC}/film.strm`);
  assert.equal(names.aliases.has("别的/a.strm"), false);
  assert.deepEqual([`${NFD}/film.strm`, "别的/a.strm", "新的/b.strm"].map(names.isNew), [false, false, true]);
});

test("pairNames：网盘上目录和文件写法不一致，本地不管全是哪一种都对得上（issue 里改成 NFC 也没用的那种）", () => {
  for (const form of [NFC, NFD]) {
    const names = pairNames([`${NFC}/${NFD}.strm`], [form, `${form}/${form}.strm`], nameKey);
    assert.equal(names?.respell(`${form}/${form}.strm`), `${NFC}/${NFD}.strm`);
    assert.equal(names?.locate(`${NFC}/${NFD}.strm`), `${form}/${form}.strm`);
  }
});

test("pairNames：网盘上两个看着一样的目录并存、本地只有一个：各自的文件都找得到，写法和本地一样的那个照旧", () => {
  const local = [NFC, `${NFC}/a.strm`, `${NFC}/b.strm`, `${NFC}/${NFC}.strm`, `${NFC}/poster.jpg`];
  const names = pairNames([`${NFC}/a.strm`, `${NFC}/${NFC}.strm`, `${NFD}/b.strm`, `${NFD}/${NFD}.strm`], local, nameKey);
  assert.ok(names);
  assert.deepEqual(local.map(names.respell), [NFC, `${NFC}/a.strm`, `${NFD}/b.strm`, `${NFC}/${NFC}.strm`, `${NFC}/poster.jpg`]);
  assert.equal(names.locate(`${NFD}/b.strm`), `${NFC}/b.strm`);
  assert.equal(names.aliases.get(`${NFD}/${NFD}.strm`), `${NFC}/${NFC}.strm`, "同名的那两个都算本地有了");
});

test("pairNames：本地还是空的、网盘上有两个看着一样的目录：都落进先碰到的那个，同名的只建一份", () => {
  const remote = [`${NFC}/a.strm`, `${NFC}/${NFC}.strm`, `${NFD}/b.strm`, `${NFD}/${NFD}.strm`];
  const names = pairNames(remote, [], nameKey);
  assert.deepEqual(remote.map((p) => names?.locate(p)), [`${NFC}/a.strm`, `${NFC}/${NFC}.strm`, `${NFC}/b.strm`, `${NFC}/${NFC}.strm`]);
  assert.deepEqual(remote.map((p) => names?.isNew(p)), [true, true, true, false]);
  assert.equal(names?.aliases.size, 0);
});

test("pairNames：名字都逐字对得上、或者本地压根没有的，是 null", () => {
  assert.equal(pairNames([`${NFC}/a.strm`, "新的/b.strm"], [NFC, `${NFC}/a.strm`, `${NFC}/gone.strm`], nameKey), null);
  assert.equal(pairNames(["a/b.strm"], [], nameKey), null);
});

test("nameRules：和这块盘真实的一样，不留下试探用的文件；还没建的目录看它上一层；同一个目录只试一次", async () => {
  const rules = await nameRules(ROOT);
  assert.equal(rules.anySpelling, diskFolds);
  assert.deepEqual(fs.readdirSync(ROOT).sort(), [NFC, "the matrix"].sort());
  assert.deepEqual(await nameRules(path.join(ROOT, "还没建", "的")), rules);
  assert.equal(fs.existsSync(path.join(ROOT, "还没建")), false);
  assert.equal(await nameRules(ROOT), rules);
});

test("nameRules：试探用的文件删不掉（被占着、只许建不许删的共享目录），结果照样算数，不把整次同步带倒（评审）", async () => {
  const dir = path.join(ROOT, "busy");
  fs.mkdirSync(dir);
  const rm = fsp.rm;
  fsp.rm = async () => {
    throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
  };
  try {
    assert.equal((await nameRules(dir)).anySpelling, diskFolds);
  } finally {
    fsp.rm = rm;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("分得清的盘（Linux）：原样拼路径，不去对清单", { skip: diskFolds ? "这块盘不分写法" : false }, async () => {
  assert.equal(await onDisk(ROOT, `${NFD}/x.strm`), path.join(ROOT, NFD, "x.strm"));
  assert.equal(await nameKeyOn(ROOT), null);
  assert.equal(await matchLocalNames(ROOT, () => assert.fail("不该来要清单")), null);
});

test("onDisk：沿途已经有的用本地的名字，还没有的照网盘的写；一批里列过的目录不再列", async () => {
  await onFoldingDisk(async () => {
    assert.equal(await onDisk(ROOT, `${NFD}/${NFD}.strm`), path.join(ROOT, NFC, `${NFC}.strm`));
    assert.equal(await onDisk(ROOT, `${NFD}/season 1/${NFD}.strm`), path.join(ROOT, NFC, "Season 1", `${NFD}.strm`), "Season 1 里还没有它：照网盘的写");
    assert.equal(await onDisk(ROOT, "The Matrix/a/b.strm"), path.join(ROOT, "the matrix", "a", "b.strm"));
    assert.equal(await onDisk(ROOT, ""), ROOT);
    const listings = new Map<string, Promise<string[]>>();
    await onDisk(ROOT, `${NFD}/a.strm`, listings);
    const first = listings.get(ROOT);
    await onDisk(ROOT, `${NFD}/b.strm`, listings);
    assert.equal(listings.get(ROOT), first);
    const key = await nameKeyOn(ROOT);
    assert.equal(key?.("the MATRIX"), key?.("The Matrix"));
  });
});

test("hasTwoSpellings：带重音、日文浊音、韩文的有两种写法；英文、汉字只有一种", () => {
  for (const name of [NFC, NFD, "ガンダム", "한국"]) assert.equal(hasTwoSpellings(name), true, name);
  for (const name of ["The Matrix", "沙丘", "进击的巨人"]) assert.equal(hasTwoSpellings(name), false, name);
});
