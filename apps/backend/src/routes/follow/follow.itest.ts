/**
 * 追更路由的闭环：鉴权、校验、建 / 列 / 改 / 删 / 立即检查。分享和网盘换成内存假网盘。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/routes/follow/follow.itest.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import type { AccountInfo, AppSettings, FollowRelinkPreview, ShareFollowSummary, TaskDefinition } from "@openstrm/shared";
import { registerErrorHandling } from "../../plugins/error-handler.js";
import { authPlugin } from "../../plugins/auth.js";
import followRoute from "./index.js";
import { DEFAULT_AUTH } from "../../db/defaults.js";
import { writeAuthPassword } from "../../db/repositories/auth.js";
import { listTasks, replaceTasks } from "../../db/repositories/tasks.js";
import { getShareFollow, updateShareFollow } from "../../db/repositories/share-follows.js";
import { listAccounts, replaceAccounts } from "../../db/repositories/accounts.js";
import { readAppSettings, replaceAppSettings } from "../../db/repositories/settings.js";
import { DATA_DIR } from "../../paths.js";
import { setDriveProviderFactory } from "../../services/drive/registry.js";
import { __test_resetFollows, setFollowServiceDeps } from "../../services/follow/service.js";
import { FakeDrive, type FakeTree } from "../../test/fake-drive.js";

let app: FastifyInstance;
let auth: Record<string, string>;
let baseline: { tasks: TaskDefinition[]; accounts: AccountInfo[]; settings: AppSettings };
const account: AccountInfo = { accountType: "115", name: "acc", cookie: "c" };
const task: TaskDefinition = { id: "t1", account: "acc", accountType: "115", originPath: "tv", targetPath: "follow-itest/tv", strmPrefix: "/mnt" };

const drive = new FakeDrive("115", account, { share: true });
let share: FakeTree;

/** 分享不再变的网盘（115 的样子）：换链接的用例用它 */
const frozenAccount: AccountInfo = { accountType: "115", name: "acc2", cookie: "c" };
const frozenTask: TaskDefinition = { id: "t2", account: "acc2", accountType: "115", originPath: "anime", targetPath: "follow-itest/anime", strmPrefix: "/mnt" };
const frozen = new FakeDrive("115", frozenAccount, { share: true, withHash: true });
frozen.share!.frozen = true;

before(async () => {
  baseline = { tasks: listTasks(), accounts: listAccounts(), settings: readAppSettings() };
  replaceTasks([task, frozenTask]);
  replaceAccounts([account, frozenAccount]);
  replaceAppSettings({ ...baseline.settings, strmExtensions: [".mkv"], pansou: {} });
  await writeAuthPassword("follow-itest-pw");
  drive.tree.addDir("/tv/The Show");
  share = drive.share!.define("abc", { title: "The Show", password: "1234" });
  share.addFile("/E01.mkv", { hash: "a" });
  // 同一个文件夹先后分享两次：目录和旧文件的 id 不变
  frozen.tree.addDir("/anime/某剧");
  for (const [code, upTo] of [["swold", 2], ["swnew", 4]] as const) {
    const t = frozen.share!.define(code, { title: "某剧", ownerId: "u1" });
    t.addDir("/某剧", { id: "SHOW" });
    for (let n = 1; n <= upTo; n++) t.addFile(`/某剧/某剧 - S01E0${n}.mkv`, { id: `F${n}`, hash: `h${n}` });
  }
  setDriveProviderFactory((a) => (a.name === "acc" ? drive : a.name === "acc2" ? frozen : null));
  setFollowServiceDeps({ notify: async () => {}, random: () => 0.5, gapMs: 0 });

  app = Fastify();
  registerErrorHandling(app);
  await app.register(authPlugin);
  await app.register(followRoute);
  await app.ready();
  auth = { authorization: `Bearer ${await app.signJwt({ username: DEFAULT_AUTH.username })}` };
});

after(async () => {
  await app.close();
  await __test_resetFollows();
  setFollowServiceDeps(null);
  setDriveProviderFactory(null);
  replaceTasks(baseline.tasks);
  replaceAccounts(baseline.accounts);
  replaceAppSettings(baseline.settings);
  fs.rmSync(path.join(DATA_DIR, "follow-itest"), { recursive: true, force: true });
  await writeAuthPassword(DEFAULT_AUTH.password);
});

const call = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth, payload: payload as Record<string, unknown> | undefined });

test("不带令牌一律 401", async () => {
  const res = await app.inject({ method: "GET", url: "/api/follow" });
  assert.equal(res.statusCode, 401);
});

