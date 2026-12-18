/**
 * 首次使用引导和播放体检的接口：建任务并排队同步、换拿片子的办法、连 Emby、核对目录、建媒体库、等第一次播放。
 * 网盘是 FakeDrive，Emby 是 test/fake-emby.ts，播放代理用真的、在同一个进程里起。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/routes/setup/setup.itest.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import Fastify, { type FastifyInstance } from "fastify";
import type { AccountInfo, SetupEmby, SetupOverview, SetupPlayState } from "@openstrm/shared";
import { replaceAccounts } from "../../db/repositories/accounts.js";
import { writeAuthPassword } from "../../db/repositories/auth.js";
import { writeKv } from "../../db/repositories/life.js";
import { deleteRun, insertRun, updateRun } from "../../db/repositories/organize.js";
import { patchAppSettings, readAppSettings } from "../../db/repositories/settings.js";
import { getTask, listTasks, replaceTasks, updateTask } from "../../db/repositories/tasks.js";
import { INTERNAL_HEADER, internalToken } from "../../lib/internal-token.js";
import { DATA_DIR } from "../../paths.js";
import { authPlugin } from "../../plugins/auth.js";
import { registerErrorHandling } from "../../plugins/error-handler.js";
import { setDriveProviderFactory } from "../../services/drive/registry.js";
import { ACTIVITY_PATH, resetProxyActivity } from "../../services/emby/proxy-activity.js";
import { resetSettingsMemo } from "../../services/settings-safe.js";
import { patchSetupState, readSetupState } from "../../services/setup/state.js";
import { resumeRewrites } from "../../services/setup/sync-queue.js";
import { rewrite, setStrmManageDeps, STRM_LIMITS } from "../../services/strm/manage.js";
import { isTaskRunning } from "../../services/task/registry.js";
import { deleteAllHistory } from "../../services/task-history.js";
import { FakeDrive } from "../../test/fake-drive.js";
import { NFC, NFD } from "../../test/spelling.js";
import { FakeEmby } from "../../test/fake-emby.js";
import proxyPlugin from "../proxy/index.js";
import { clearLinkCache, setLinkResolver, setPathWarmer } from "../proxy/redirect.js";
import setupRoute from "./index.js";

const ACCOUNTS: AccountInfo[] = [
  { accountType: "115", name: "主号", cookie: "x" },
  { accountType: "quark", name: "夸克", cookie: "x" },
];

let app: FastifyInstance;
let proxy: FastifyInstance;
let proxyBase = "";
let token = "";
let emby: FakeEmby;
let drives: Map<string, FakeDrive>;

before(async () => {
  await writeAuthPassword("setup-itest-pw");
  app = Fastify();
  registerErrorHandling(app);
  await app.register(authPlugin);
  await app.register(setupRoute);
  await app.ready();
  token = await app.signJwt({ username: "admin" });

  setPathWarmer(async () => {});
  setLinkResolver(async (p) => (p.startsWith("/115/") ? { ok: true, url: "https://cdn.example/a.mkv", accountName: "主号", panPath: p, timings: { pathMs: 0, linkMs: 0, pathVia: "memo" } } : { ok: false, reason: "not-mounted" }));
  proxy = Fastify();
  await proxy.register(proxyPlugin);
  await proxy.listen({ port: 0, host: "127.0.0.1" });
  proxyBase = `http://127.0.0.1:${(proxy.server.address() as AddressInfo).port}`;
  process.env.PROXY_PORT = String((proxy.server.address() as AddressInfo).port);
});

after(async () => {
  setDriveProviderFactory(null);
  await app?.close();
  await proxy?.close();
  await emby?.stop();
});

beforeEach(async () => {
  await emby?.stop();
  emby = await new FakeEmby().start();
  replaceAccounts(ACCOUNTS);
  replaceTasks([]);
  deleteAllHistory();
  writeKv("setup.state", { guide: "open" });
  patchAppSettings({ emby: { url: "", apiKey: "" } });
  resetSettingsMemo();
  resetProxyActivity();
  setStrmManageDeps(null);
  clearLinkCache();
  for (const f of fs.readdirSync(DATA_DIR)) fs.rmSync(path.join(DATA_DIR, f), { recursive: true });
  drives = new Map(
    ACCOUNTS.map((a) => {
      const d = new FakeDrive(a.accountType, a);
      for (const f of ["电影/沙丘 (2021)/沙丘.mkv", "电影/降临 (2016)/降临.mkv", "剧集/繁花/S01E01.mkv"]) d.tree.addFile(f);
      return [a.name, d];
    }),
  );
  setDriveProviderFactory((a) => drives.get(a.name) ?? null);
});

async function call<T>(method: "GET" | "POST", url: string, payload?: unknown): Promise<{ status: number; body: T & { message?: string } }> {
  const res = await app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(payload === undefined ? {} : { payload: payload as object }) });
  return { status: res.statusCode, body: res.json() };
}
const overview = async (): Promise<SetupOverview> => (await call<SetupOverview>("GET", "/api/setup")).body;
const addLibrary = (account: string, dirs: string[], source: object) =>
  call<SetupOverview>("POST", "/api/setup/library", { account, dirs: dirs.map((p) => ({ path: p, libraryType: p.startsWith("剧集") ? "tv" : "movie" })), source });

async function until(what: string, ready: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await ready()) return;
    await sleep(20);
  }
  assert.fail(`等不到：${what}`);
}
const settled = () => until("同步跑完", async () => (await overview()).tasks.every((t) => !["queued", "running"].includes(t.state)));
const strm = (rel: string): string => fs.readFileSync(path.join(DATA_DIR, rel), "utf8");

/** 连好 Emby、strm 目录也挂上了 */
async function connected(): Promise<void> {
  emby.mounts.set("/strm", path.resolve(DATA_DIR));
  patchAppSettings({ emby: { url: emby.base, apiKey: emby.addKey() } });
  resetSettingsMemo();
}

test("都要登录", async () => {
  for (const [method, url] of [["GET", "/api/setup"], ["POST", "/api/setup/library"], ["GET", "/api/setup/emby"], ["POST", "/api/setup/emby"], ["GET", "/api/setup/play"]] as const) {
    assert.equal((await app.inject({ method, url })).statusCode, 401, url);
  }
});

/* ------------------------------- 片库目录 ------------------------------- */

