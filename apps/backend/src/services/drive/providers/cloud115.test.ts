/**
 * 115 Provider 的路径解析：115 对不存在的路径回 id 0，这才是「目录不存在」；
 * cookie 失效、超时这些错误必须原样抛出，不能说成目录不存在（同步会误报「源目录已改名」，cookie 告警发不出来）。
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { Cloud115ApiError } from "../../cloud-115/client.js";
import { markLandedUnknown, Upload115Error } from "../../cloud-115/upload.js";
import { RemoteDirNotFoundError } from "../types.js";
import { Cloud115Provider, setCloud115ProviderDeps } from "./cloud115.js";

const provider = new Cloud115Provider({ accountType: "115", name: "p115", cookie: "c" });

after(() => setCloud115ProviderDeps(null));

test("getid 回 id 0 → 目录不存在：resolvePath 是 null、listSubtree 是 RemoteDirNotFoundError", async () => {
  setCloud115ProviderDeps({ fsDirGetId: async () => ({ id: 0 }) });
  assert.equal(await provider.resolvePath("tv/nope"), null);
  await assert.rejects(provider.listSubtree("tv/nope"), RemoteDirNotFoundError);
});

test("getid 回真 id → 目录", async () => {
  setCloud115ProviderDeps({ fsDirGetId: async () => ({ id: 123 }) });
  assert.deepEqual(await provider.resolvePath("/tv/Show/"), { id: "123", isDir: true });
});

test("getid 抛错（请重新登录 / 超时）→ 原样抛出，不是「目录不存在」", async () => {
  setCloud115ProviderDeps({
    fsDirGetId: async () => {
      throw new Cloud115ApiError("115：请重新登录（errno 990001）", 990001);
    },
  });
  await assert.rejects(provider.resolvePath("tv/Show"), (e: unknown) => e instanceof Error && /请重新登录/.test(e.message) && !(e instanceof RemoteDirNotFoundError));
  await assert.rejects(provider.listSubtree("tv/Show"), (e: unknown) => e instanceof Error && /请重新登录/.test(e.message) && !(e instanceof RemoteDirNotFoundError));
  assert.equal(provider.classifyError(new Cloud115ApiError("115：请重新登录（errno 990001）", 990001)), "auth");
  assert.equal(provider.classifyError(new Error("115：请重新登录（errno 990001）")), null, "只认接口层的错误类，普通 Error 的文案不猜（里面可能是路径）");
});

test("probe（账户页的检测）：webapi 列一条根目录（必须 fresh）+ proapi 拿编的 pickcode 取直链；回文件层面的错算过，登录失效 / 连不上照常抛", async () => {
  const seen: string[] = [];
  const answer = (err: Error | null) => async (pickcode: string | number) => {
    seen.push(`download ${pickcode}`);
    if (err) throw err;
    return "";
  };
  const okFiles = async (cid: number | string, opts: { limit?: number; fresh?: boolean }) => {
    seen.push(`files ${cid} limit=${opts.limit} fresh=${opts.fresh}`);
    return { data: [], count: 0 } as never;
  };
  // 会话认了：115 回「文件不存在」（编的 pickcode）——算过
  setCloud115ProviderDeps({ fsFiles: okFiles, getDownloadUrlWeb: answer(new Cloud115ApiError("115：文件不存在或已删除。（errno 50015，/android/2.0/ufile/download）", 50015)) });
  await provider.probe();
  assert.deepEqual(seen, ["files 0 limit=1 fresh=true", "download openstrmprobe"], "不带 fresh 会落在进程内的目录缓存上，换了 cookie 也可能「通过」");

  // proapi 不认（网页版 cookie 就是这样：webapi 能列、proapi 回 errno 99）：照常抛，分类器认成登录失效
  setCloud115ProviderDeps({ fsFiles: okFiles, getDownloadUrlWeb: answer(new Cloud115ApiError("115：请重新登录（errno 99，/android/2.0/ufile/download）", 99)) });
  await assert.rejects(provider.probe(), (e: unknown) => provider.classifyError(e) === "auth");

  // 连不上不是 115 的回答：照常抛（检测那边按网络问题说，不记）
  setCloud115ProviderDeps({ fsFiles: okFiles, getDownloadUrlWeb: answer(new Error("connect ECONNREFUSED")) });
  await assert.rejects(provider.probe(), /ECONNREFUSED/);

  // webapi 就不认：不再问 proapi
  seen.length = 0;
  setCloud115ProviderDeps({
    fsFiles: async () => {
      throw new Cloud115ApiError("115：登录超时（errno 990001）", 990001);
    },
    getDownloadUrlWeb: answer(null),
  });
  await assert.rejects(provider.probe(), (e: unknown) => provider.classifyError(e) === "auth");
  assert.deepEqual(seen, []);
});

/* ------------------------- listMetaFiles（元数据双向同步） ------------------------- */