test("建订阅：校验、201、列表、重复 409、改、检查、删", async () => {
  assert.equal((await call("POST", "/api/follow", { shareCode: "abc" })).statusCode, 400, "taskId 必填");

  const created = await call("POST", "/api/follow", {
    shareUrl: "https://115.com/s/abc?password=1234",
    watchCid: "0",
    watchPath: "The Show",
    taskId: "t1",
    subPath: "The Show",
    intervalMinutes: 60,
    name: "The Show",
  });
  assert.equal(created.statusCode, 201, created.body);
  const follow = created.json<ShareFollowSummary>();
  assert.equal(follow.shareCode, "abc");
  assert.equal(follow.receiveCode, "1234");
  assert.equal(follow.knownCount, 1);
  assert.equal(follow.intervalMinutes, 60);
  assert.ok(!("known" in follow));
  assert.equal(follow.organize, null, "新集整理默认跟任务");
  assert.ok(["off", "review", "auto"].includes(follow.taskOrganize ?? ""), "带着任务现在的自动整理");

  const dup = await call("POST", "/api/follow", { shareCode: "abc", taskId: "t1" });
  assert.equal(dup.statusCode, 409);
  assert.equal(dup.json<{ data: ShareFollowSummary }>().data.id, follow.id);

  const list = await call("GET", "/api/follow");
  assert.equal(list.statusCode, 200);
  const body = list.json<{ follows: ShareFollowSummary[]; watcher: { running: boolean } }>();
  assert.deepEqual(body.follows.map((f) => f.id), [follow.id]);
  assert.equal(typeof body.watcher.running, "boolean");

  const updated = await call("PUT", `/api/follow/${follow.id}`, { name: "剧集", enabled: false });
  assert.equal(updated.statusCode, 200);
  assert.equal(updated.json<ShareFollowSummary>().name, "剧集");
  assert.equal(updated.json<ShareFollowSummary>().enabled, false);
  assert.equal((await call("PUT", "/api/follow/nope", { name: "x" })).statusCode, 404);
  assert.equal((await call("PUT", `/api/follow/${follow.id}`, { organize: false })).json<ShareFollowSummary>().organize, false);
  assert.equal((await call("PUT", `/api/follow/${follow.id}`, { organize: null })).json<ShareFollowSummary>().organize, null);
  assert.equal((await call("PUT", `/api/follow/${follow.id}`, { organize: "yes" })).statusCode, 400);

  share.addFile("/E02.mkv", { hash: "b" });
  const checked = await call("POST", `/api/follow/${follow.id}/check`);
  assert.equal(checked.statusCode, 200, checked.body);
  const r = checked.json<{ follow: ShareFollowSummary; run: { added: string[]; generated: number } | null }>();
  assert.deepEqual(r.run?.added, ["E02.mkv"]);
  assert.equal(r.follow.knownCount, 2);
  assert.equal(drive.share!.calls.receive, 1);
  assert.ok(drive.tree.get("/tv/The Show/E02.mkv"), "转存进了任务目录");
  assert.ok(fs.existsSync(path.join(DATA_DIR, "follow-itest", "tv", "The Show", "E02.strm")), "生成了 strm");
  assert.equal((await call("POST", "/api/follow/nope/check")).statusCode, 404);

  assert.equal((await call("DELETE", `/api/follow/${follow.id}`)).statusCode, 200);
  assert.equal((await call("DELETE", `/api/follow/${follow.id}`)).statusCode, 404);
  assert.equal((await call("GET", "/api/follow")).json<{ follows: unknown[] }>().follows.length, 0);
});

