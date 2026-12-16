/**
 * 115 的 files 接口问一个已经没有的目录：不报错，当成根目录来答——列出来的是根目录的内容，按后缀搜的是整个网盘，回的 cid 是数字 0
 * （2026-12-16 真机）。这里照真机的样子做一个只有几样东西的假 115，换在 axios 那一层，走真的 Provider。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/services/cloud-115/gone-dir.itest.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import axios, { type AxiosResponse } from "axios";
import type { AccountInfo, TaskDefinition } from "@openstrm/shared";
import { listAccounts, replaceAccounts } from "../../db/repositories/accounts.js";
import { listTasks, replaceTasks } from "../../db/repositories/tasks.js";
import { cleanArchive, listArchive } from "../copy/archive-clean.js";
import { providerForAccount } from "../drive/registry.js";
import { RemoteDirNotFoundError } from "../drive/types.js";
import { handleCreate, type LifeContext } from "../life/handlers.js";
import { fsSearchFiles, invalidate115Caches } from "./client.js";
import { resolveDirPath } from "./path-resolver.js";

interface Node {
  id: string;
  pid: string;
  name: string;
  isDir: boolean;
}
let nodes: Node[] = [];
/** 发出去的写请求删了哪些名字 */
let deleted: string[] = [];
let asked: string[] = [];

const account: AccountInfo = { accountType: "115", name: "gone-dir", cookie: "UID=1_D1_1; CID=x; SEID=y" };
const task: TaskDefinition = { id: "gone-t", account: account.name, accountType: "115", originPath: "tv", targetPath: "gone-dir-itest/tv", strmPrefix: "/mnt" };
const baseline = { accounts: listAccounts(), tasks: listTasks() };
const adapter = axios.defaults.adapter;

const children = (id: string) => nodes.filter((n) => n.pid === id);
const under = (id: string): Node[] => children(id).flatMap((n) => [n, ...(n.isDir ? under(n.id) : [])]);
const drop = (id: string) => {
  const gone = new Set([id, ...under(id).map((n) => n.id)]);
  nodes = nodes.filter((n) => !gone.has(n.id));
};
const entry = (n: Node) => (n.isDir ? { n: n.name, cid: n.id, pid: n.pid, fc: 0 } : { n: n.name, fid: n.id, cid: n.pid, fc: 1, sha: `sha${n.id}`, s: 1, pc: `pc${n.id}` });
const chain = (id: string): Node[] => {
  const n = nodes.find((x) => x.id === id);
  return n ? [...chain(n.pid), n] : [];
};

before(() => {
  replaceAccounts([account]);
  replaceTasks([task]);
  axios.defaults.adapter = async (config) => {
    const u = new URL(config.url!);
    const reply = (body: object) => ({ data: JSON.stringify({ state: true, errNo: 0, error: "", ...body }), status: 200, statusText: "OK", headers: {}, config }) as AxiosResponse;
    asked.push(`${u.pathname}${u.searchParams.get("cid") ? ` ${u.searchParams.get("cid")}` : ""}`);
    if (u.pathname === "/files/getid") {
      let id = "0";
      for (const seg of u.searchParams.get("path")!.split("/").filter(Boolean)) id = children(id).find((n) => n.isDir && n.name === seg)?.id ?? "none";
      return reply({ id: id === "none" ? 0 : id });
    }
    if (u.pathname === "/files") {
      const want = u.searchParams.get("cid")!;
      const there = want === "0" || nodes.some((n) => n.isDir && n.id === want);
      const id = there ? want : "0";
      const suffix = u.searchParams.get("suffix");
      const list = suffix ? under(id).filter((n) => !n.isDir && n.name.endsWith(`.${suffix}`)) : children(id);
      return reply({
        cid: id === "0" ? 0 : id,
        count: list.length,
        data: list.map(entry),
        path: [{ cid: "0", pid: "0", name: "根目录" }, ...chain(id).map((n) => ({ cid: n.id, pid: n.pid, name: n.name }))],
      });
    }
    if (u.pathname === "/rb/delete") {
      for (const [k, id] of new URLSearchParams(String(config.data))) {
        if (!k.startsWith("fid")) continue;
        deleted.push(nodes.find((n) => n.id === id)?.name ?? id);
        drop(id);
      }
      return reply({});
    }
    throw new Error(`没想到会请求 ${u.href}`);
  };
});

