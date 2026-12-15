/**
 * 分享不再变的网盘（115 的样子）怎么追：不重列旧链接，新链接续到订阅上只转存没见过的。
 * 网盘和分享是内存假网盘（test/fake-drive.ts，frozen 打开），同一个文件夹再分享用相同的节点 id 来模拟。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/services/follow/relink.itest.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import type { AccountInfo, AppSettings, ResourceHit, TaskDefinition } from "@openstrm/shared";
import { listAccounts, replaceAccounts } from "../../db/repositories/accounts.js";
import { getShareFollow, updateShareFollow } from "../../db/repositories/share-follows.js";
import { readAppSettings, replaceAppSettings, writeAppSetting } from "../../db/repositories/settings.js";
import { listTasks, replaceTasks } from "../../db/repositories/tasks.js";
import { HttpError } from "../../lib/http-error.js";
import { DATA_DIR } from "../../paths.js";
import { setDriveProviderFactory, setShareObserver } from "../drive/registry.js";
import { FakeDrive, type FakeTree } from "../../test/fake-drive.js";
import type { NotifyEvent } from "../notify.js";
import {
  __test_resetFollows,
  applyRelink,
  checkFollow,
  continuedFollows,
  createFollow,
  FOLLOW,
  listFollows,
  previewRelink,
  resolvePending,
  setFollowServiceDeps,
  stopFollowWatcher,
  tickFollows,
  updateFollow,
} from "./service.js";

let baseline: { tasks: TaskDefinition[]; accounts: AccountInfo[]; settings: AppSettings };
const account: AccountInfo = { accountType: "115", name: "acc", cookie: "c" };
const quark: AccountInfo = { accountType: "quark", name: "q", cookie: "c" };
const task: TaskDefinition = { id: "t1", account: "acc", accountType: "115", originPath: "tv", targetPath: "tv", strmPrefix: "/mnt" };
const quarkTask: TaskDefinition = { id: "tq", account: "q", accountType: "quark", originPath: "qtv", targetPath: "qtv", strmPrefix: "/mnt" };

let drive: FakeDrive;
let live: FakeDrive;
let notified: NotifyEvent[] = [];
const T0 = 1_800_000_000_000;
let now = T0;
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const LOCAL = path.join(DATA_DIR, "tv");
const SHOW = "凡人修仙传 (2020)";
const ep = (n: number) => `凡人修仙传 - S01E${String(n).padStart(2, "0")}.mkv`;

/** 分享者网盘里的那个文件夹：剧目录 SHOW、Season 1 是 D1、第 n 集是 F<n>。几次分享里 id 不变 */
function showTree(tree: FakeTree, upTo: number): void {
  tree.addDir(`/${SHOW}`, { id: "SHOW" });
  tree.addDir(`/${SHOW}/Season 1`, { id: "D1" });
  tree.addFile(`/${SHOW}/tvshow.nfo`, { id: "NFO", hash: "h-nfo" });
  for (let n = 1; n <= upTo; n++) tree.addFile(`/${SHOW}/Season 1/${ep(n)}`, { id: `F${n}`, hash: `h${n}` });
}

function seed() {
  drive = new FakeDrive("115", account, { share: true, withHash: true });
  drive.share!.frozen = true;
  drive.tree.addDir(`/tv/${SHOW}/Season 1`);
  // old：订阅时的那条，到第 3 集。new：同一个文件夹再分享，到第 5 集
  showTree(drive.share!.define("old", { title: SHOW, password: "1234", ownerId: "u-zrk" }), 3);
  showTree(drive.share!.define("new", { title: SHOW, password: "1234", ownerId: "u-zrk" }), 5);
  // one：同一个人只分享新的那一集，根就是一个文件
  drive.share!.define("one", { title: "凡人修仙传 EP06.mkv", ownerId: "u-zrk" }).addFile("/凡人修仙传 EP06.mkv", { hash: "h-one" });
  // another：同一个人发的另一部剧
  drive.share!.define("another", { title: "牧神记 EP31.mkv", ownerId: "u-zrk" }).addFile("/牧神记 EP31.mkv", { hash: "h-mu" });
  // elsewhere：别人发的同一部剧
  drive.share!.define("elsewhere", { title: "凡人修仙传 4K", ownerId: "u-other" }).addFile("/凡人修仙传.S01E07.2160p.mkv", { hash: "h-else" });

  // 夸克的样子：分享跟着文件夹走
  live = new FakeDrive("quark", quark, { share: true });
  live.tree.addDir("/qtv/x");
  live.share!.define("qq", { title: "x" }).addFile("/E01.mkv");
  setDriveProviderFactory((a) => (a.name === "acc" ? drive : a.name === "q" ? live : null));
}

const link = (code: string) => drive.share!.linkFor(code);
const subscribe = (over: Record<string, unknown> = {}) =>
  createFollow({ shareCode: "old", receiveCode: "1234", watchCid: "SHOW", watchPath: SHOW, scope: [""], taskId: "t1", subPath: SHOW, name: SHOW, ...over });
const inDrive = (p: string) => drive.tree.get(p) !== undefined;
const strmExists = (rel: string) => fs.existsSync(path.join(LOCAL, ...rel.split("/")));
const events = (type: NotifyEvent["type"]) => notified.filter((e) => e.type === type);
const listCalls = () => drive.share!.log.filter((l) => l.startsWith("list"));

/** 资源搜索的桩：搜过哪些词、回什么、要不要出错 */
let searched: string[] = [];
let searchHits: ResourceHit[] = [];
let searchError: Error | null = null;
let onSearch: ((keyword: string, signal?: AbortSignal) => void | Promise<void>) | null = null;
const hit = (code: string, over: Partial<ResourceHit> = {}): ResourceHit => ({
  key: `115:${code}`,
  kind: "115",
  panType: "115",
  panLabel: "115",
  url: link(code),
  title: `帖子 ${code}`,
  source: { type: "tg", name: "chan" },
  action: "share",
  ...over,
});
const PANSOU = { baseUrl: "http://pansou.test" };

before(() => {
  baseline = { tasks: listTasks(), accounts: listAccounts(), settings: readAppSettings() };
  replaceAppSettings({ ...baseline.settings, strmExtensions: [".mkv"], downloadExtensions: [], pansou: {} });
  setFollowServiceDeps({
    notify: async (ev) => {
      notified.push(ev);
    },
    now: () => now,
    random: () => 0.5,
    gapMs: 0,
    search: async (keyword, signal) => {
      searched.push(keyword);
      await onSearch?.(keyword, signal);
      if (searchError) throw searchError;
      return searchHits;
    },
  });
});

beforeEach(async () => {
  await __test_resetFollows();
  seed();
  notified = [];
  searched = [];
  searchHits = [];
  searchError = null;
  onSearch = null;
  now = T0;
  replaceTasks([task, quarkTask]);
  replaceAccounts([account, quark]);
  writeAppSetting("pansou", {});
  fs.rmSync(LOCAL, { recursive: true, force: true });
});

after(async () => {
  await __test_resetFollows();
  setFollowServiceDeps(null);
  setDriveProviderFactory(null);
  replaceTasks(baseline.tasks);
  replaceAccounts(baseline.accounts);
  replaceAppSettings(baseline.settings);
  fs.rmSync(LOCAL, { recursive: true, force: true });
});

test("建订阅：记下分享者和订阅时的那条链接；列表里标着 frozen；配了资源搜索的默认找新链接、没配的不找", async () => {
  const s = await subscribe();
  assert.equal(s.frozen, true);
  assert.equal(s.sharerId, "u-zrk");
  assert.equal(s.find, "off", "没配资源搜索");
  assert.deepEqual(
    s.links.map((l) => [l.code, l.relation, l.via, l.ownerId, l.title]),
    [["old", "origin", "origin", "u-zrk", SHOW]],
  );
  const listed = listFollows();
  assert.equal(listed.follows[0].frozen, true);
  assert.equal(listed.searchConfigured, false);
  assert.ok(!("examined" in listed.follows[0]), "看过的分享码不进列表，只给条数");
  assert.equal(listed.follows[0].examinedCount, 0);

  writeAppSetting("pansou", { baseUrl: "http://pansou.test" });
  const s2 = await subscribe({ shareCode: "new", name: "另一条" });
  assert.equal(s2.find, "auto");
  assert.equal(listFollows().searchConfigured, true);

  // 夸克的样子：分享会自己更新，不是 frozen，也不找
  const q = await createFollow({ shareCode: "qq", taskId: "tq", subPath: "x" });
  assert.equal(q.frozen, false);
  assert.equal(q.find, "off");
});

test("分享被旁听者包了一层时（收藏夹巡检在正式运行时一直挂着）：照样认得出这是不会更新的分享", async () => {
  // 冒烟时抓到的：包装只转发方法，没把 frozen 带出来，115 的订阅在真实进程里就被当成会自己更新的了
  setShareObserver({ ok() {}, fail() {} });
  try {
    const s = await subscribe({ intervalMinutes: 60 });
    assert.equal(s.frozen, true);
    assert.equal(listFollows().follows[0].frozen, true);
    assert.equal((await previewRelink(s.id, link("new"))).relation, "same-folder");
    drive.share!.log.length = 0;
    now += 2 * HOUR;
    await tickFollows();
    assert.deepEqual(listCalls(), [], "到期也不重列旧链接");
  } finally {
    setShareObserver(null);
  }
});