type SearchCall = { cid: string; suffix: string; offset: number };

test("listMetaFiles：每个扩展名搜一次（不分大小写、去重）、按 1150 翻页；父目录 id 还原成相对路径，暂存区和根外面的不回", async () => {
  const calls: SearchCall[] = [];
  const resolved: string[] = [];
  const dirs: Record<string, string> = { "10": "/tv/Show", "11": "/tv/Show/Season 1", "12": "/tv/Show/归档", "13": "/movie" };
  const nfo = Array.from({ length: 1151 }, (_, i) => ({ n: `e${i}.nfo`, fid: 1000 + i, cid: 11, fc: 1, s: "7", sha: "ab", tp: "1700000000" }));
  setCloud115ProviderDeps({
    fsDirGetId: async () => ({ id: 10 }),
    fsSearchFiles: async (cid, suffix, { offset = 0, limit = 1150 }) => {
      calls.push({ cid, suffix, offset });
      if (suffix === "nfo") return { data: nfo.slice(offset, offset + limit) as never, count: nfo.length };
      if (suffix === "jpg") {
        return {
          data: [
            { n: "poster.jpg", fid: 1, cid: 10, fc: 1, s: 3, sha: "cd", tp: 1700000001 },
            { n: "e0.nfo", fid: 1000, cid: 11, fc: 1, s: "7", sha: "ab" }, // 和 nfo 那次搜到的同一个：去重
            { n: "x.jpg", fid: 2, cid: 12, fc: 1, s: 1, sha: "ef" }, // 归档里
            { n: "y.jpg", fid: 3, cid: 13, fc: 1, s: 1, sha: "ef" }, // 根外面（缓存旧了也还原不进来）
          ] as never,
          count: 4,
        };
      }
      return { data: [], count: 0 };
    },
    resolveDirPath: async (_acc, cid) => {
      resolved.push(cid);
      return dirs[cid] ?? null;
    },
  });
  const out = await provider.listMetaFiles("tv/Show", [".nfo", ".JPG", ".jpg"]);
  assert.deepEqual(
    calls.map((c) => `${c.suffix}@${c.offset}`),
    ["nfo@0", "nfo@1150", "jpg@0"],
    "扩展名去重、小写；第二页不满就停",
  );
  assert.ok(calls.every((c) => c.cid === "10"));
  assert.equal(out.length, 1152, "1151 个 nfo + poster.jpg；归档里的、根外面的、重复的都不回");
  const poster = out.find((e) => e.path === "poster.jpg");
  assert.deepEqual(poster, { path: "poster.jpg", id: "1", size: 3, hash: "CD", contentAt: 1700000001000 });
  const e5 = out.find((e) => e.path === "Season 1/e5.nfo");
  assert.deepEqual(e5, { path: "Season 1/e5.nfo", id: "1005", size: 7, hash: "AB", contentAt: 1700000000000 });
  // 同一个父目录只还原一次；根外面那个（13）对不上，再绕开缓存问一次
  assert.equal(resolved.filter((c) => c === "11").length, 1);
});

test("listMetaFiles：还原出来不在 knownPaths 里，这个父目录绕开缓存再还原一次，用新路径", async () => {
  const freshCalls: string[] = [];
  setCloud115ProviderDeps({
    fsDirGetId: async () => ({ id: 10 }),
    fsSearchFiles: async (_cid, suffix) =>
      suffix === "nfo"
        ? { data: [{ n: "a.nfo", fid: 5, cid: 20, fc: 1, s: 1, sha: "aa" }, { n: "b.nfo", fid: 6, cid: 20, fc: 1, s: 1, sha: "bb" }] as never, count: 2 }
        : { data: [], count: 0 },
    resolveDirPath: async (_acc, cid, opts) => {
      if (opts?.fresh) {
        freshCalls.push(cid);
        return "/tv/Show/New Name";
      }
      return "/tv/Show/Old Name";
    },
  });
  const known = new Set(["New Name/a.nfo", "New Name/b.nfo"]);
  const out = await provider.listMetaFiles("/tv/Show", [".nfo"], { knownPaths: known });
  assert.deepEqual(out.map((e) => e.path).sort(), ["New Name/a.nfo", "New Name/b.nfo"]);
  assert.deepEqual(freshCalls, ["20"], "同一个父目录只重查一次");
});

test("listMetaFiles：任务目录不存在 → RemoteDirNotFoundError", async () => {
  setCloud115ProviderDeps({ fsDirGetId: async () => ({ id: 0 }) });
  await assert.rejects(provider.listMetaFiles("tv/nope", [".nfo"]), RemoteDirNotFoundError);
});