beforeEach(() => {
  invalidate115Caches();
  deleted = [];
  asked = [];
  nodes = [
    { id: "1", pid: "0", name: "tv", isDir: true },
    { id: "2", pid: "0", name: "movie", isDir: true },
    { id: "3", pid: "0", name: "家庭照片", isDir: true },
    { id: "4", pid: "3", name: "a.nfo", isDir: false },
    { id: "11", pid: "1", name: "归档", isDir: true },
    { id: "12", pid: "11", name: "旧剧", isDir: true },
    { id: "13", pid: "1", name: "Show", isDir: true },
    { id: "14", pid: "13", name: "E01.mkv", isDir: false },
  ];
});

after(() => {
  axios.defaults.adapter = adapter;
  replaceAccounts(baseline.accounts);
  replaceTasks(baseline.tasks);
});

test("看过归档以后，归档目录在 115 App 里被删了：再点「全部清理」不能去删根目录里的东西", async () => {
  assert.deepEqual((await listArchive(task)).items.map((i) => i.name), ["旧剧"]);
  drop("11");
  // 路径 → id 有 10 分钟缓存，这时还以为它在；拿那个 id 去列，115 回的是根目录
  assert.deepEqual(await listArchive(task), { archiveDir: "/tv/归档", exists: false, items: [] }, "不能把根目录里的当成归档里的列给人看");
  const r = await cleanArchive({ task, all: true });
  assert.deepEqual([r.done, r.items], [0, []]);
  assert.deepEqual(deleted, [], "一个都不能删");
});

test("缓存还没过期、直接就点「全部清理」的：同样一个都不删", async () => {
  await listArchive(task);
  drop("11");
  const r = await cleanArchive({ task, all: true });
  assert.deepEqual([r.done, deleted], [0, []]);
  assert.deepEqual(nodes.filter((n) => n.pid === "0").map((n) => n.name), ["tv", "movie", "家庭照片"]);
});

test("按名字清理：归档没了，根目录正好有个同名的——记成没有，不能删错", async () => {
  nodes.push({ id: "15", pid: "11", name: "movie", isDir: true });
  await listArchive(task);
  drop("11");
  const r = await cleanArchive({ task, paths: ["movie"] });
  assert.deepEqual([r.done, r.items.map((i) => [i.path, i.outcome]), deleted], [0, [["movie", "missing"]], []]);
});

test("列目录、按后缀搜、还原路径：目录没了就说没了，根目录和还在的照常；之后按路径找会重新问", async () => {
  const provider = providerForAccount(account.name);
  assert.deepEqual((await provider.listDir("0", undefined, { fresh: true })).map((e) => e.name), ["tv", "movie", "家庭照片"]);
  assert.deepEqual((await provider.listDir("13", undefined, { fresh: true })).map((e) => e.name), ["E01.mkv"]);
  assert.equal((await provider.resolvePath("tv/Show"))?.id, "13");
  assert.equal(await resolveDirPath(account as never, "13", { fresh: true }), "/tv/Show");
  assert.equal((await fsSearchFiles("3", "nfo", { accountInfo: account as never })).count, 1);

  drop("13");
  await assert.rejects(provider.listDir("13", undefined, { fresh: true }), RemoteDirNotFoundError);
  await assert.rejects(fsSearchFiles("13", "nfo", { accountInfo: account as never }), RemoteDirNotFoundError, "不然搜的是整个网盘");
  assert.equal(await resolveDirPath(account as never, "13", { fresh: true }), null, "不能还原成根目录");
  assert.equal(await provider.resolvePath("tv/Show"), null, "旧的 id 不再用");
  assert.equal(await provider.write!.rmdirIfEmpty({ id: "13", path: "/tv/Show", isDir: true }), false, "没了的目录不用删，也不算出错");
});

test("监控：存进来一个文件夹、轮到处理时它已经被删了——不把整个网盘当成它的子目录展开", async () => {
  const local = path.join(process.env.DATA_DIR!, task.targetPath);
  const ctx: LifeContext = {
    provider: providerForAccount(account.name),
    tasks: [task],
    settings: { strmExtensions: [".mkv"], downloadExtensions: [".nfo"] },
    eventModes: new Set(["create", "move", "rename", "remove"]),
    log: () => {},
  };
  const r = await handleCreate(ctx, { id: "e1", kind: "create", path: "/tv/New", oldPath: null, isDir: true, nodeId: "99", at: 1 });
  assert.equal(r.changed, false, r.detail);
  assert.ok(!fs.existsSync(path.join(local, "New")), "本地不能冒出 New/tv/Show/E01.strm 这样的东西");
  assert.deepEqual(asked, ["/files 99"], "问一次就停，不往下走");
});