test("115 直接从网盘播：前缀自动生成、302 开着；同一个账号的任务一个一个跑，strm 写对", async () => {
  let running = 0;
  let most = 0;
  const drive = drives.get("主号")!;
  const list = drive.listSubtree.bind(drive);
  drive.listSubtree = async (...args: Parameters<typeof list>) => {
    most = Math.max(most, ++running);
    await sleep(60);
    running--;
    return list(...args);
  };
  const res = await addLibrary("主号", ["电影", "剧集"], { mode: "direct" });
  assert.equal(res.status, 201);
  assert.deepEqual(res.body.tasks.map((t) => [t.originPath, t.targetPath, t.strmPrefix, t.enable302, t.libraryType, t.state]), [
    ["电影", "主号/电影", "/115/主号", true, "movie", "running"],
    ["剧集", "主号/剧集", "/115/主号", true, "tv", "queued"],
  ]);
  await settled();
  assert.equal(most, 1, "两个任务不能同时去拉同一个网盘的目录树");
  assert.deepEqual((await overview()).tasks.map((t) => [t.state, t.done, t.total]), [["ok", 2, 2], ["ok", 1, 1]]);
  assert.equal(strm("主号/电影/沙丘 (2021)/沙丘.strm"), "/115/主号/电影/沙丘 (2021)/沙丘.mkv");
});

test("不同账号的任务不用互相等", async () => {
  for (const d of drives.values()) d.beforeCall = () => sleep(80);
  await addLibrary("主号", ["电影"], { mode: "direct" });
  const { body } = await addLibrary("夸克", ["电影"], { mode: "path", prefix: "/mnt/quark", enable302: false });
  assert.deepEqual(body.tasks.map((t) => t.state), ["running", "running"]);
  await settled();
});

test("同一个目录再勾一次不重复建，接着同步它", async () => {
  await addLibrary("主号", ["电影"], { mode: "direct" });
  await settled();
  const again = await addLibrary("主号", ["/电影/"], { mode: "direct" });
  assert.equal(again.body.tasks.length, 1);
  await settled();
  assert.equal((await overview()).tasks[0]!.state, "idle", "第二遍没有要处理的");
});

test("一个起不来不挡着后面的；原因写在那一个上，修好再同步一次就行", async () => {
  await addLibrary("主号", ["没有这个目录", "剧集"], { mode: "direct" });
  await settled();
  const [bad, good] = (await overview()).tasks;
  assert.equal(bad!.state, "failed");
  assert.ok(bad!.message, "要说得出原因");
  assert.equal(good!.state, "ok");
  drives.get("主号")!.tree.addFile("没有这个目录/a.mkv");
  await call("POST", "/api/setup/sync", { taskIds: [bad!.id] });
  await settled();
  assert.equal((await overview()).tasks[0]!.state, "ok");
});

test("任务上有整理在跑，同步起不来：说清为什么，不能点了像没点；整理完再点就行", async (t) => {
  await addLibrary("主号", ["电影"], { mode: "direct" });
  await settled();
  const id = listTasks()[0]!.id;
  insertRun({ id: "setup-run", taskId: id, accountName: "主号", scopePath: "", scopePaths: [], mode: "manual", trigger: "manual" });
  t.after(() => deleteRun("setup-run"));
  updateRun("setup-run", { status: "applying" });
  await call("POST", "/api/setup/sync", { taskIds: [id] });
  await until("说出原因", async () => (await overview()).tasks[0]!.state === "failed");
  assert.match((await overview()).tasks[0]!.message, /整理/);
  deleteRun("setup-run");
  await call("POST", "/api/setup/sync", { taskIds: [id] });
  await settled();
  assert.equal((await overview()).tasks[0]!.state, "idle");
});

test("已经挂载的：前缀按填的写、不拼账号名，302 可开可关；夸克没有 302；不知道挂在哪可以先空着", async () => {
  await addLibrary("主号", ["电影"], { mode: "path", prefix: "/mnt/115/", enable302: true });
  await addLibrary("夸克", ["电影"], { mode: "path", prefix: "", enable302: true });
  await settled();
  assert.deepEqual(listTasks().map((t) => [t.account, t.strmPrefix, t.enable302, t.enablePathEncoding]), [["主号", "/mnt/115", true, false], ["夸克", "", false, false]]);
  assert.equal(strm("主号/电影/沙丘 (2021)/沙丘.strm"), "/mnt/115/电影/沙丘 (2021)/沙丘.mkv");
});

test("填的是 OpenList 的下载地址：路径按网址编码", async () => {
  await addLibrary("主号", ["电影"], { mode: "path", prefix: "http://192.168.1.10:5244/d/115", enable302: false });
  await settled();
  assert.equal(strm("主号/电影/沙丘 (2021)/沙丘.strm"), `http://192.168.1.10:5244/d/115/${["电影", "沙丘 (2021)", "沙丘.mkv"].map(encodeURIComponent).join("/")}`);
});

test("不行的当场说，一个任务都不建", async () => {
  const cases: Array<[string, string[], object, RegExp]> = [
    ["夸克", ["电影"], { mode: "direct" }, /只有 115 能直接从网盘播/],
    ["主号", ["电影"], { mode: "path", prefix: "mnt/115", enable302: true }, /从 \/ 开始/],
    ["主号", ["电影", "/"], { mode: "direct" }, /不能是整个网盘/],
    ["主号", ["电影", "../../config"], { mode: "direct" }, /没法放到本地/],
    ["没这个号", ["电影"], { mode: "direct" }, /账号不存在/],
  ];
  for (const [account, dirs, source, why] of cases) {
    const res = await addLibrary(account, dirs, source);
    assert.ok(res.status >= 400 && res.status < 500, String(res.status));
    assert.match(res.body.message ?? "", why);
  }
  assert.equal(listTasks().length, 0);
});

test("换拿片子的办法：任务改了，已经生成的 strm 跟着改；同步跑到一半换的，跑完再改", async () => {
  await addLibrary("主号", ["电影"], { mode: "path", prefix: "/volume1/115", enable302: true });
  await settled();
  const id = listTasks()[0]!.id;
  const file = "主号/电影/沙丘 (2021)/沙丘.strm";
  await call("POST", "/api/setup/source", { taskIds: [id], source: { mode: "path", prefix: "/mnt/115", enable302: false } });
  assert.equal(strm(file), "/mnt/115/电影/沙丘 (2021)/沙丘.mkv");
  assert.equal(getTask(id)?.enable302, false);

  // 再来一遍：这次在同步中途换
  fs.rmSync(path.join(DATA_DIR, "主号"), { recursive: true });
  drives.get("主号")!.beforeCall = () => sleep(80);
  await call("POST", "/api/setup/sync", { taskIds: [id] });
  assert.ok(isTaskRunning(id));
  await call("POST", "/api/setup/source", { taskIds: [id], source: { mode: "direct" } });
  await settled();
  await until("跑完之后改成新前缀", () => strm(file) === "/115/主号/电影/沙丘 (2021)/沙丘.mkv");
});