test("换链接：预览不动网盘，apply 才转存；列表带 frozen 和有没有配资源搜索；能改找新链接和关键词", async () => {
  const created = await call("POST", "/api/follow", { shareUrl: "https://115.com/s/swold", watchCid: "SHOW", watchPath: "某剧", taskId: "t2", subPath: "某剧", name: "某剧" });
  assert.equal(created.statusCode, 201, created.body);
  const follow = created.json<ShareFollowSummary>();
  assert.equal(follow.frozen, true);
  assert.equal(follow.sharerId, "u1");
  assert.equal(follow.find, "off");

  const list = (await call("GET", "/api/follow")).json<{ follows: ShareFollowSummary[]; searchConfigured: boolean }>();
  assert.equal(list.searchConfigured, false);
  assert.equal(list.follows.find((f) => f.id === follow.id)?.frozen, true);

  assert.equal((await call("POST", `/api/follow/${follow.id}/relink`, {})).statusCode, 400, "link 必填");
  assert.equal((await call("POST", "/api/follow/nope/relink", { link: "https://115.com/s/swnew" })).statusCode, 404);

  const previewed = await call("POST", `/api/follow/${follow.id}/relink`, { link: "https://115.com/s/swnew" });
  assert.equal(previewed.statusCode, 200, previewed.body);
  const preview = previewed.json<FollowRelinkPreview>();
  assert.equal(preview.relation, "same-folder");
  assert.deepEqual(preview.items.map((i) => i.path), ["某剧 - S01E03.mkv", "某剧 - S01E04.mkv"]);
  assert.deepEqual(preview.targets, ["anime/某剧"]);
  assert.equal(frozen.share!.calls.receive, 0, "预览不转存");

  const applied = await call("POST", `/api/follow/${follow.id}/relink`, { link: "https://115.com/s/swnew", apply: true, via: "share" });
  assert.equal(applied.statusCode, 200, applied.body);
  const r = applied.json<{ follow: ShareFollowSummary; preview: FollowRelinkPreview }>();
  assert.deepEqual(r.preview.run?.added, ["某剧 - S01E03.mkv", "某剧 - S01E04.mkv"]);
  assert.deepEqual(r.follow.links.map((l) => [l.code, l.via]), [["swnew", "share"], ["swold", "origin"]]);
  assert.ok(frozen.tree.get("/anime/某剧/某剧 - S01E04.mkv"));
  assert.ok(fs.existsSync(path.join(DATA_DIR, "follow-itest", "anime", "某剧", "某剧 - S01E04.strm")));

  const again = await call("POST", `/api/follow/${follow.id}/relink`, { link: "https://115.com/s/swnew", apply: true });
  assert.equal(again.statusCode, 409);
  assert.equal(again.json<{ code: string }>().code, "LINK_USED");

  // 夸克那种会自己更新的订阅不让换
  const other = (await call("POST", "/api/follow", { shareUrl: "https://115.com/s/abc?password=1234", taskId: "t1", subPath: "The Show" })).json<ShareFollowSummary>();
  const refused = await call("POST", `/api/follow/${other.id}/relink`, { link: "https://115.com/s/swnew" });
  assert.equal(refused.statusCode, 400);
  assert.equal(refused.json<{ code: string }>().code, "FOLLOW_NOT_FROZEN");

  const patched = await call("PUT", `/api/follow/${follow.id}`, { find: "ask", keyword: "  某剧  " });
  assert.equal(patched.statusCode, 200, patched.body);
  assert.equal(patched.json<ShareFollowSummary>().find, "ask");
  assert.equal(patched.json<ShareFollowSummary>().keyword, "某剧");
  assert.equal((await call("PUT", `/api/follow/${follow.id}`, { find: "sometimes" })).statusCode, 400);
});

test("等人点头的候选：接受就照它续上，拒绝就记下不再提；不在了的 404", async () => {
  const follow = (await call("GET", "/api/follow")).json<{ follows: ShareFollowSummary[] }>().follows.find((f) => f.frozen)!;
  for (const [code, n] of [["swone", 5], ["swtwo", 6]] as const) {
    frozen.share!.define(code, { title: `某剧 - S01E0${n}.mkv`, ownerId: "u1" }).addFile(`/某剧 - S01E0${n}.mkv`, { hash: `x${n}` });
  }
  const pending = (code: string) => ({ code, password: "", url: `https://115.com/s/${code}`, title: "某剧 更新", relation: "same-sharer" as const, ownerId: "u1", files: ["x.mkv"], total: 1, at: 1 });
  updateShareFollow(follow.id, { pending: [pending("swone"), pending("swtwo")] });

  assert.equal((await call("POST", `/api/follow/${follow.id}/pending`, { code: "swone" })).statusCode, 400, "action 必填");
  const accepted = await call("POST", `/api/follow/${follow.id}/pending`, { code: "swone", action: "accept" });
  assert.equal(accepted.statusCode, 200, accepted.body);
  assert.deepEqual(accepted.json<{ preview: FollowRelinkPreview }>().preview.run?.added, ["某剧 - S01E05.mkv"]);
  assert.ok(frozen.tree.get("/anime/某剧/某剧 - S01E05.mkv"));
  assert.deepEqual(accepted.json<{ follow: ShareFollowSummary }>().follow.pending.map((p) => p.code), ["swtwo"]);
  assert.equal(accepted.json<{ follow: ShareFollowSummary }>().follow.links[0].via, "search");

  const rejected = await call("POST", `/api/follow/${follow.id}/pending`, { code: "swtwo", action: "reject" });
  assert.equal(rejected.statusCode, 200, rejected.body);
  assert.deepEqual(rejected.json<{ follow: ShareFollowSummary }>().follow.pending, []);
  assert.equal(getShareFollow(follow.id)!.examined[0].verdict, "rejected");
  assert.ok(!frozen.tree.get("/anime/某剧/某剧 - S01E06.mkv"));

  const gone = await call("POST", `/api/follow/${follow.id}/pending`, { code: "swtwo", action: "accept" });
  assert.equal(gone.statusCode, 404);
  assert.equal(gone.json<{ code: string }>().code, "PENDING_NOT_FOUND");
});