test("到期检查：不再重列旧链接；60 天没有新增照旧自动停", async () => {
  const s = await subscribe({ intervalMinutes: 60 });
  drive.share!.log.length = 0;
  now += 2 * HOUR;
  await tickFollows();
  assert.deepEqual(listCalls(), [], "分享不再变，列了也是原样");
  const after1 = getShareFollow(s.id)!;
  assert.equal(after1.status, "idle");
  assert.equal(after1.lastCheckedAt, now);
  assert.equal(after1.nextCheckAt, now + HOUR);

  now += (FOLLOW.STALE_DAYS + 1) * DAY;
  await tickFollows();
  const stale = getShareFollow(s.id)!;
  assert.equal(stale.status, "stale");
  assert.equal(stale.enabled, false);
  assert.equal(events("follow-stale").length, 1);
  assert.deepEqual(listCalls(), []);
});

test("预览：同一个文件夹的新快照，只列没见过的集和落点；什么都不转存、订阅不变", async () => {
  const s = await subscribe();
  drive.share!.log.length = 0;
  const p = await previewRelink(s.id, link("new"));
  assert.equal(p.relation, "same-folder");
  assert.equal(p.code, "new");
  assert.equal(p.title, SHOW);
  assert.deepEqual(
    p.items.map((i) => [i.path, i.episode]),
    [
      [`Season 1/${ep(4)}`, "S01E04"],
      [`Season 1/${ep(5)}`, "S01E05"],
    ],
  );
  assert.equal(p.total, 2);
  assert.deepEqual(p.targets, [`tv/${SHOW}/Season 1`]);
  assert.deepEqual(p.skipped, { versions: 0, unknown: [], otherTitles: 0 });
  assert.equal(p.used, undefined);
  assert.equal(drive.share!.calls.receive, 0);
  assert.equal(getShareFollow(s.id)!.links.length, 1);
  // 根下就是被盯的那个目录：从根往下列，一个请求都不多
  assert.deepEqual(listCalls(), ["list 0", "list SHOW", "list D1"]);

  assert.equal((await previewRelink(s.id, link("old"))).used, true, "订阅时的那条");
});

test("续上：只转存没见过的集，落在原来的目录、生成 strm；快照、链接历史、动态、通知都记上；同一条链接不能续两次", async () => {
  const s = await subscribe();
  const r = await applyRelink(s.id, link("new"), { via: "manual" });
  assert.deepEqual(r.preview.run?.added, [`Season 1/${ep(4)}`, `Season 1/${ep(5)}`]);
  assert.equal(r.preview.run?.generated, 2);
  assert.ok(inDrive(`/tv/${SHOW}/Season 1/${ep(4)}`) && inDrive(`/tv/${SHOW}/Season 1/${ep(5)}`));
  assert.ok(!inDrive(`/tv/${SHOW}/Season 1/${ep(1)}`), "见过的没有再转存");
  assert.ok(strmExists(`${SHOW}/Season 1/${ep(4).replace(".mkv", ".strm")}`));
  assert.deepEqual(drive.share!.log.filter((l) => l.startsWith("receive")).length, 1, "同一个落点一次转存");

  const f = getShareFollow(s.id)!;
  assert.ok(f.known.some((e) => e.path === `Season 1/${ep(5)}` && e.id === "F5" && e.sha1 === "h5"));
  assert.deepEqual(
    f.links.map((l) => [l.code, l.relation, l.via, l.added]),
    [
      ["new", "same-folder", "manual", 2],
      ["old", "origin", "origin", 0],
    ],
  );
  assert.equal(f.lastChangeAt, now);
  assert.equal(f.recent[0].added.length, 2);
  assert.equal(r.follow.knownCount, f.known.length);
  const added = events("follow-added");
  assert.equal(added.length, 1);
  assert.deepEqual(added[0].type === "follow-added" && [added[0].added, added[0].target, added[0].link], [[ep(4), ep(5)], `tv/${SHOW}`, SHOW]);

  await assert.rejects(applyRelink(s.id, link("new"), { via: "manual" }), (e: HttpError) => e.status === 409 && e.extra?.code === "LINK_USED");
  assert.equal(drive.share!.calls.receive, 1);
});

test("每集带着 nfo、缩略图的新一期：动态、通知、等人点头的候选里视频排前面（按路径排的话前几个全是附属文件）", async () => {
  // 真机（2026-11-27）：续上 28 个，摘要里先列的是 season02-poster.jpg 和一张缩略图，看不出是哪几集
  const tree = drive.share!.define("extras", { title: SHOW, password: "1234", ownerId: "u-zrk" });
  showTree(tree, 5);
  for (const n of [4, 5]) {
    tree.addFile(`/${SHOW}/Season 1/${ep(n).replace(".mkv", "-thumb.jpg")}`, { hash: `h-t${n}` });
    tree.addFile(`/${SHOW}/Season 1/${ep(n).replace(".mkv", ".nfo")}`, { hash: `h-n${n}` });
  }
  tree.addFile(`/${SHOW}/season01-poster.jpg`, { hash: "h-poster" });
  const sidecars = [4, 5].flatMap((n) => [`Season 1/${ep(n).replace(".mkv", "-thumb.jpg")}`, `Season 1/${ep(n).replace(".mkv", ".nfo")}`]);

  // 先问：候选记下的文件名
  writeAppSetting("pansou", PANSOU);
  const asking = await subscribe({ intervalMinutes: 60 });
  updateFollow(asking.id, { find: "ask" });
  searchHits = [hit("extras")];
  now += 2 * HOUR;
  await tickFollows();
  const pending = getShareFollow(asking.id)!.pending[0];
  assert.equal(pending.total, 7);
  assert.deepEqual(pending.files.slice(0, 2), [ep(4), ep(5)]);
  const asked = events("follow-candidate")[0];
  assert.deepEqual(asked.type === "follow-candidate" && asked.files.slice(0, 2), [ep(4), ep(5)]);

  // 续上：动态和通知
  const r = await resolvePending(asking.id, "extras", "accept");
  const added = r.preview!.run!.added;
  assert.deepEqual(added.slice(0, 2), [`Season 1/${ep(4)}`, `Season 1/${ep(5)}`]);
  assert.deepEqual([...added.slice(2)].sort(), [...sidecars, "season01-poster.jpg"].sort(), "附属文件一个不少，排在后面");
  const told = events("follow-added")[0];
  assert.deepEqual(told.type === "follow-added" && told.added.slice(0, 2), [ep(4), ep(5)]);
  assert.equal(told.type === "follow-added" && told.added.length, 7);
  // 预览里的清单还是按路径排（界面按目录分组）
  const again = await subscribe({ shareCode: "old", watchCid: "D1", watchPath: `${SHOW}/Season 1`, subPath: `${SHOW}/Season 1` });
  const p = await previewRelink(again.id, link("extras"));
  assert.deepEqual(p.items.map((i) => i.path), [...p.items.map((i) => i.path)].sort((a, b) => a.localeCompare(b)));
});

test("找新链接只有分享不再变的订阅开得了：会自己更新的（夸克的样子）开会被拒，订阅不变；关着的照样能改别的", async () => {
  // 真机（2026-11-27）：经接口给夸克订阅打开了「找新链接」，回 200、订阅上记成在找，其实什么都不会找
  writeAppSetting("pansou", PANSOU);
  const q = await createFollow({ shareCode: "qq", taskId: "tq", subPath: "x" });
  const before = getShareFollow(q.id)!;
  for (const find of ["auto", "ask"] as const) {
    assert.throws(
      () => updateFollow(q.id, { find }),
      (e: HttpError) => e.status === 400 && e.extra?.code === "FOLLOW_NOT_FROZEN" && /会跟着文件夹更新/.test(e.message),
    );
  }
  const after = getShareFollow(q.id)!;
  assert.deepEqual([after.find, after.nextCheckAt], ["off", before.nextCheckAt], "没开成，也没有被排去马上检查");
  assert.equal(updateFollow(q.id, { find: "off", name: "改个名" }).name, "改个名");
  // 分享不再变的照开
  const s = await subscribe();
  assert.equal(updateFollow(s.id, { find: "ask" }).find, "ask");
});