test("换了挂载目录，strm 没改成：当场说，任务上也看得见；再来一次就改好", async () => {
  await addLibrary("主号", ["电影"], { mode: "path", prefix: "/volume1/115", enable302: true });
  await settled();
  const id = listTasks()[0]!.id;
  const file = "主号/电影/沙丘 (2021)/沙丘.strm";
  const source = { mode: "path", prefix: "/mnt/115", enable302: true };
  setStrmManageDeps({ isTaskRunning: () => true });
  const failed = await call("POST", "/api/setup/source", { taskIds: [id], source });
  assert.equal(failed.status, 409);
  assert.match(failed.body.message ?? "", /strm.*没.*改.*任务正在运行/);
  assert.equal(strm(file), "/volume1/115/电影/沙丘 (2021)/沙丘.mkv");
  const shown = (await overview()).tasks[0]!;
  assert.equal(shown.state, "failed");
  assert.match(shown.message, /strm.*任务正在运行/);

  setStrmManageDeps(null);
  await call("POST", "/api/setup/source", { taskIds: [id], source });
  assert.equal(strm(file), "/mnt/115/电影/沙丘 (2021)/沙丘.mkv");
  assert.equal((await overview()).tasks[0]!.state, "ok");
});

test("strm 没改成的：点「再试一次」、进程重启，都会接着改", async () => {
  await addLibrary("主号", ["电影"], { mode: "path", prefix: "/volume1/115", enable302: true });
  await settled();
  const id = listTasks()[0]!.id;
  const file = "主号/电影/沙丘 (2021)/沙丘.strm";
  setStrmManageDeps({ isTaskRunning: () => true });
  await call("POST", "/api/setup/source", { taskIds: [id], source: { mode: "path", prefix: "/mnt/a", enable302: true } });
  setStrmManageDeps(null);
  await call("POST", "/api/setup/sync", { taskIds: [id] });
  await until("再试一次之后改好", () => strm(file).startsWith("/mnt/a/"));
  await settled();
  assert.notEqual((await overview()).tasks[0]!.state, "failed");

  // 几处同时来叫的，只改一遍，后来的等前一遍，不会报「有管理操作正在进行」
  const at = (prefix: string) => call("POST", "/api/setup/source", { taskIds: [id], source: { mode: "path", prefix, enable302: true } });
  assert.deepEqual((await Promise.all([at("/mnt/x"), at("/mnt/y"), at("/mnt/z")])).map((r) => r.status), [200, 200, 200]);
  assert.equal(strm(file), `${getTask(id)!.strmPrefix}/电影/沙丘 (2021)/沙丘.mkv`);
  assert.deepEqual(readSetupState().rewrites, {});

  // 同步跑到一半换的，还没轮到改进程就没了
  updateTask(id, { strmPrefix: "/mnt/b" });
  patchSetupState({ rewrites: { [id]: "" } });
  resumeRewrites();
  await until("重启之后改好", () => strm(file).startsWith("/mnt/b/"));
  await until("不再记着", () => Object.keys(readSetupState().rewrites ?? {}).length === 0);
});

test("任务大到超过 strm 管理一次看的上限：换前缀照样全改过来，不会一直停在「没同步成」", async (t) => {
  await addLibrary("主号", ["电影"], { mode: "path", prefix: "/volume1/115", enable302: true });
  await settled();
  const id = listTasks()[0]!.id;
  const limits = STRM_LIMITS as { WALK_ENTRIES: number };
  const usual = limits.WALK_ENTRIES;
  t.after(() => {
    limits.WALK_ENTRIES = usual;
  });
  limits.WALK_ENTRIES = 1;
  const changed = await call("POST", "/api/setup/source", { taskIds: [id], source: { mode: "path", prefix: "/mnt/115", enable302: true } });
  assert.equal(changed.status, 200, changed.body.message);
  assert.equal(strm("主号/电影/沙丘 (2021)/沙丘.strm"), "/mnt/115/电影/沙丘 (2021)/沙丘.mkv");
  assert.deepEqual(readSetupState().rewrites, {});
  assert.equal((await overview()).tasks[0]!.state, "ok");
  // 人在 strm 管理里点的照旧有上限
  await assert.rejects(rewrite(getTask(id)!, "", { dryRun: true }), /范围太大/);
});

test("本地目录被别的任务占着：换一个，不会互相把对方的 strm 当多余的删掉", async () => {
  const tree = drives.get("主号")!.tree;
  tree.addFile("影视/电影/老片.mkv");
  tree.addFile("动漫/a.mkv");
  replaceTasks([{ id: "old", account: "主号", accountType: "115", originPath: "影视/电影", targetPath: "主号/电影", strmPrefix: "/115/主号", enable302: true, extraFilesMode: "delete" }]);
  await call("POST", "/api/setup/sync", { taskIds: ["old"] });
  await settled();
  await addLibrary("主号", ["电影", "动漫"], { mode: "direct" });
  await settled();
  assert.ok(strm("主号/电影/老片.strm"), "新建的任务头一次同步，不能把老任务的清掉");
  assert.deepEqual(listTasks().map((t) => t.targetPath), ["主号/电影", "主号-2/电影", "主号/动漫"]);
  await call("POST", "/api/setup/sync", { taskIds: ["old"] });
  await settled();
  for (const f of ["主号/电影/老片.strm", "主号-2/电影/沙丘 (2021)/沙丘.strm", "主号/动漫/a.strm"]) assert.ok(strm(f), f);
});

test("勾了两个只差大小写或 Unicode 写法的目录：macOS 上它们是同一个，本地要分开放，不然互相把对方的删掉（评审）", async () => {
  const tree = drives.get("主号")!.tree;
  for (const dir of [NFC, NFD, "Movies", "movies"]) tree.addFile(`${dir}/a.mkv`);
  await addLibrary("主号", [NFC, NFD, "Movies", "movies"], { mode: "direct" });
  await settled();
  assert.deepEqual(listTasks().map((t) => t.targetPath), [`主号/${NFC}`, `主号-2/${NFD}`, "主号/Movies", "主号-2/movies"]);
});