test("listMetaFiles：任务目录就是网盘根目录（originPath 为空或 /）时相对路径去掉开头的 / 就是，不能一个都不回", async () => {
  const dirs: Record<string, string> = { "0": "/", "10": "/tv/Show" };
  setCloud115ProviderDeps({
    fsSearchFiles: async (cid, suffix) => {
      assert.equal(cid, "0", "从根目录搜");
      return suffix === "nfo"
        ? {
            data: [
              { n: "tvshow.nfo", fid: 1, cid: 10, fc: 1, s: 3, sha: "ab" },
              { n: "root.nfo", fid: 2, cid: 0, fc: 1, s: 1, sha: "cd" },
            ] as never,
            count: 2,
          }
        : { data: [], count: 0 };
    },
    resolveDirPath: async (_acc, cid) => dirs[cid] ?? null,
  });
  for (const origin of ["", "/"]) {
    const out = await provider.listMetaFiles(origin, [".nfo"]);
    assert.deepEqual(out.map((e) => e.path).sort(), ["root.nfo", "tv/Show/tvshow.nfo"], `originPath ${JSON.stringify(origin)}`);
  }
});

/* ---------------- 上传结果没拿到时列目录核对（元数据双向同步，2026-12-14 真机：回的不是 JSON，文件其实进了 115） ---------------- */

function tmpFile(name: string, content: string): { path: string; size: number } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p115-up-"));
  const p = path.join(dir, name);
  fs.writeFileSync(p, content);
  return { path: p, size: Buffer.byteLength(content) };
}
const sha1Of = (text: string) => createHash("sha1").update(text).digest("hex").toUpperCase();
const nowSec = () => Math.floor(Date.now() / 1000);
const landedUnknown = () => markLandedUnknown(new Upload115Error("上传到 115 之后回的不是 JSON：HTTP 203 CallbackFailed", 203));

test("上传结果没拿到：隔一会儿列目录看到同名、sha1 一样的新文件，按传上去算（名字是网盘上存下来的）", async () => {
  const src = tmpFile("Cover.JPG", "cover v1");
  let lists = 0;
  setCloud115ProviderDeps({
    uploadFile115: async () => {
      throw landedUnknown();
    },
    listDirEntries: async () => {
      lists++;
      // 第一次还没登记上；第二次在了，115 把扩展名改成了小写
      return lists < 2 ? [] : ([{ n: "Cover.jpg", fid: 9001, cid: 77, fc: 1, sha: sha1Of("cover v1"), s: 8, tp: nowSec() }] as never);
    },
    landedCheckDelaysMs: [0, 0, 0],
  });
  const e = await provider.write!.upload!({ id: "77", path: "/tv/Show" }, "Cover.JPG", src);
  assert.deepEqual([e.id, e.name, e.hash, e.size], ["9001", "Cover.jpg", sha1Of("cover v1"), 8]);
  assert.equal(lists, 2);
});

test("上传结果没拿到、列了三次都没有这一份（同名的内容不一样、或者是早就在的那份）：原样抛出", async () => {
  const src = tmpFile("tvshow.nfo", "nfo v2");
  const original = landedUnknown();
  let lists = 0;
  setCloud115ProviderDeps({
    uploadFile115: async () => {
      throw original;
    },
    listDirEntries: async () => {
      lists++;
      return [
        { n: "tvshow.nfo", fid: 1, cid: 77, fc: 1, sha: sha1Of("nfo v1"), s: 6, tp: nowSec() },
        { n: "tvshow.nfo", fid: 2, cid: 77, fc: 1, sha: sha1Of("nfo v2"), s: 6, tp: nowSec() - 3600 },
      ] as never;
    },
    landedCheckDelaysMs: [0, 0, 0],
  });
  await assert.rejects(provider.write!.upload!({ id: "77", path: "/tv/Show" }, "tvshow.nfo", src), (err: unknown) => err === original);
  assert.equal(lists, 3);
});

test("明确失败（115 说没成）：不列目录，直接抛", async () => {
  const src = tmpFile("a.nfo", "x");
  let lists = 0;
  setCloud115ProviderDeps({
    uploadFile115: async () => {
      throw new Cloud115ApiError("115：空间不足", 10009);
    },
    listDirEntries: async () => {
      lists++;
      return [];
    },
    landedCheckDelaysMs: [0, 0, 0],
  });
  await assert.rejects(provider.write!.upload!({ id: "77", path: "/tv/Show" }, "a.nfo", src), /空间不足/);
  assert.equal(lists, 0);
});