test("只装新一集的分享（同一个分享者）：落到同一季最后一集所在的目录", async () => {
  const s = await subscribe();
  await applyRelink(s.id, link("new"), { via: "manual" });
  const p = await previewRelink(s.id, link("one"));
  assert.equal(p.relation, "same-sharer");
  assert.deepEqual(p.items.map((i) => [i.path, i.episode]), [["Season 1/凡人修仙传 EP06.mkv", "第 6 集"]]);
  await applyRelink(s.id, link("one"), { via: "telegram", allow: ["same-folder", "same-files", "same-sharer"] });
  assert.ok(inDrive(`/tv/${SHOW}/Season 1/凡人修仙传 EP06.mkv`));
  assert.equal(getShareFollow(s.id)!.links[0].via, "telegram");
  // 再给一次第 6 集（换了文件）：见过了
  drive.share!.define("six", { title: "凡人修仙传 第6集.mkv", ownerId: "u-zrk" }).addFile("/凡人修仙传 第06集.mkv", { hash: "h-six" });
  const again = await previewRelink(s.id, link("six"));
  assert.equal(again.total, 0);
  assert.equal(again.skipped.versions, 1);
});

test("片名对不上的不做；别的来源只在没有限制时做（令牌、Telegram 带着 allow 的被拦下）", async () => {
  const s = await subscribe();
  await assert.rejects(applyRelink(s.id, link("another"), { via: "manual" }), (e: HttpError) => e.status === 400 && e.extra?.code === "LINK_UNRELATED");
  await assert.rejects(
    applyRelink(s.id, link("elsewhere"), { via: "agent", allow: ["same-folder", "same-files", "same-sharer"] }),
    (e: HttpError) => e.status === 403 && e.extra?.code === "LINK_NEEDS_CONFIRM" && e.extra?.relation === "other-source",
  );
  assert.equal(drive.share!.calls.receive, 0);
  assert.equal(getShareFollow(s.id)!.links.length, 1, "没做成的不记成用过");

  const r = await applyRelink(s.id, link("elsewhere"), { via: "manual" });
  assert.equal(r.preview.relation, "other-source");
  assert.ok(inDrive(`/tv/${SHOW}/Season 1/凡人修仙传.S01E07.2160p.mkv`));
  assert.equal(getShareFollow(s.id)!.sharerId, "u-other", "换了来源，之后认这个分享者");
});

test("夸克的样子（分享会自己更新）不让换链接；链接不是这家网盘的、认不出的各有说法", async () => {
  const q = await createFollow({ shareCode: "qq", taskId: "tq", subPath: "x" });
  await assert.rejects(previewRelink(q.id, live.share!.linkFor("qq")), (e: HttpError) => e.status === 400 && e.extra?.code === "FOLLOW_NOT_FROZEN");
  const s = await subscribe();
  await assert.rejects(previewRelink(s.id, "https://pan.quark.cn/s/abcdef"), (e: HttpError) => e.status === 400 && /夸克网盘的分享/.test(e.message));
  await assert.rejects(previewRelink(s.id, "这不是链接"), (e: HttpError) => e.status === 400 && e.extra?.code === "INVALID_SHARE_LINK");
  await assert.rejects(previewRelink("nope", link("new")), (e: HttpError) => e.status === 404);
  await assert.rejects(previewRelink(s.id, drive.share!.linkFor("gone")), (e: HttpError) => e.status !== 200, "分享不存在");
});

test("老订阅不知道分享者是谁：用到时对原链接问一次补上；原链接没了记成 -，不再问", async () => {
  const s = await subscribe();
  updateShareFollow(s.id, { sharerId: "" });
  drive.share!.log.length = 0;
  const p = await previewRelink(s.id, link("one"));
  assert.equal(p.relation, "same-sharer", "补上了分享者才认得出");
  assert.equal(getShareFollow(s.id)!.sharerId, "u-zrk");
  assert.equal(listCalls()[0], "list 0", "先问了原链接一次");

  updateShareFollow(s.id, { sharerId: "" });
  drive.share!.shares.get("old")!.gone = true;
  const lost = await previewRelink(s.id, link("one"));
  assert.equal(lost.relation, "other-source", "不知道上一条是谁分享的");
  assert.equal(getShareFollow(s.id)!.sharerId, "-");
  const calls = listCalls().length;
  await previewRelink(s.id, link("one"));
  assert.deepEqual(listCalls().slice(calls), ["list 0"], "只列了新链接（根里只有一个文件，一次就够），没有再问原链接");
  // 同一个文件夹的照样认得出，认上了就把分享者记下
  await applyRelink(s.id, link("new"), { via: "manual" });
  assert.equal(getShareFollow(s.id)!.sharerId, "u-zrk");
});

test("因为很久没更新停掉的订阅：续上了新集就接着追；手动暂停的不动", async () => {
  const s = await subscribe();
  updateShareFollow(s.id, { enabled: false, status: "stale" });
  await applyRelink(s.id, link("new"), { via: "manual" });
  const revived = getShareFollow(s.id)!;
  assert.equal(revived.enabled, true);
  assert.equal(revived.status, "idle");

  updateShareFollow(s.id, { enabled: false, status: "idle" });
  await applyRelink(s.id, link("one"), { via: "manual" });
  assert.equal(getShareFollow(s.id)!.enabled, false);
});

test("转存没成：不算用过，订阅记下错误；之后同一条链接再续一次只剩没成的", async () => {
  const s = await subscribe();
  const receive = drive.share!.receive.bind(drive.share!);
  drive.share!.receive = async () => {
    throw new Error("网盘空间不足");
  };
  const failed = await applyRelink(s.id, link("new"), { via: "manual" });
  assert.match(failed.preview.run?.error ?? "", /网盘空间不足/);
  let f = getShareFollow(s.id)!;
  assert.equal(f.status, "error");
  assert.equal(f.links.length, 1);
  assert.ok(!f.known.some((e) => e.path === `Season 1/${ep(4)}`), "没转存成的不进快照");

  drive.share!.receive = receive;
  const ok = await applyRelink(s.id, link("new"), { via: "manual" });
  assert.equal(ok.preview.run?.added.length, 2);
  f = getShareFollow(s.id)!;
  assert.equal(f.status, "idle");
  assert.equal(f.lastError, "");
  assert.equal(f.links[0].code, "new");
});

test("正在检查的订阅不能同时换链接；分享太大的给一条出路", async () => {
  const s = await subscribe();
  const receive = drive.share!.receive.bind(drive.share!);
  let release!: () => void;
  drive.share!.receive = async (...args) => {
    await new Promise<void>((r) => (release = r));
    return receive(...args);
  };
  const first = applyRelink(s.id, link("new"), { via: "manual" });
  await new Promise((r) => setTimeout(r, 20));
  await assert.rejects(applyRelink(s.id, link("one"), { via: "manual" }), (e: HttpError) => e.status === 409);
  await assert.rejects(checkFollow(s.id), (e: HttpError) => e.status === 409);
  release();
  await first;
  drive.share!.receive = receive;

  const big = drive.share!.define("big", { title: "合集", ownerId: "u-zrk" });
  for (let i = 0; i < FOLLOW.MAX_REQUESTS + 2; i++) big.addDir(`/d${i}`);
  await assert.rejects(previewRelink(s.id, link("big")), (e: HttpError) => e.status === 400 && e.extra?.code === "LINK_TOO_LARGE" && /进到这部剧的目录里/.test(e.message));
});

test("打开一个分享时顺手看它是不是哪条订阅的新一期：只凭根目录那一页；用过的、夸克的、无关的不提", async () => {
  const s = await subscribe();
  const share = drive.share!;
  const page = async (code: string) => {
    const ref = share.parseLink(link(code))!;
    return { ref, page: await share.list(await share.open(ref), "0") };
  };
  const calls = share.calls.list;
  for (const [code, relation] of [
    ["one", "same-sharer"],
    // new 的根就是被盯的那个目录：凭它的 id 认出是同一个文件夹
    ["new", "same-folder"],
  ] as const) {
    const { ref, page: p } = await page(code);
    assert.deepEqual(continuedFollows(drive, ref, p), [{ id: s.id, name: SHOW, relation, target: `tv/${SHOW}` }], code);
  }
  assert.equal(share.calls.list, calls + 2, "判断本身不多打请求");
  for (const code of ["old", "another", "elsewhere"]) {
    const { ref, page: p } = await page(code);
    assert.deepEqual(continuedFollows(drive, ref, p), [], code);
  }
  // 只装一集的分享，那一集已经从别的链接续上了：不是新一期，不提
  await applyRelink(s.id, link("one"), { via: "manual" });
  drive.share!.define("oneagain", { title: "凡人修仙传 第06集.mkv", ownerId: "u-zrk" }).addFile("/凡人修仙传 第06集.mkv", { hash: "h-one-2" });
  const again = await page("oneagain");
  assert.deepEqual(continuedFollows(drive, again.ref, again.page), []);
  // 整包的（根下是目录）往下列才知道有没有新的：照提
  const whole = await page("new");
  assert.equal(continuedFollows(drive, whole.ref, whole.page).length, 1);

  const qref = live.share!.parseLink(live.share!.linkFor("qq"))!;
  assert.deepEqual(continuedFollows(live, qref, await live.share!.list(await live.share!.open(qref), "0")), []);
});