test("有任务把上级目录、甚至整个数据目录当成自己的：避得开就避开，避不开的说清楚", async () => {
  const other = { account: "夸克", accountType: "quark" as const, originPath: "片库", strmPrefix: "/mnt", extraFilesMode: "delete" as const };
  replaceTasks([{ ...other, id: "up", targetPath: "主号" }]);
  await addLibrary("主号", ["电影"], { mode: "direct" });
  assert.equal(listTasks()[1]!.targetPath, "主号-2/电影");
  await settled();

  replaceTasks([{ ...other, id: "all", targetPath: "." }]);
  const res = await addLibrary("主号", ["电影"], { mode: "direct" });
  assert.equal(res.status, 400);
  assert.match(res.body.message ?? "", /片库.*整个数据目录/);
  assert.equal(listTasks().length, 1);
});

test("先勾了里面的一层、再勾上级：本地一个套一个，写的是同一份；反过来的已经包含在里面，不重复建", async () => {
  await addLibrary("主号", ["电影/沙丘 (2021)"], { mode: "direct" });
  await settled();
  await addLibrary("主号", ["电影"], { mode: "direct" });
  await settled();
  assert.deepEqual(listTasks().map((t) => t.targetPath), ["主号/电影/沙丘 (2021)", "主号/电影"]);
  assert.ok(strm("主号/电影/沙丘 (2021)/沙丘.strm") && strm("主号/电影/降临 (2016)/降临.strm"));
  await addLibrary("主号", ["电影/降临 (2016)"], { mode: "direct" });
  assert.equal(listTasks().length, 2);
  await settled();
});

/* ------------------------------- Emby ------------------------------- */

test("拿管理员账号登录一次换密钥：密钥叫 OpenStrm、登录退掉了、账号密码不落库；再连一次不多建", async () => {
  emby.mounts.set("/strm", path.resolve(DATA_DIR));
  const login = { url: `${emby.base}/`, username: "admin", password: "admin-pass" };
  assert.deepEqual((await call<SetupOverview>("POST", "/api/setup/emby", login)).body.emby, { url: emby.base, hasKey: true });
  assert.deepEqual([...emby.keys.values()], ["OpenStrm"]);
  assert.equal(emby.logins.size, 0, "登录会话要退掉");
  const saved = readAppSettings().emby;
  assert.deepEqual([saved?.url, saved?.apiKey], [emby.base, [...emby.keys.keys()][0]]);
  assert.ok(!JSON.stringify(readAppSettings()).includes("admin-pass"));
  await call("POST", "/api/setup/emby", login);
  assert.equal(emby.keys.size, 1);
});

test("全新的 Emby：照填的用户名密码替人走完它的向导，接上；起个名字，不开自动端口映射", async () => {
  emby.state = "fresh";
  emby.config.ServerName = undefined;
  const input = { url: emby.base, username: "家里", password: "一个密码" };
  // 页面还不知道它是全新的：说清楚，不拿填的账号悄悄建一个
  const told = await call<{ code?: string }>("POST", "/api/setup/emby", input);
  assert.deepEqual([told.status, told.body.code, emby.state], [409, "EMBY_FRESH", "fresh"]);
  assert.equal((await call("POST", "/api/setup/emby", { ...input, password: "", fresh: true })).status, 400, "8096 谁都打得开，密码不能空");
  assert.equal(emby.state, "fresh");

  const res = await call<SetupOverview>("POST", "/api/setup/emby", { ...input, fresh: true });
  assert.deepEqual([res.status, res.body.emby], [200, { url: emby.base, hasKey: true }]);
  assert.equal(emby.state, "ready");
  assert.deepEqual([...emby.users], [["家里", { password: "一个密码", admin: true }]]);
  assert.deepEqual([emby.config.ServerName, emby.config.UICulture, emby.config.EnableUPnP], ["Emby", "zh-CN", false]);
  assert.equal(emby.logins.size, 0);
  assert.ok(!JSON.stringify(readAppSettings()).includes("一个密码"));
});

test("全新的 Emby 没设成：说清楚，没设完的下次接着设；中途被别人设完了的，说用那个账号登录", async () => {
  emby.state = "fresh";
  emby.broken.add("POST /Startup/RemoteAccess");
  const input = { url: emby.base, username: "admin2", password: "p", fresh: true };
  const failed = await call("POST", "/api/setup/emby", input);
  assert.equal(failed.status, 400);
  assert.match(failed.body.message ?? "", /Emby 没设成/);
  assert.equal(emby.state, "fresh", "自动端口映射没关成就不算设完，别把 Emby 悄悄放到公网上");
  emby.broken.clear();
  assert.equal((await call("POST", "/api/setup/emby", input)).status, 200);

  // 页面以为还是全新的：账号对得上就直接接上（上一次其实设成了、只是没等到回话），对不上的说已经有人设过
  assert.equal((await call("POST", "/api/setup/emby", input)).status, 200);
  const taken = await call<{ code?: string }>("POST", "/api/setup/emby", { ...input, username: "别人" });
  assert.deepEqual([taken.status, taken.body.code], [409, "EMBY_SET_UP"]);
});

test("全新的 Emby 这会儿没答上来：说等一会儿再试，不说成「已经有人设过管理员」", async () => {
  emby.state = "fresh";
  emby.broken.add("GET /Startup/Configuration");
  const input = { url: emby.base, username: "admin2", password: "p", fresh: true };
  const busy = await call<{ code?: string }>("POST", "/api/setup/emby", input);
  assert.deepEqual([busy.status, busy.body.code, emby.state], [400, undefined, "fresh"]);
  assert.match(busy.body.message ?? "", /没答上来/);
  emby.broken.clear();
  assert.equal((await call("POST", "/api/setup/emby", input)).status, 200);
});

test("端口在宿主机上映射成了几号：compose 说了就按它；没说、写错了的，播放器的按代理自己听的，Emby 的不知道", async (t) => {
  const listening = process.env.PROXY_PORT;
  t.after(() => {
    delete process.env.PLAYER_PORT;
    delete process.env.EMBY_PORT;
    process.env.PROXY_PORT = listening;
  });
  // 代理在这个测试文件里听的是随机端口
  delete process.env.PROXY_PORT;
  const ports = async () => {
    const { playerPort, embyPort } = await overview();
    return [playerPort, embyPort];
  };
  assert.deepEqual(await ports(), [8091, null]);
  process.env.PLAYER_PORT = "18091";
  process.env.EMBY_PORT = "18096";
  assert.deepEqual(await ports(), [18091, 18096]);
  // compose 的端口映射前面可以带地址，只绑那一个
  process.env.PLAYER_PORT = "192.168.1.10:18091";
  process.env.EMBY_PORT = "127.0.0.1:18096";
  assert.deepEqual(await ports(), [18091, 18096]);
  for (const bad of ["", "abc", "0", "70000", "127.0.0.1", "127.0.0.1:"]) {
    process.env.PLAYER_PORT = process.env.EMBY_PORT = bad;
    assert.deepEqual(await ports(), [8091, null], bad);
  }
  process.env.PROXY_PORT = "8092";
  assert.deepEqual(await ports(), [8092, null], "没走 compose 的映射，改的是代理自己听的端口");
});

