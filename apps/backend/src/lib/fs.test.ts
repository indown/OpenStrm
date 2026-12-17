/**
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/lib/fs.test.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { listDirents } from "./fs.js";

let dir: string;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "openstrm-fs-"));
  fs.writeFileSync(path.join(dir, "a.strm"), "");
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

test("listDirents：头一次报不存在就再列一次（macOS 的 Docker）；真不存在、别的错照抛，不多试", async (t) => {
  const real = fsp.readdir;
  t.after(() => {
    fsp.readdir = real;
  });
  let calls = 0;
  const failing = (times: number, code: string) => {
    calls = 0;
    fsp.readdir = (async (p: string, opts: object) => {
      if (++calls <= times) throw Object.assign(new Error(code), { code });
      return (real as (p: string, opts: object) => Promise<unknown>)(p, opts);
    }) as unknown as typeof fsp.readdir;
  };
  failing(1, "ENOENT");
  assert.deepEqual((await listDirents(dir)).map((e) => e.name), ["a.strm"]);
  assert.equal(calls, 2);

  failing(0, "");
  await assert.rejects(listDirents(path.join(dir, "gone")), { code: "ENOENT" });
  assert.equal(calls, 2);

  failing(1, "EACCES");
  await assert.rejects(listDirents(dir), { code: "EACCES" });
  assert.equal(calls, 1);
});