test("新链接里被盯的目录在更里面一层：拿它的 id 去列得出来，从它开始看；调用方指定从哪个目录看起的照办", async () => {
  const s = await subscribe();
  // 外面多套了一层「合集」，里面才是同一个文件夹
  const nested = drive.share!.define("nested", { title: "合集", ownerId: "u-other" });
  nested.addDir("/合集/别的剧");
  nested.addFile("/合集/别的剧/别的剧 - S01E01.mkv");
  showTree(nested, 3);
  nested.move(`/${SHOW}`, `/合集/${SHOW}`);
  nested.addFile(`/合集/${SHOW}/Season 1/${ep(4)}`, { id: "F4", hash: "h4" });
  drive.share!.log.length = 0;
  const p = await previewRelink(s.id, link("nested"));
  assert.equal(p.relation, "same-folder");
  assert.deepEqual(p.items.map((i) => i.path), [`Season 1/${ep(4)}`]);
  assert.deepEqual(listCalls(), ["list 0", "list SHOW", "list D1"], "根下只有一个不认识的目录 → 探一次被盯目录，别的剧不列");

  // 分享弹框里已经进到 Season 1 了：从那里看
  drive.share!.log.length = 0;
  const inside = await previewRelink(s.id, link("new"), { dirId: "D1" });
  assert.equal(inside.relation, "same-folder");
  assert.deepEqual(inside.items.map((i) => i.path), [`Season 1/${ep(4)}`, `Season 1/${ep(5)}`]);
  assert.deepEqual(listCalls(), ["list D1"]);
});

test("找新链接（自动）：按片名搜，同一部的续上、别的来源和无关的记下不再看；第二轮不再打看过的码", async () => {
  writeAppSetting("pansou", PANSOU);
  const s = await subscribe({ intervalMinutes: 60 });
  assert.equal(s.find, "auto");
  // 别人发的整包：根下是一个目录，要整棵列才看得到里面
  const pack = drive.share!.define("otherpack", { title: "凡人修仙传 全集", ownerId: "u-other" });
  for (let n = 1; n <= 9; n++) pack.addFile(`/凡人修仙传 全集/凡人修仙传.E0${n}.mkv`, { hash: `p${n}` });
  searchHits = [hit("another"), hit("elsewhere"), hit("otherpack"), hit("new"), hit("old")];
  drive.share!.log.length = 0;
  now += 2 * HOUR;
  await tickFollows();
  assert.deepEqual(searched, ["凡人修仙传"], "关键词从订阅名取，年份不带");
  assert.ok(inDrive(`/tv/${SHOW}/Season 1/${ep(4)}`) && inDrive(`/tv/${SHOW}/Season 1/${ep(5)}`));
  let f = getShareFollow(s.id)!;
  assert.deepEqual(f.links.map((l) => [l.code, l.via, l.relation, l.added]), [["new", "search", "same-folder", 2], ["old", "origin", "origin", 0]]);
  assert.deepEqual(
    f.examined.map((x) => [x.code, x.verdict]).sort(),
    [
      ["another", "unrelated"],
      ["elsewhere", "other-source"],
      ["otherpack", "other-source"],
    ],
  );
  assert.equal(f.status, "idle");
  assert.equal(f.lastCheckedAt, now);
  const added = events("follow-added");
  assert.equal(added.length, 1);
  assert.equal(added[0].type === "follow-added" && added[0].link, SHOW);
  assert.ok(!listCalls().some((l) => l === "list old"), "订阅时的那条不看");
  // 无关的、别的来源的各只打了根目录一次：凭根目录就看得出不是上一条的分享者发的，不往下列
  assert.equal(listCalls().length, 3 + 3, "another、elsewhere、otherpack 各一次；new 是根 + 被盯目录 + Season 1");

  drive.share!.log.length = 0;
  now += 2 * HOUR;
  await tickFollows();
  assert.equal(searched.length, 2);
  assert.deepEqual(listCalls(), [], "看过的码不再打");
  f = getShareFollow(s.id)!;
  assert.equal(f.examined.length, 3);
  assert.equal(listFollows().follows[0].examinedCount, 3);
});

test("找新链接（先问）：记成待确认、发通知，不转存；接受才转存，拒绝的记下不再提", async () => {
  writeAppSetting("pansou", PANSOU);
  const s = await subscribe({ intervalMinutes: 60 });
  updateFollow(s.id, { find: "ask" });
  searchHits = [hit("new", { title: "凡人修仙传 更新至5集", publishedAt: "2026-11-20T00:00:00.000Z" })];
  now += 2 * HOUR;
  await tickFollows();
  assert.equal(drive.share!.calls.receive, 0);
  let f = getShareFollow(s.id)!;
  assert.deepEqual(
    f.pending.map((p) => [p.code, p.relation, p.total, p.files, p.title, p.source, p.publishedAt]),
    [["new", "same-folder", 2, [ep(4), ep(5)], "凡人修仙传 更新至5集", "chan", "2026-11-20T00:00:00.000Z"]],
  );
  const asked = events("follow-candidate");
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0].type === "follow-candidate" && [asked[0].id, asked[0].code, asked[0].total], [s.id, "new", 2]);
  // 下一轮不再重复提
  now += 2 * HOUR;
  await tickFollows();
  assert.equal(events("follow-candidate").length, 1);
  assert.equal(getShareFollow(s.id)!.pending.length, 1);

  const accepted = await resolvePending(s.id, "new", "accept");
  assert.deepEqual(accepted.preview?.run?.added, [`Season 1/${ep(4)}`, `Season 1/${ep(5)}`]);
  f = getShareFollow(s.id)!;
  assert.deepEqual(f.pending, []);
  assert.deepEqual([f.links[0].code, f.links[0].via], ["new", "search"]);
  await assert.rejects(resolvePending(s.id, "new", "accept"), (e: HttpError) => e.status === 404 && e.extra?.code === "PENDING_NOT_FOUND");

  searchHits = [hit("one")];
  now += 2 * HOUR;
  await tickFollows();
  assert.deepEqual(getShareFollow(s.id)!.pending.map((p) => [p.code, p.relation]), [["one", "same-sharer"]]);
  const rejected = await resolvePending(s.id, "one", "reject");
  assert.deepEqual(rejected.follow.pending, []);
  assert.deepEqual(getShareFollow(s.id)!.examined[0], { code: "one", verdict: "rejected", at: now });
  now += 2 * HOUR;
  await tickFollows();
  assert.deepEqual(getShareFollow(s.id)!.pending, [], "拒绝过的不再提");
  assert.ok(!inDrive(`/tv/${SHOW}/Season 1/凡人修仙传 EP06.mkv`));

  // 关掉找新链接：等着点头的不留
  updateShareFollow(s.id, { pending: [{ code: "x", password: "", url: "u", title: "t", relation: "same-sharer", ownerId: "", files: [], total: 1, at: now }] });
  assert.deepEqual(updateFollow(s.id, { find: "off" }).pending, []);
});

test("找新链接：关着、没配资源搜索都不搜；名字里拿不出片名的说一声；搜索出错按出错退避；填了关键词就用它", async () => {
  const s = await subscribe({ intervalMinutes: 60, name: "swabc123xyz", watchPath: "" });
  searchHits = [hit("new")];
  now += 2 * HOUR;
  await tickFollows();
  assert.deepEqual(searched, [], "没配资源搜索");

  writeAppSetting("pansou", PANSOU);
  now += 2 * HOUR;
  await tickFollows();
  assert.deepEqual(searched, [], "找新链接关着（建的时候没配资源搜索）");

  // 打开找新链接：尽快找一次，哪怕同一次保存里还带着检查间隔（编辑弹框总是带着）
  assert.equal(updateFollow(s.id, { find: "auto", intervalMinutes: 60 }).nextCheckAt, now);
  await tickFollows();
  assert.deepEqual(searched, [], "名字就是分享码，拿不出片名");
  let f = getShareFollow(s.id)!;
  assert.equal(f.status, "idle");
  assert.match(f.lastError, /填上搜索关键词/);

  updateFollow(s.id, { keyword: "凡人修仙传" });
  searchError = new Error("连不上 PanSou");
  now += 2 * HOUR;
  await tickFollows();
  assert.deepEqual(searched, ["凡人修仙传"]);
  f = getShareFollow(s.id)!;
  assert.equal(f.status, "error");
  assert.match(f.lastError, /资源搜索出错：连不上 PanSou/);
  assert.equal(f.errorStreak, 1);
  assert.equal(f.nextCheckAt, now + 2 * HOUR, "出错按间隔翻倍退避");

  searchError = null;
  now += 3 * HOUR;
  await tickFollows();
  f = getShareFollow(s.id)!;
  assert.equal(f.status, "idle");
  assert.equal(f.lastError, "");
  assert.equal(f.links[0].code, "new");
});