test("说了自己建媒体库的那几个不再问，后来加的照样问；换一台 Emby 全都重新问", async (t) => {
  await connected();
  await addLibrary("主号", ["电影", "剧集"], { mode: "direct" });
  await settled();
  const [movie, tv] = listTasks().map((x) => x.id) as [string, string];
  const own = async () => (await overview()).tasks.map((x) => x.ownLibrary);
  await call("POST", "/api/setup/guide", { ownLibraries: [movie] });
  assert.deepEqual(await own(), [true, false]);
  await call("POST", "/api/setup/guide", { ownLibraries: [tv] });
  drives.get("主号")!.tree.addFile("动漫/a.mkv");
  await addLibrary("主号", ["动漫"], { mode: "direct" });
  await settled();
  assert.deepEqual(await own(), [true, true, false], "只记说过的那几个，不是从此都不问");
  await call("POST", "/api/setup/emby", { url: emby.base, username: "admin", password: "admin-pass" });
  assert.deepEqual(await own(), [true, true, false], "还是那一台");
  const another = await new FakeEmby().start();
  t.after(() => another.stop());
  await call("POST", "/api/setup/emby", { url: another.base, username: "admin", password: "admin-pass" });
  assert.deepEqual(await own(), [false, false, false]);
});

test("刚看过旧的那台就换一台：目录、媒体库问的是新的，不是旧的", async (t) => {
  await connected();
  await addLibrary("主号", ["电影"], { mode: "direct" });
  await settled();
  assert.equal((await call<SetupEmby>("GET", "/api/setup/emby")).body.dir, "/strm");
  const another = await new FakeEmby().start();
  t.after(() => another.stop());
  another.mounts.set("/media/openstrm", path.resolve(DATA_DIR));
  await call("POST", "/api/setup/emby", { url: another.base, username: "admin", password: "admin-pass" });
  assert.equal((await call<SetupEmby>("GET", "/api/setup/emby")).body.dir, "/media/openstrm");
});

test("连上了、接着核对时 Emby 出错：连上的照样算数，不用再输一遍管理员密码", async () => {
  emby.broken.add("GET /Library/VirtualFolders");
  const res = await call<SetupOverview>("POST", "/api/setup/emby", { url: emby.base, username: "admin", password: "admin-pass" });
  assert.deepEqual([res.status, res.body.emby.hasKey], [200, true]);
  assert.match((await call("GET", "/api/setup/emby")).body.message ?? "", /读不到 Emby 的媒体库/);
});

test("在设置页换的 Emby 也一样：旧的那台上说过的「自己建」、找到的目录不带过去", async (t) => {
  await connected();
  await addLibrary("主号", ["电影"], { mode: "direct" });
  await settled();
  await call("GET", "/api/setup/emby");
  await call("POST", "/api/setup/guide", { ownLibraries: [listTasks()[0]!.id] });
  assert.equal((await overview()).tasks[0]!.ownLibrary, true);
  const another = await new FakeEmby().start();
  t.after(() => another.stop());
  patchAppSettings({ emby: { url: another.base, apiKey: another.addKey() } });
  assert.equal((await overview()).tasks[0]!.ownLibrary, false);
  assert.equal((await play()).items, 0);
  assert.ok(!another.calls.includes("GET /Items"), "旧的目录在新的这台上没有核对过，不能拿来找媒体库");
});

test("连不上的各说各的，不改已经存着的", async () => {
  await connected();
  const before = readAppSettings().emby;
  const gone = await new FakeEmby().start();
  await gone.stop();
  const cases: Array<[object, RegExp]> = [
    [{ url: emby.base, username: "admin", password: "错的" }, /不认这个用户名或密码/],
    [{ url: emby.base, username: "kid", password: "kid-pass" }, /不是 Emby 的管理员/],
    [{ url: emby.base, apiKey: "wrong" }, /API Key 不对/],
    [{ url: gone.base, username: "admin", password: "admin-pass" }, /没有程序在听/],
    [{ url: proxyBase, username: "admin", password: "admin-pass" }, /播放代理/],
  ];
  for (const [input, why] of cases) {
    const res = await call("POST", "/api/setup/emby", input);
    assert.equal(res.status, 400);
    assert.match(res.body.message ?? "", why);
  }
  assert.equal(emby.logins.size, 0, "普通用户那次登录也要退掉");
  assert.deepEqual(readAppSettings().emby, before);
});

test("strm 目录没挂给 Emby：说看不到；挂上以后认得出在哪，标记文件不留下", async () => {
  await connected();
  emby.mounts.delete("/strm");
  await addLibrary("主号", ["电影"], { mode: "direct" });
  await settled();
  const blind = (await call<SetupEmby>("GET", "/api/setup/emby")).body;
  assert.equal(blind.check.key.ok, true);
  assert.deepEqual([blind.dir, blind.tasks[0]!.dir, blind.tasks[0]!.mount], ["", "", "direct"]);
  assert.ok((await overview()).hostDir.endsWith(path.basename(DATA_DIR)), "给得出宿主机上的目录");

  emby.mounts.set("/media/openstrm", path.resolve(DATA_DIR));
  const seen = (await call<SetupEmby>("GET", "/api/setup/emby")).body;
  assert.deepEqual([seen.dir, seen.tasks[0]!.dir], ["/media/openstrm", "/media/openstrm/主号/电影"]);
  assert.deepEqual(fs.readdirSync(DATA_DIR).filter((f) => f.startsWith("openstrm-check")), []);
});

test("OpenStrm 自己写不进 strm 目录（盘满了、只读）：说的是这个，不能怪 Emby 没挂上", async (t) => {
  if (process.getuid?.() === 0) return t.skip("root 写得进只读目录");
  await connected();
  await addLibrary("主号", ["电影"], { mode: "direct" });
  await settled();
  fs.chmodSync(DATA_DIR, 0o555);
  t.after(() => fs.chmodSync(DATA_DIR, 0o755));
  const res = await call("GET", "/api/setup/emby");
  assert.equal(res.status, 500);
  assert.match(res.body.message ?? "", /写不进.*strm 目录.*EACCES/);
});

test("挂的是上一级目录、或者只挂了一个任务的目录，也找得到", async () => {
  await connected();
  emby.mounts.clear();
  await addLibrary("主号", ["电影"], { mode: "direct" });
  await settled();
  emby.mounts.set("/host", path.dirname(path.resolve(DATA_DIR)));
  assert.equal((await call<SetupEmby>("GET", "/api/setup/emby")).body.dir, `/host/${path.basename(DATA_DIR)}`);

  emby.mounts.clear();
  emby.mounts.set("/movies", path.join(path.resolve(DATA_DIR), "主号/电影"));
  const only = (await call<SetupEmby>("GET", "/api/setup/emby")).body;
  assert.deepEqual([only.dir, only.tasks[0]!.dir], ["/movies", "/movies"]);

  // 手填的本地目录写成 ./ 开头的，拼出来要和媒体库里的路径对得上
  emby.mounts.set("/strm", path.resolve(DATA_DIR));
  updateTask(listTasks()[0]!.id, { targetPath: "./主号//电影/" });
  assert.equal((await call<SetupEmby>("GET", "/api/setup/emby")).body.tasks[0]!.dir, "/strm/主号/电影");
});

test("只挂了其中一个任务的目录：另一个说得出看不到", async () => {
  await connected();
  emby.mounts.clear();
  await addLibrary("主号", ["电影", "剧集"], { mode: "direct" });
  await settled();
  emby.mounts.set("/movies", path.join(path.resolve(DATA_DIR), "主号/电影"));
  assert.deepEqual((await call<SetupEmby>("GET", "/api/setup/emby")).body.tasks.map((t) => t.dir), ["/movies", ""]);
});

test("找 strm 目录时不往网盘挂载里面翻：只列挂载点这一层", async () => {
  await connected();
  emby.mounts.clear();
  emby.mounts.set("/mnt/cloud", { 电影: { "沙丘 (2021)": {} }, 剧集: {} });
  await addLibrary("主号", ["电影"], { mode: "direct" });
  await settled();
  const listed: string[] = [];
  const list = emby.list.bind(emby);
  emby.list = (dir) => {
    listed.push(dir);
    return list(dir);
  };
  await call("GET", "/api/setup/emby");
  assert.ok(listed.includes("/mnt/cloud"));
  assert.ok(!listed.some((d) => d.startsWith("/mnt/cloud/电影") || d.startsWith("/mnt/cloud/剧集")), listed.join(" "));
});

test("strm 里写的挂载目录 Emby 读不读得到；读不到的能找出网盘真正挂在哪，不会找到 strm 目录头上", async () => {
  await connected();
  emby.mounts.set("/CloudNAS", { "115": { 电影: { "沙丘 (2021)": {}, "降临 (2016)": {} } }, 别的网盘: { 电影: { 不相干: {} } } });
  await addLibrary("主号", ["电影"], { mode: "path", prefix: "/volume1/115", enable302: true });
  await settled();
  const id = listTasks()[0]!.id;
  const mount = async () => (await call<SetupEmby>("GET", "/api/setup/emby")).body.tasks[0]!.mount;
  assert.equal(await mount(), "missing");
  // strm 目录里也有 主号/电影/沙丘 (2021)，同名不同物
  assert.deepEqual((await call<{ found: string[] }>("POST", "/api/setup/emby/mounts", { taskIds: [id] })).body.found, ["/CloudNAS/115"]);
  await call("POST", "/api/setup/source", { taskIds: [id], source: { mode: "path", prefix: "/CloudNAS/115", enable302: true } });
  assert.equal(await mount(), "ok");
  await call("POST", "/api/setup/source", { taskIds: [id], source: { mode: "path", prefix: "", enable302: false } });
  assert.equal(await mount(), "unset");
  await call("POST", "/api/setup/source", { taskIds: [id], source: { mode: "path", prefix: "http://nas:5244/d", enable302: false } });
  assert.equal(await mount(), "unknown");
});

test("建媒体库：类型对、带刮削器、不从视频里截图、重名的换个名字；已经收着的不再建", async () => {
  await connected();
  emby.libraries.push({ Name: "电影", CollectionType: "movies", Locations: ["/media/旧电影"], ItemId: "old", LibraryOptions: {} });
  await addLibrary("主号", ["电影", "剧集"], { mode: "direct" });
  await settled();
  const taskIds = listTasks().map((t) => t.id);
  const made = await call<{ created: string[] }>("POST", "/api/setup/emby/libraries", { taskIds });
  assert.deepEqual(made.body.created, ["电影（主号）", "剧集"]);
  const [, movie, tv] = emby.libraries;
  assert.deepEqual([movie!.CollectionType, movie!.Locations, tv!.CollectionType, tv!.Locations], ["movies", ["/strm/主号/电影"], "tvshows", ["/strm/主号/剧集"]]);
  assert.deepEqual(movie!.LibraryOptions.TypeOptions, [{ Type: "Movie", MetadataFetchers: ["TheMovieDb"], ImageFetchers: ["TheMovieDb"] }]);
  assert.equal(movie!.LibraryOptions.PreferredMetadataLanguage, "zh-CN");
  assert.deepEqual((await call<SetupEmby>("GET", "/api/setup/emby")).body.tasks.map((t) => t.library), ["电影（主号）", "剧集"]);
  assert.deepEqual((await call<{ created: string[] }>("POST", "/api/setup/emby/libraries", { taskIds })).body.created, []);
});

test("上级目录后加进来的：里面那一层的媒体库收的是它自己，上级的还要建；一个任务分几个库的照样算收着", async () => {
  await connected();
  await addLibrary("主号", ["电影/沙丘 (2021)"], { mode: "direct" });
  await settled();
  await call("POST", "/api/setup/emby/libraries", { taskIds: listTasks().map((t) => t.id) });
  await addLibrary("主号", ["电影", "剧集"], { mode: "direct" });
  await settled();
  const libraries = async () => (await call<SetupEmby>("GET", "/api/setup/emby")).body.tasks.map((t) => t.library);
  assert.deepEqual(await libraries(), ["沙丘 (2021)", "", ""]);
  // 剧集里面自己分了库的，不催着再建一个
  emby.libraries.push({ Name: "国产剧", CollectionType: "tvshows", Locations: ["/strm/主号/剧集/繁花"], ItemId: "cn", LibraryOptions: {} });
  assert.deepEqual(await libraries(), ["沙丘 (2021)", "", "国产剧"]);
  assert.deepEqual((await call<{ created: string[] }>("POST", "/api/setup/emby/libraries", { taskIds: listTasks().map((t) => t.id) })).body.created, ["电影"]);
  assert.deepEqual(await libraries(), ["沙丘 (2021)", "电影", "国产剧"]);
});