test("找新链接：每轮最多看 5 条；打不开的记成失效 / 要提取码；账号出了问题这一轮到此为止、不记结论", async () => {
  writeAppSetting("pansou", PANSOU);
  const s = await subscribe({ intervalMinutes: 60 });
  for (let i = 1; i <= 7; i++) drive.share!.define(`c${i}`, { title: `别的剧 ${i}`, ownerId: "u-x" }).addFile(`/别的剧 EP0${i}.mkv`);
  drive.share!.define("pw", { title: "凡人修仙传", password: "9999", ownerId: "u-zrk" }).addFile("/凡人修仙传 EP09.mkv");
  searchHits = [...Array.from({ length: 7 }, (_, i) => hit(`c${i + 1}`)), hit("ghost"), hit("pw", { url: "https://fake.share/115/pw?pwd=0000" })];
  now += 2 * HOUR;
  await tickFollows();
  assert.equal(getShareFollow(s.id)!.examined.length, 5);
  now += 2 * HOUR;
  await tickFollows();
  const verdicts = new Map(getShareFollow(s.id)!.examined.map((x) => [x.code, x.verdict]));
  assert.equal(verdicts.size, 9);
  assert.equal(verdicts.get("c7"), "unrelated");
  assert.equal(verdicts.get("ghost"), "gone");
  assert.equal(verdicts.get("pw"), "locked");

  // 账号出问题：不把候选记成失效
  searchHits = [hit("new")];
  drive.failWith = new Error("登录超时，请重新登录");
  now += 2 * HOUR;
  await tickFollows();
  let f = getShareFollow(s.id)!;
  assert.equal(f.status, "error");
  assert.equal(f.examined.length, 9);
  assert.equal(events("account-alert").length, 1);
  drive.failWith = null;
  now += 3 * HOUR;
  await tickFollows();
  f = getShareFollow(s.id)!;
  assert.equal(f.links[0].code, "new", "账号好了之后照样续上");
});

test("找新链接（自动）：一轮里前一条没转存成、后一条成了，这一轮照样算出错——错误留在订阅上、按出错退避，没成的下一轮再续", async () => {
  writeAppSetting("pansou", PANSOU);
  const s = await subscribe({ intervalMinutes: 60 });
  const receive = drive.share!.receive.bind(drive.share!);
  // new（第 4、5 集）转存不成；one（第 6 集）成
  drive.share!.receive = async (session, items, to) => {
    if (items.some((i) => i.id === "F4")) throw new Error("网盘空间不足");
    return receive(session, items, to);
  };
  searchHits = [hit("new"), hit("one")];
  now += 2 * HOUR;
  await tickFollows();
  let f = getShareFollow(s.id)!;
  assert.ok(inDrive(`/tv/${SHOW}/Season 1/凡人修仙传 EP06.mkv`), "后一条照样续上");
  assert.deepEqual(f.links.map((l) => l.code), ["one", "old"], "没成的那条不算用过");
  assert.equal(f.status, "error", "后一条成了，不能把前一条的错误盖掉");
  assert.match(f.lastError, /网盘空间不足/);
  assert.equal(f.errorStreak, 1);
  assert.equal(f.nextCheckAt, now + 2 * HOUR, "按出错退避");

  // 网盘好了：下一轮把没成的续上，错误清掉
  drive.share!.receive = receive;
  now += 3 * HOUR;
  await tickFollows();
  f = getShareFollow(s.id)!;
  assert.ok(inDrive(`/tv/${SHOW}/Season 1/${ep(4)}`) && inDrive(`/tv/${SHOW}/Season 1/${ep(5)}`));
  assert.deepEqual([f.status, f.lastError, f.errorStreak], ["idle", "", 0]);
  assert.equal(f.links[0].code, "new");
});

test("找新链接（自动）：续的时候连着几轮都没转存成，一轮只算一次；到第三轮和别的订阅一样发失败通知，订阅不停", async () => {
  writeAppSetting("pansou", PANSOU);
  const s = await subscribe({ intervalMinutes: 60 });
  drive.share!.define("two", { title: "凡人修仙传 EP07.mkv", ownerId: "u-zrk" }).addFile("/凡人修仙传 EP07.mkv", { hash: "h-two" });
  drive.share!.receive = async () => {
    throw new Error("网盘空间不足");
  };
  // 一轮里两条都不成：连续失败还是只加一
  searchHits = [hit("one"), hit("two")];
  for (let round = 1; round <= FOLLOW.EXPIRE_STREAK; round++) {
    now = getShareFollow(s.id)!.nextCheckAt + 1;
    await tickFollows();
    const f = getShareFollow(s.id)!;
    assert.deepEqual([f.status, f.errorStreak], ["error", round], `第 ${round} 轮`);
    assert.equal(events("follow-failed").length, round >= FOLLOW.EXPIRE_STREAK ? 1 : 0, `第 ${round} 轮`);
  }
  const failed = events("follow-failed")[0];
  assert.ok(failed.type === "follow-failed" && failed.id === s.id && /网盘空间不足/.test(failed.detail));
  const f = getShareFollow(s.id)!;
  assert.equal(f.enabled, true, "转存不成是网盘的事，订阅不停");
  assert.deepEqual(f.links.map((l) => l.code), ["old"]);
});

test("找新链接（自动）：一条没转存成、接着账号出了问题，这一轮的连续失败也只加一", async () => {
  writeAppSetting("pansou", PANSOU);
  const s = await subscribe({ intervalMinutes: 60 });
  drive.share!.receive = async () => {
    drive.failWith = new Error("登录超时，请重新登录");
    throw new Error("网盘空间不足");
  };
  searchHits = [hit("one"), hit("new")];
  now += 2 * HOUR;
  await tickFollows();
  const f = getShareFollow(s.id)!;
  assert.deepEqual([f.status, f.errorStreak], ["error", 1]);
  assert.match(f.lastError, /登录超时/);
  assert.equal(events("account-alert").length, 1);
});

test("打开一个分享时的顺手判断：不知道分享者是谁的订阅，根下有它见过的目录（id）或文件（sha1）照样认得出；什么都不沾的不提", async () => {
  // 盯分享根的订阅：快照里有剧目录自己
  const s = await subscribe({ watchCid: "0", watchPath: "", subPath: "" });
  updateShareFollow(s.id, { sharerId: "-" });
  const share = drive.share!;
  // mirror：别的账号把见过的三集连同新的一集放在根下再分享（文件是同一批，sha1 不变；名字换了）
  const mirror = share.define("mirror", { title: "凡人修仙传 搬运", ownerId: "u-other" });
  for (let n = 1; n <= 3; n++) mirror.addFile(`/凡人修仙传.E0${n}.1080p.mkv`, { hash: `h${n}` });
  mirror.addFile("/凡人修仙传.E09.1080p.mkv", { hash: "m9" });
  const hits = async (code: string) => {
    const ref = share.parseLink(link(code))!;
    return continuedFollows(drive, ref, await share.list(await share.open(ref), "0")).map((c) => [c.id, c.relation, c.target]);
  };
  assert.deepEqual(await hits("new"), [[s.id, "same-folder", "tv"]]);
  assert.deepEqual(await hits("mirror"), [[s.id, "same-files", "tv"]]);
  assert.deepEqual(await hits("elsewhere"), [], "别人发的、文件也不重叠");
  assert.deepEqual(await hits("another"), []);
});

test("不知道分享者是谁的订阅（原链接没了）：同一个文件夹再分享，凭被盯目录的 id 认得出——打开分享时提示、按片名找时照样续上", async () => {
  writeAppSetting("pansou", PANSOU);
  const s = await subscribe({ intervalMinutes: 60 });
  updateShareFollow(s.id, { sharerId: "-" });
  const ref = drive.share!.parseLink(link("new"))!;
  const page = await drive.share!.list(await drive.share!.open(ref), "0");
  assert.deepEqual(continuedFollows(drive, ref, page).map((c) => [c.id, c.relation]), [[s.id, "same-folder"]]);

  searchHits = [hit("new")];
  now = getShareFollow(s.id)!.nextCheckAt + 1;
  await tickFollows();
  const f = getShareFollow(s.id)!;
  assert.deepEqual(f.links.map((l) => [l.code, l.relation, l.via]), [["new", "same-folder", "search"], ["old", "origin", "origin"]]);
  assert.deepEqual(f.examined, []);
  assert.ok(inDrive(`/tv/${SHOW}/Season 1/${ep(4)}`) && inDrive(`/tv/${SHOW}/Season 1/${ep(5)}`));
  assert.equal(f.sharerId, "u-zrk", "续上了，分享者也跟着认上");
});

test("找新链接（先问）：等人点头的攒满 10 条就先不找——不搜、不打开分享、不重复通知，候选一条不丢；处理掉几条再接着找，补满就停", async () => {
  writeAppSetting("pansou", PANSOU);
  const s = await subscribe({ intervalMinutes: 60 });
  updateFollow(s.id, { find: "ask" });
  // 同一个分享者一集发一条链接：第 6～20 集共 15 条，发布时间一条比一条新
  const codes: string[] = [];
  for (let n = 6; n <= 20; n++) {
    const name = `凡人修仙传 EP${String(n).padStart(2, "0")}.mkv`;
    drive.share!.define(`e${n}`, { title: name, ownerId: "u-zrk" }).addFile(`/${name}`, { hash: `x${n}` });
    codes.push(`e${n}`);
  }
  searchHits = codes.map((c, i) => hit(c, { title: `凡人修仙传 ${c}`, publishedAt: `2026-11-${String(i + 1).padStart(2, "0")}T00:00:00.000Z` }));
  const round = async () => {
    drive.share!.log.length = 0;
    now = getShareFollow(s.id)!.nextCheckAt + 1;
    await tickFollows();
    return getShareFollow(s.id)!;
  };
  const asked = () => events("follow-candidate").length;
  await round();
  let f = await round();
  const full = ["e15", "e14", "e13", "e12", "e11", "e20", "e19", "e18", "e17", "e16"];
  assert.deepEqual(f.pending.map((p) => p.code), full, "前两轮各看 5 条，最新发布的先看");
  assert.equal(asked(), 10);

  const searchedSoFar = searched.length;
  for (let i = 0; i < 3; i++) {
    f = await round();
    assert.deepEqual(listCalls(), [], "满了：不再打开分享");
  }
  assert.equal(asked(), 10, "满了：不重复通知");
  assert.equal(searched.length, searchedSoFar, "满了：也不搜");
  assert.deepEqual(f.pending.map((p) => p.code), full, "候选一条不丢、不轮换");
  assert.equal(f.status, "idle");
  assert.match(f.lastError, /10 条.*先不找/);
  assert.equal(f.examined.length, 0);

  // 拒掉 3 条：下一轮接着找，补满 10 条就停（剩下的两条下一轮再说）
  for (const c of ["e11", "e12", "e13"]) await resolvePending(s.id, c, "reject");
  f = await round();
  assert.deepEqual(f.pending.map((p) => p.code), ["e10", "e9", "e8", "e15", "e14", "e20", "e19", "e18", "e17", "e16"]);
  assert.equal(asked(), 13);
  assert.equal(listCalls().length, 3, "补满就停");
  assert.equal(f.lastError, "");

  // 接受 1 条：转存，腾出一个位置，下一轮补一条
  await resolvePending(s.id, "e20", "accept");
  assert.ok(inDrive(`/tv/${SHOW}/Season 1/凡人修仙传 EP20.mkv`));
  f = await round();
  assert.equal(f.pending.length, 10);
  assert.equal(f.pending[0].code, "e7");
  assert.equal(asked(), 14);
});

test("记成「别的来源」的结论跟着分享者走：人手动换到另一个分享者之后，那个人之前的链接重看一遍、有没存过的集就续上；别人的不重看", async () => {
  writeAppSetting("pansou", PANSOU);
  const s = await subscribe({ intervalMinutes: 60 });
  // B 一集发一条：第 4、5 集（之后还有第 6 集）；C 也发过一条
  for (const n of [4, 5, 6]) drive.share!.define(`b${n}`, { title: `凡人修仙传 EP0${n}.mkv`, ownerId: "u-b" }).addFile(`/凡人修仙传 EP0${n}.mkv`, { hash: `b${n}` });
  drive.share!.define("c9", { title: "凡人修仙传 EP09.mkv", ownerId: "u-c" }).addFile("/凡人修仙传 EP09.mkv", { hash: "c9" });
  const round = async () => {
    drive.share!.log.length = 0;
    now = getShareFollow(s.id)!.nextCheckAt + 1;
    await tickFollows();
    return getShareFollow(s.id)!;
  };
  searchHits = [hit("b4"), hit("b5"), hit("c9")];
  let f = await round();
  assert.deepEqual(
    f.examined.map((x) => [x.code, x.verdict, x.ownerId]).sort(),
    [
      ["b4", "other-source", "u-b"],
      ["b5", "other-source", "u-b"],
      ["c9", "other-source", "u-c"],
    ],
    "记下是谁发的",
  );

  // 人在追更页贴 B 的第 4 集、看过预览确认：分享者换成 B
  await applyRelink(s.id, link("b4"), { via: "manual" });
  f = getShareFollow(s.id)!;
  assert.equal(f.sharerId, "u-b");
  assert.deepEqual(f.examined.map((x) => x.code), ["c9"], "B 的那条结论作废，C 的留着");

  searchHits = [hit("b4"), hit("b5"), hit("c9"), hit("b6")];
  f = await round();
  assert.ok(inDrive(`/tv/${SHOW}/Season 1/凡人修仙传 EP05.mkv`), "之前记成别的来源的第 5 集续上了，不漏");
  assert.ok(inDrive(`/tv/${SHOW}/Season 1/凡人修仙传 EP06.mkv`));
  assert.deepEqual(f.links.filter((l) => l.via === "search").map((l) => [l.code, l.relation]).sort(), [["b5", "same-sharer"], ["b6", "same-sharer"]]);
  assert.equal(listCalls().length, 2, "只打开 B 的两条；C 的那条不重看");
  assert.deepEqual(f.examined.map((x) => x.code), ["c9"]);
});

test("原来不知道分享者是谁、后来补上了：因为不知道才记成别的来源的那几条也重看", async () => {
  writeAppSetting("pansou", PANSOU);
  const s = await subscribe({ intervalMinutes: 60 });
  updateShareFollow(s.id, { sharerId: "" });
  // 原链接一时打不开：分享者这一轮补不上
  const open = drive.share!.open.bind(drive.share!);
  drive.share!.open = async (ref) => {
    if (ref.code === "old") throw new Error("ETIMEDOUT");
    return open(ref);
  };
  searchHits = [hit("one")];
  now = getShareFollow(s.id)!.nextCheckAt + 1;
  await tickFollows();
  let f = getShareFollow(s.id)!;
  assert.equal(f.sharerId, "");
  assert.deepEqual(f.examined.map((x) => [x.code, x.verdict, x.ownerId]), [["one", "other-source", "u-zrk"]]);

  drive.share!.open = open;
  now = getShareFollow(s.id)!.nextCheckAt + 1;
  await tickFollows();
  f = getShareFollow(s.id)!;
  assert.equal(f.sharerId, "u-zrk");
  assert.ok(inDrive(`/tv/${SHOW}/Season 1/凡人修仙传 EP06.mkv`), "补上分享者的这一轮就重看、续上");
  assert.deepEqual(f.examined, []);
});

test("改了搜索关键词或订阅的名字：之前因为片名对不上记成「无关」的重看一遍；别的结论不动，没真改的不动", async () => {
  writeAppSetting("pansou", PANSOU);
  const s = await subscribe({ intervalMinutes: 60 });
  // 同一个分享者发的新一集，文件名写的是拼音名：订阅只知道中文名，对不上
  drive.share!.define("py6", { title: "Fanren Xiuxian Zhuan EP06.mkv", ownerId: "u-zrk" }).addFile("/Fanren Xiuxian Zhuan EP06.mkv", { hash: "py6" });
  searchHits = [hit("py6"), hit("elsewhere")];
  const round = async () => {
    drive.share!.log.length = 0;
    now = getShareFollow(s.id)!.nextCheckAt + 1;
    await tickFollows();
    return getShareFollow(s.id)!;
  };
  const f = await round();
  assert.deepEqual(f.examined.map((x) => [x.code, x.verdict]).sort(), [["elsewhere", "other-source"], ["py6", "unrelated"]]);

  // 没真改的不动
  updateFollow(s.id, { keyword: "", name: SHOW, intervalMinutes: 60 });
  assert.equal(getShareFollow(s.id)!.examined.length, 2);

  updateFollow(s.id, { keyword: "Fanren Xiuxian Zhuan" });
  assert.deepEqual(getShareFollow(s.id)!.examined.map((x) => x.code), ["elsewhere"], "无关的作废，别的来源的留着");
  await round();
  assert.deepEqual(searched.slice(-1), ["Fanren Xiuxian Zhuan"]);
  assert.ok(inDrive(`/tv/${SHOW}/Season 1/Fanren Xiuxian Zhuan EP06.mkv`), "关键词对上了，重看、续上");
  assert.deepEqual(listCalls(), ["list 0"], "别的来源的那条不重看");

  // 改名字也一样
  updateShareFollow(s.id, { examined: [{ code: "zz", verdict: "unrelated", at: now }, ...getShareFollow(s.id)!.examined] });
  updateFollow(s.id, { name: "凡人修仙传 第一季" });
  assert.deepEqual(getShareFollow(s.id)!.examined.map((x) => x.code), ["elsewhere"]);
});

test("被盯的目录里只多了新一季、别的都对不上号：凭这个目录自己的 id 认得出是同一个文件夹，新一季整个目录落在原处", async () => {
  const s = await subscribe();
  updateShareFollow(s.id, { sharerId: "-" });
  const t = drive.share!.define("s2", { title: SHOW, ownerId: "u-zrk" });
  t.addDir(`/${SHOW}`, { id: "SHOW" });
  t.addDir(`/${SHOW}/Season 2`, { id: "D2" });
  t.addFile(`/${SHOW}/Season 2/凡人修仙传 - S02E01.mkv`, { id: "G1", hash: "g1" });
  const p = await previewRelink(s.id, link("s2"));
  assert.equal(p.relation, "same-folder");
  assert.deepEqual(p.items.map((i) => [i.path, i.isDir]), [["Season 2", true]]);
  assert.deepEqual(p.targets, [`tv/${SHOW}`]);
});