test("上级和里面的一层一起建库：只建上级那一个，不然里面的片子会出现两遍", async () => {
  await connected();
  await addLibrary("主号", ["电影/沙丘 (2021)"], { mode: "direct" });
  await settled();
  await addLibrary("主号", ["电影"], { mode: "direct" });
  await settled();
  const made = await call<{ created: string[] }>("POST", "/api/setup/emby/libraries", { taskIds: listTasks().map((x) => x.id) });
  assert.deepEqual(made.body.created, ["电影"]);
  assert.deepEqual((await call<SetupEmby>("GET", "/api/setup/emby")).body.tasks.map((x) => x.library), ["电影", "电影"]);
});

test("Emby 没答上来挂载目录在不在：不能说成读不到", async () => {
  await connected();
  emby.mounts.set("/mnt/quark", { 电影: { "沙丘 (2021)": {} } });
  await addLibrary("夸克", ["电影"], { mode: "path", prefix: "/mnt/quark", enable302: false });
  await settled();
  const mount = async () => (await call<SetupEmby>("GET", "/api/setup/emby")).body.tasks[0]!.mount;
  assert.equal(await mount(), "ok");
  emby.broken.add("POST /Environment/ValidatePath");
  assert.equal(await mount(), "unknown");
});

test("还没同步出文件也能先建库；看不到 strm 目录的不建", async () => {
  await connected();
  drives.get("主号")!.beforeCall = () => sleep(150);
  await addLibrary("主号", ["电影"], { mode: "direct" });
  const taskIds = listTasks().map((t) => t.id);
  assert.deepEqual((await call<{ created: string[] }>("POST", "/api/setup/emby/libraries", { taskIds })).body.created, ["电影"]);
  await settled();
  emby.mounts.clear();
  writeKv("setup.state", { guide: "open" });
  const res = await call("POST", "/api/setup/emby/libraries", { taskIds });
  assert.equal(res.status, 400);
  assert.match(res.body.message ?? "", /看不到 strm 目录/);
});

test("体检第一次用也不会让老用户看到引导", async () => {
  await connected();
  writeKv("setup.state", null);
  assert.equal((await overview()).guide, "none");
  await call("GET", "/api/setup/emby");
  assert.deepEqual([(await overview()).guide, readSetupState().emby?.dirs], ["none", { "": "/strm" }]);
});

/* ------------------------------- 播放器 ------------------------------- */

const play = async (waited = 60_000): Promise<SetupPlayState> => (await call<SetupPlayState>("GET", `/api/setup/play?waited=${waited}`)).body;
/** 一台连着 8091 的设备：先报过自己是谁，取流时只带令牌 */
async function viaProxy(device: string, client = "Infuse"): Promise<string> {
  const key = emby.addKey(undefined, device);
  await fetch(`${proxyBase}/System/Info`, { headers: { "x-emby-token": key, "x-emby-authorization": `MediaBrowser Client="${client}", Device="${encodeURIComponent(device)}", DeviceId="${encodeURIComponent(device)}"` } });
  return key;
}

async function onShelf(): Promise<void> {
  await connected();
  await addLibrary("主号", ["电影", "剧集"], { mode: "direct" });
  await settled();
  await call("GET", "/api/setup/emby");
  await call("POST", "/api/setup/emby/libraries", { taskIds: listTasks().map((t) => t.id) });
  emby.items.push(
    { Id: "1", Name: "沙丘", Path: "/strm/主号/电影/沙丘 (2021)/沙丘.strm" },
    { Id: "2", Name: "第一集", SeriesName: "繁花", ParentIndexNumber: 1, IndexNumber: 1, Path: "/strm/主号/剧集/繁花/S01E01.strm" },
    { Id: "9", Name: "本地片", Path: "/media/本地片.mkv" },
  );
}

test("等第一次播放：先给得出片库里有几部、拿哪部试放；放出来就记下，引导走完", async () => {
  await onShelf();
  const before = await play();
  assert.deepEqual([before.proxy, before.last, before.items, before.sample?.name, before.sample?.serverId], [true, null, 2, "沙丘", emby.serverId]);
  const key = await viaProxy("客厅电视");
  // 代理换链要看条目的 Path：真 Emby 的媒体源里是 strm 的内容
  emby.items[0]!.Path = "/115/主号/电影/沙丘 (2021)/沙丘.mkv";
  const res = await fetch(`${proxyBase}/Videos/1/stream.mkv?api_key=${key}`, { redirect: "manual" });
  assert.equal(res.status, 302);
  const after = await play();
  assert.deepEqual({ ...after.last, at: 0 }, { at: 0, client: "Infuse", device: "客厅电视", item: "沙丘", direct: true });
  const state = await overview();
  assert.equal(state.guide, "done");
  assert.equal(state.firstPlay?.item, "沙丘");
});

test("片子已经放出来了，别的站还没通时点「先不接」：走完了就是走完了，不改回去", async () => {
  await onShelf();
  writeKv("setup.state", { ...readSetupState(), guide: "done", firstPlay: { at: 1, client: "Infuse", device: "iPhone", item: "沙丘", direct: true } });
  assert.equal((await call<SetupOverview>("POST", "/api/setup/guide", { guide: "skipped" })).body.guide, "done");
  writeKv("setup.state", { guide: "open" });
  assert.equal((await call<SetupOverview>("POST", "/api/setup/guide", { guide: "skipped" })).body.guide, "skipped");
});

test("体检只认这一阵子放的：好几天前放出来过，说明不了现在还通", async () => {
  await onShelf();
  const key = await viaProxy("客厅电视");
  emby.items[0]!.Path = "/115/主号/电影/沙丘 (2021)/沙丘.mkv";
  await fetch(`${proxyBase}/Videos/1/stream.mkv?api_key=${key}`, { redirect: "manual" });
  await sleep(60);
  const at = async (query: string) => (await call<SetupPlayState>("GET", `/api/setup/play?${query}`)).body.last?.item;
  assert.equal(await at("waited=600000&within=30"), undefined);
  assert.equal(await at("waited=600000&within=600000"), "沙丘");
  assert.equal(await at("waited=0"), "沙丘", "引导里不限：早放出来的也算放出来了");
  assert.equal(await at(`waited=${3 * 24 * 60 * 60_000}`), "沙丘", "页面开着等了几天才去放：照样要认得出来，不能因为等太久就报错（评审）");
});