test("订在单集分享上的订阅按片名找：只续上更新的那一集；同一个分享者更早的单集、以前发的整包记成「更早的」，不转存也不再看；人贴链接照样整份算", async () => {
  writeAppSetting("pansou", PANSOU);
  drive.tree.addDir(`/tv/${SHOW}`);
  // 订阅建在只装第 6 集的分享上（盯分享根）：订阅只见过这一集
  const s = await createFollow({ shareCode: "one", watchCid: "0", watchPath: "", scope: [""], taskId: "t1", subPath: SHOW, name: SHOW, intervalMinutes: 60 });
  assert.equal(s.find, "auto");
  drive.share!.define("seven", { title: "凡人修仙传 EP07.mkv", ownerId: "u-zrk" }).addFile("/凡人修仙传 EP07.mkv", { hash: "h-7" });
  drive.share!.define("five", { title: "凡人修仙传 EP05.mkv", ownerId: "u-zrk" }).addFile("/凡人修仙传 EP05.mkv", { hash: "h-5x" });
  // five 是更早的单集；new、old 是这个分享者以前发的整包（第 1～5 集、第 1～3 集）；seven 是新的一集
  searchHits = [hit("five"), hit("new"), hit("old"), hit("seven")];
  now = getShareFollow(s.id)!.nextCheckAt + 1;
  await tickFollows();
  let f = getShareFollow(s.id)!;
  assert.equal(drive.share!.calls.receive, 1, "只转存了一次");
  assert.ok(inDrive(`/tv/${SHOW}/凡人修仙传 EP07.mkv`));
  assert.ok(!inDrive(`/tv/${SHOW}/凡人修仙传 EP05.mkv`) && !inDrive(`/tv/${SHOW}/${ep(1)}`), "更早的一个都没存");
  assert.deepEqual(f.links.map((l) => [l.code, l.via, l.added]), [["seven", "search", 1], ["one", "origin", 0]]);
  assert.deepEqual(f.examined.map((x) => [x.code, x.verdict]).sort(), [["five", "older"], ["new", "older"], ["old", "older"]]);
  assert.equal(f.status, "idle");

  drive.share!.log.length = 0;
  now = getShareFollow(s.id)!.nextCheckAt + 1;
  await tickFollows();
  assert.deepEqual(listCalls(), [], "记下了，下一轮不再打开");
  assert.equal(drive.share!.calls.receive, 1);

  // 人自己贴更早的那条：照样算新的（想补哪一集是人的事）
  const p = await previewRelink(s.id, link("five"));
  assert.deepEqual([p.relation, p.total, p.skipped.older], ["same-sharer", 1, undefined]);
  f = getShareFollow(s.id)!;
  assert.equal(f.examined.length, 3, "预览不动订阅");
  const applied = await applyRelink(s.id, link("five"), { via: "manual" });
  assert.deepEqual(applied.preview.run?.added, ["凡人修仙传 EP05.mkv"]);
  assert.ok(inDrive(`/tv/${SHOW}/凡人修仙传 EP05.mkv`), "人确认过的，补上了");
});

test("不回头补对「先问我」也一样：订阅之前的不提；一条链接里新旧都有的只提新的，接受时转存的也只有这些，动态里说一句没补几个", async () => {
  writeAppSetting("pansou", PANSOU);
  drive.tree.addDir(`/tv/${SHOW}`);
  const s = await createFollow({ shareCode: "one", watchCid: "0", watchPath: "", scope: [""], taskId: "t1", subPath: SHOW, name: SHOW, intervalMinutes: 60 });
  updateFollow(s.id, { find: "ask" });
  drive.share!.define("five", { title: "凡人修仙传 EP05.mkv", ownerId: "u-zrk" }).addFile("/凡人修仙传 EP05.mkv", { hash: "h-5x" });
  const mix = drive.share!.define("mix", { title: "凡人修仙传 EP04.mkv等3个文件", ownerId: "u-zrk" });
  for (const n of [4, 7, 8]) mix.addFile(`/凡人修仙传 EP0${n}.mkv`, { hash: `h-m${n}` });
  searchHits = [hit("five"), hit("mix")];
  now = getShareFollow(s.id)!.nextCheckAt + 1;
  await tickFollows();
  let f = getShareFollow(s.id)!;
  assert.deepEqual(f.pending.map((p) => [p.code, p.total, p.files]), [["mix", 2, ["凡人修仙传 EP07.mkv", "凡人修仙传 EP08.mkv"]]]);
  assert.deepEqual(f.examined.map((x) => [x.code, x.verdict]), [["five", "older"]]);
  assert.equal(events("follow-candidate").length, 1);
  assert.equal(drive.share!.calls.receive, 0);

  const accepted = await resolvePending(s.id, "mix", "accept");
  assert.deepEqual(accepted.preview?.run?.added, ["凡人修仙传 EP07.mkv", "凡人修仙传 EP08.mkv"]);
  assert.match((accepted.preview?.run?.skipped ?? []).join("；"), /1 个订阅开始之前的集没有转存/);
  assert.ok(inDrive(`/tv/${SHOW}/凡人修仙传 EP07.mkv`) && inDrive(`/tv/${SHOW}/凡人修仙传 EP08.mkv`));
  assert.ok(!inDrive(`/tv/${SHOW}/凡人修仙传 EP04.mkv`));
  f = getShareFollow(s.id)!;
  assert.deepEqual([f.links[0].code, f.links[0].added], ["mix", 2]);
});

test("按片名找到的链接里没有新的视频（同一个文件夹更早的快照里多两张图）：不算新一期，不转存、不提；人贴这条链接照样能存", async () => {
  writeAppSetting("pansou", PANSOU);
  // 订在到第 5 集的那次分享上；art 是同一个文件夹更早的一次分享：只到第 3 集，剧目录下比现在多一张图
  const s = await subscribe({ shareCode: "new", intervalMinutes: 60 });
  const art = drive.share!.define("art", { title: SHOW, password: "1234", ownerId: "u-zrk" });
  showTree(art, 3);
  art.addFile(`/${SHOW}/fanart.jpg`, { id: "FA", hash: "h-fa" });
  searchHits = [hit("art")];
  now = getShareFollow(s.id)!.nextCheckAt + 1;
  await tickFollows();
  let f = getShareFollow(s.id)!;
  assert.equal(drive.share!.calls.receive, 0, "找到就续上的也不为两张图转存");
  assert.deepEqual(f.examined.map((x) => [x.code, x.verdict]), [["art", "nothing-new"]]);
  assert.deepEqual(events("follow-added"), []);

  // 「先问我」的也不提
  updateShareFollow(s.id, { examined: [] });
  updateFollow(s.id, { find: "ask" });
  now = getShareFollow(s.id)!.nextCheckAt + 1;
  await tickFollows();
  f = getShareFollow(s.id)!;
  assert.deepEqual([f.pending.length, events("follow-candidate").length], [0, 0]);

  const p = await previewRelink(s.id, link("art"));
  assert.deepEqual([p.relation, p.items.map((i) => i.path)], ["same-folder", ["fanart.jpg"]], "人贴的照旧：看得到、能存");
});

test("按片名找到的链接里新的是一整个目录（新一季）：里面有视频，照样续上", async () => {
  writeAppSetting("pansou", PANSOU);
  const s = await subscribe({ shareCode: "new", intervalMinutes: 60 });
  const s2 = drive.share!.define("s2", { title: SHOW, password: "1234", ownerId: "u-zrk" });
  showTree(s2, 5);
  s2.addDir(`/${SHOW}/Season 2`, { id: "D2" });
  s2.addFile(`/${SHOW}/Season 2/凡人修仙传 - S02E01.mkv`, { id: "G1", hash: "g1" });
  searchHits = [hit("s2")];
  now = getShareFollow(s.id)!.nextCheckAt + 1;
  await tickFollows();
  const f = getShareFollow(s.id)!;
  assert.ok(inDrive(`/tv/${SHOW}/Season 2/凡人修仙传 - S02E01.mkv`));
  assert.deepEqual([f.links[0].code, f.links[0].relation, f.links[0].via], ["s2", "same-folder", "search"]);
  assert.deepEqual(f.examined, []);
});