test("连错端口：点名是哪台设备；连 8091 的、早就不动的、我们自己都不算", async () => {
  await onShelf();
  await viaProxy("客厅电视");
  emby.sessions = [
    { Client: "Infuse", DeviceName: "iPhone", DeviceId: "iphone" },
    { Client: "Emby Web", DeviceName: "Chrome", DeviceId: "old-tab", idleMs: 600_000 },
    { Client: "Infuse", DeviceName: "客厅电视", DeviceId: "客厅电视" },
    { Client: "OpenStrm", DeviceName: "OpenStrm", DeviceId: "openstrm-setup" },
    { Client: "Emby for TV", DeviceName: "卧室电视", DeviceId: "bedroom", idleMs: 600_000, NowPlayingItem: { Id: "1", Name: "沙丘" } },
  ];
  assert.deepEqual((await play()).bypass, [
    { client: "Infuse", device: "iPhone", playing: "" },
    { client: "Emby for TV", device: "卧室电视", playing: "沙丘" },
  ]);
  assert.equal((await play()).last, null, "连错端口放的不算放出来了");
});

test("代理刚重启过：它不记得之前的设备，那之后没动过的不能说连错了端口", async () => {
  await onShelf();
  emby.sessions = [
    { Client: "Emby for TV", DeviceName: "客厅电视", DeviceId: "tv", idleMs: 5 * 60_000 },
    { Client: "Emby for TV", DeviceName: "卧室电视", DeviceId: "bedroom", idleMs: 5 * 60_000, NowPlayingItem: { Id: "1", Name: "沙丘" } },
    { Client: "Infuse", DeviceName: "iPhone", DeviceId: "iphone", idleMs: 10_000 },
  ];
  const names = async () => (await play(10 * 60_000)).bypass.map((d) => d.device);
  resetProxyActivity(60_000);
  assert.deepEqual(await names(), ["iPhone"], "重启以后还直接连着 Emby 的照样算");
  resetProxyActivity(60 * 60_000);
  assert.deepEqual(await names(), ["客厅电视", "卧室电视", "iPhone"]);
});

test("有的任务开了 302、有的没开：直接连 Emby 放没开的那些不算连错，算放出来了；放别的媒体库的也不算连错", async () => {
  await onShelf();
  await addLibrary("夸克", ["电影"], { mode: "path", prefix: "/mnt/quark", enable302: false });
  await settled();
  await call("GET", "/api/setup/emby");
  emby.items.push({ Id: "5", Name: "降临", Path: "/strm/夸克/电影/降临 (2016)/降临.strm" });
  const tv = { Client: "Emby for TV", DeviceName: "客厅电视", DeviceId: "tv" };
  emby.sessions = [{ ...tv, NowPlayingItem: { Id: "9", Name: "本地片" } }];
  assert.deepEqual([(await play()).bypass, (await play()).last], [[], null]);
  emby.sessions = [{ ...tv, NowPlayingItem: { Id: "1", Name: "沙丘" } }];
  assert.deepEqual([(await play()).bypass.map((d) => d.playing), (await play()).last], [["沙丘"], null], "开了 302 的就是连错了");
  emby.sessions = [{ ...tv, NowPlayingItem: { Id: "5", Name: "降临" } }];
  const good = await play();
  assert.deepEqual([good.bypass, { ...good.last, at: 0 }], [[], { at: 0, client: "Emby for TV", device: "客厅电视", item: "降临", direct: false }]);
});

test("没开 302 的：不分端口，Emby 在放我们的片就算放出来了；放的是别的媒体库的不算", async () => {
  await onShelf();
  await call("POST", "/api/setup/source", { taskIds: listTasks().map((t) => t.id), source: { mode: "path", prefix: "/mnt/115", enable302: false } });
  emby.sessions = [{ Client: "Emby Web", DeviceName: "Chrome", DeviceId: "chrome", NowPlayingItem: { Id: "9", Name: "本地片" } }];
  assert.deepEqual([(await play()).last, (await play()).bypass], [null, []]);
  emby.sessions[0]!.NowPlayingItem = { Id: "2", Name: "第一集", SeriesName: "繁花", ParentIndexNumber: 1, IndexNumber: 1 };
  assert.deepEqual({ ...(await play()).last, at: 0 }, { at: 0, client: "Emby Web", device: "Chrome", item: "繁花 S01E01", direct: false });
});

test("播放代理没起来：说得出来；Emby 没回应也不报错", async () => {
  await onShelf();
  const port = process.env.PROXY_PORT;
  process.env.PROXY_PORT = "1";
  assert.equal((await play()).proxy, false);
  process.env.PROXY_PORT = port;
  await emby.stop();
  assert.deepEqual(await play(), { proxy: true, last: null, bypass: [], items: 0, sample: null });
});

test("播放代理只在指定的地址上听（BACKEND_HOST）：到那个地址去问", async (t) => {
  await onShelf();
  const other = Fastify();
  await other.register(proxyPlugin);
  try {
    await other.listen({ port: 0, host: "::1" });
  } catch {
    return t.skip("这台机器没有 IPv6 回环");
  }
  const port = process.env.PROXY_PORT;
  process.env.PROXY_PORT = String((other.server.address() as AddressInfo).port);
  process.env.BACKEND_HOST = "::1";
  try {
    assert.equal((await play()).proxy, true);
  } finally {
    process.env.PROXY_PORT = port;
    delete process.env.BACKEND_HOST;
    await other.close();
  }
});

test("代理记着的设备和播放只给自己人看：没有口令的当没有这个地址，转给 Emby", async () => {
  await connected();
  await viaProxy("客厅电视");
  const ask = (headers: Record<string, string>) => fetch(`${proxyBase}${ACTIVITY_PATH}`, { headers });
  for (const headers of [{}, { [INTERNAL_HEADER]: "guess" }, { "x-forwarded-for": "127.0.0.1" }] as Array<Record<string, string>>) {
    const res = await ask(headers);
    assert.equal(res.status, 401, "Emby 回的");
    assert.ok(!(await res.text()).includes("客厅电视"));
  }
  const mine = (await (await ask({ [INTERNAL_HEADER]: internalToken() })).json()) as { devices: Array<{ name: string }> };
  assert.deepEqual(mine.devices.map((d) => d.name), ["客厅电视"]);
});