test("过了有效期的分享还列得出来、只是存不了：按片名找时记成失效，不提也不转存；人贴它直接说分享不可用；打开它不提示续追更", async () => {
  writeAppSetting("pansou", PANSOU);
  const s = await subscribe({ intervalMinutes: 60 });
  // dead：同一个分享者发的新一集，15 天有效期已经过了（真机 2026-11-29：115 照样让列目录，转存才回「链接已过期」）
  drive.share!.define("dead", { title: "凡人修仙传 EP09.mkv", ownerId: "u-zrk", forbidden: "链接已过期" }).addFile("/凡人修仙传 EP09.mkv", { hash: "h-dead" });
  const ref = drive.share!.parseLink(link("dead"))!;
  const page = await drive.share!.list(await drive.share!.open(ref), "0");
  assert.equal(page.forbidden, "链接已过期");
  assert.deepEqual(continuedFollows(drive, ref, page), [], "打开它不提示「这是追更的新一期」");

  // dead2：别人发的、也过期了。过期的一律记成失效，不再细分是谁发的
  drive.share!.define("dead2", { title: "凡人修仙传 EP09 4K.mkv", ownerId: "u-other", forbidden: "链接已过期" }).addFile("/凡人修仙传 EP09 4K.mkv", { hash: "h-dead2" });
  searchHits = [hit("dead"), hit("dead2")];
  now = getShareFollow(s.id)!.nextCheckAt + 1;
  await tickFollows();
  let f = getShareFollow(s.id)!;
  assert.equal(drive.share!.calls.receive, 0, "不去转存");
  assert.deepEqual(f.examined.map((x) => [x.code, x.verdict]).sort(), [["dead", "gone"], ["dead2", "gone"]]);
  assert.deepEqual([f.status, f.lastError, f.errorStreak], ["idle", "", 0], "不算出错");

  // 「先问我」的也不提
  updateShareFollow(s.id, { examined: [] });
  updateFollow(s.id, { find: "ask" });
  now = getShareFollow(s.id)!.nextCheckAt + 1;
  await tickFollows();
  f = getShareFollow(s.id)!;
  assert.deepEqual([f.pending.length, events("follow-candidate").length, f.examined.map((x) => x.verdict)], [0, 0, ["gone", "gone"]]);

  // 人贴这条链接：预览和转存都直接说分享不可用
  for (const run of [() => previewRelink(s.id, link("dead")), () => applyRelink(s.id, link("dead"), { via: "manual" })]) {
    await assert.rejects(run(), (e: HttpError) => e.extra?.code === "SHARE_GONE" && /链接已过期/.test(e.message));
  }
  assert.equal(drive.share!.calls.receive, 0);
});

test("等人点头的候选过了有效期：下一轮自己收起、记成失效，不占着位置；点接受时才发现过期的，说分享不可用并把它收起", async () => {
  writeAppSetting("pansou", PANSOU);
  const s = await subscribe({ intervalMinutes: 60 });
  updateFollow(s.id, { find: "ask" });
  // soon：两天后到期；late：没写有效期，后来被取消了
  drive.share!.define("soon", { title: "凡人修仙传 EP09.mkv", ownerId: "u-zrk", expiresAt: T0 + 2 * DAY }).addFile("/凡人修仙传 EP09.mkv", { hash: "h-soon" });
  drive.share!.define("late", { title: "凡人修仙传 EP10.mkv", ownerId: "u-zrk" }).addFile("/凡人修仙传 EP10.mkv", { hash: "h-late" });
  searchHits = [hit("soon"), hit("late")];
  now = getShareFollow(s.id)!.nextCheckAt + 1;
  await tickFollows();
  let f = getShareFollow(s.id)!;
  assert.deepEqual(f.pending.map((p) => [p.code, p.expiresAt]).sort(), [["late", undefined], ["soon", T0 + 2 * DAY]]);

  // 三天后：soon 过期了，这一轮不用打开它就收起
  now = T0 + 3 * DAY;
  drive.share!.log.length = 0;
  await tickFollows();
  f = getShareFollow(s.id)!;
  assert.deepEqual(f.pending.map((p) => p.code), ["late"]);
  assert.deepEqual(f.examined.map((x) => [x.code, x.verdict]), [["soon", "gone"]]);
  assert.deepEqual(listCalls(), [], "靠记下的到期时间，不多打请求");

  // late 在人点接受之前失效了（列得出来、存不了）
  drive.share!.shares.get("late")!.forbidden = "链接已过期";
  await assert.rejects(resolvePending(s.id, "late", "accept"), (e: HttpError) => e.extra?.code === "SHARE_GONE");
  f = getShareFollow(s.id)!;
  assert.deepEqual(f.pending, [], "过期的候选收起了");
  assert.deepEqual(f.examined.map((x) => [x.code, x.verdict]).sort(), [["late", "gone"], ["soon", "gone"]]);
  assert.equal(drive.share!.calls.receive, 0);

  // 提取码被改了的不一样：分享还在，候选留着（人可以带着新提取码贴链接）
  drive.share!.define("recode", { title: "凡人修仙传 EP11.mkv", ownerId: "u-zrk", password: "1111" }).addFile("/凡人修仙传 EP11.mkv", { hash: "h-recode" });
  searchHits = [hit("recode")];
  now = getShareFollow(s.id)!.nextCheckAt + 1;
  await tickFollows();
  assert.deepEqual(getShareFollow(s.id)!.pending.map((p) => p.code), ["recode"]);
  drive.share!.shares.get("recode")!.password = "2222";
  await assert.rejects(resolvePending(s.id, "recode", "accept"), (e: HttpError) => e.extra?.code === "SHARE_GONE" && e.extra?.reason === "password");
  assert.deepEqual(getShareFollow(s.id)!.pending.map((p) => p.code), ["recode"], "提取码不对的不收");
});

test("找新链接（自动）：一轮续了好几条链接，回给「立即找一次」的是这一轮合起来的——新增几个、生成几个 strm 都是总数，不是最后一条的", async () => {
  writeAppSetting("pansou", PANSOU);
  const s = await subscribe({ intervalMinutes: 60 });
  // 同一个文件夹再分享的那条（第 4、5 集），加上同一个分享者一集一条的第 6、7 集
  drive.share!.define("seven", { title: "凡人修仙传 EP07.mkv", ownerId: "u-zrk" }).addFile("/凡人修仙传 EP07.mkv", { hash: "h-seven" });
  searchHits = [hit("new"), hit("one"), hit("seven")];
  const r = await checkFollow(s.id);
  const f = getShareFollow(s.id)!;
  assert.deepEqual(f.links.map((l) => [l.code, l.added]), [["seven", 1], ["one", 1], ["new", 2], ["old", 0]], "三条都续上了");
  assert.equal(r.run?.added.length, 4, "第 4、5、6、7 集");
  assert.equal(r.run?.generated, 4);
  assert.equal(r.run?.error, undefined);
  // 动态里还是一条链接一条，各记各的
  assert.deepEqual(f.recent.map((x) => x.added.length), [1, 1, 2]);
});

test("找新链接（自动）：一轮里一条没转存成、一条成了，回的结果里两样都有——成了几个、哪条为什么没成；先后换过来也一样", async () => {
  writeAppSetting("pansou", PANSOU);
  for (const order of [["new", "one"], ["one", "new"]]) {
    await __test_resetFollows();
    seed();
    fs.rmSync(LOCAL, { recursive: true, force: true });
    const receive = drive.share!.receive.bind(drive.share!);
    // new（第 4、5 集）转存不成；one（第 6 集）成
    drive.share!.receive = async (session, items, to) => {
      if (items.some((i) => i.id === "F4")) throw new Error("网盘空间不足");
      return receive(session, items, to);
    };
    const s = await subscribe({ intervalMinutes: 60 });
    searchHits = order.map((code) => hit(code));
    const r = await checkFollow(s.id);
    assert.equal(r.run?.added.length, 1, `成了的那一条（${order.join(" → ")}）`);
    assert.equal(r.run?.generated, 1);
    assert.match(r.run?.error ?? "", /网盘空间不足/, `没成的那条也在（${order.join(" → ")}）`);
    assert.equal(r.follow.status, "error");
  }
});

test("几条一起到期：轮到之前被暂停的不再检查；停服务时正等搜索结果的马上放手，后面的不再往下走", async () => {
  writeAppSetting("pansou", PANSOU);
  const a = await subscribe({ intervalMinutes: 60, name: "凡人修仙传" });
  const b = await subscribe({ shareCode: "another", watchCid: "0", watchPath: "", subPath: "牧神记", name: "牧神记", intervalMinutes: 60 });
  now += 2 * HOUR;
  onSearch = () => void updateFollow(b.id, { enabled: false });
  await tickFollows();
  assert.deepEqual(searched, ["凡人修仙传"], "第二条轮到之前暂停了");

  updateFollow(b.id, { enabled: true });
  // 恢复订阅会把真的后台循环也叫起来，它自己会跑一轮：停掉，只看手动调的这一轮
  await stopFollowWatcher();
  now += 2 * HOUR;
  searched = [];
  const ac = new AbortController();
  onSearch = (_keyword, signal) => new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
  const tick = tickFollows(ac.signal).then(() => "停了");
  while (searched.length === 0) await new Promise((r) => setTimeout(r, 5));
  ac.abort();
  assert.equal(await Promise.race([tick, new Promise((r) => setTimeout(() => r("还挂着"), 1000))]), "停了");
  assert.equal(searched.length, 1);
  const first = [a, b].map((f) => getShareFollow(f.id)!).find((f) => f.name === searched[0])!;
  assert.deepEqual([first.status, first.errorStreak, first.lastError], ["idle", 0, ""], "停服务不算出错");
  assert.ok(first.nextCheckAt <= now, "重启后照样到期");
});

