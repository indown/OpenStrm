/**
 * 元数据双向同步整条链路（.claude/plans/meta-sync.md）：同步判定 → 本地删 / 下载覆盖 → 后台上传 → 监控两条规矩。
 * 网盘用 115 式的 FakeDrive（同名并存、上传把扩展名改成小写），直链由本地假服务回内容。
 * 用例按顺序推进同一份状态（首轮 → 再跑 → 改写 → 网盘换新 …），不能乱序。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/services/meta-sync/meta-sync.itest.ts
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { AccountInfo, TaskDefinition } from "@openstrm/shared";
import { listAccounts, replaceAccounts } from "../../db/repositories/accounts.js";
import { listMetaSyncState, readGoneStrm, readMassDeletePending, writeMassDeletePending } from "../../db/repositories/meta-sync.js";
import { insertRun, updateRun } from "../../db/repositories/organize.js";
import { readAppSettings, replaceAppSettings } from "../../db/repositories/settings.js";
import { listTasks, replaceTasks, updateTask } from "../../db/repositories/tasks.js";
import { DATA_DIR } from "../../paths.js";
import { FakeDrive } from "../../test/fake-drive.js";
import { NFC, NFD, onFoldingDisk } from "../../test/spelling.js";
import { setDriveProviderFactory } from "../drive/registry.js";
import { accountHealth, clearAccountHealth } from "../drive/account-health.js";
import { RemoteDirNotFoundError, type ChangeEvent } from "../drive/types.js";
import { handleCreate, handleRemove, handleRename, type LifeContext } from "../life/handlers.js";
import { isTaskRunning } from "../task/registry.js";
import { startTask } from "../task/runner.js";
import { createTaskExecution, getTaskExecution, getTaskHistory, patchMetaUpload } from "../task-history.js";
import { MASS_DELETE_CONFIRM_MS, MASS_DELETE_MIN, type MetaUpload } from "./decide.js";
import {
  __test_checkOrganizeWaits,
  __test_pausedForOrganize,
  resetMetaUploads,
  resumeInterruptedMetaUploads,
  shutdownMetaUploads,
  stopMetaUploads,
  submitMetaUploads,
  waitMetaUploads,
} from "./uploader.js";

const TASK = "meta-itest";
const ORIGIN = "/lib/Show";
const LOCAL = path.join(DATA_DIR, "meta-itest", "Show");
const account: AccountInfo = { accountType: "115", name: "m115", cookie: "c" };
/** 现网数据里任务的 originPath 不带前导 /（strm 内容按原样拼） */
const task: TaskDefinition = { id: TASK, account: "m115", accountType: "115", originPath: "lib/Show", targetPath: "meta-itest/Show", extraFilesMode: "sync", removeExtraFiles: true };

const OLD = Date.now() - 30 * 86_400_000;
const sha1 = (s: string) => createHash("sha1").update(s).digest("hex").toUpperCase();

/** 网盘上每个路径的内容（直链回它；同名并存时放最新那份的） */
const cloudContent = new Map<string, string>();
const server = http.createServer((req, res) => {
  const p = decodeURIComponent((req.url ?? "").replace(/^\/dl/, ""));
  const body = cloudContent.get(p);
  if (body === undefined) {
    res.writeHead(404);
    return res.end("gone");
  }
  res.writeHead(200, { "content-type": "application/octet-stream" });
  res.end(body);
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

let drive: FakeDrive;
let baseline: { tasks: TaskDefinition[]; accounts: AccountInfo[]; settings: ReturnType<typeof readAppSettings> };

function cloudFile(rel: string, content: string, contentAt = OLD) {
  const abs = `${ORIGIN}/${rel}`;
  cloudContent.set(abs, content);
  return drive.tree.addFile(abs, { size: Buffer.byteLength(content), hash: sha1(content), contentAt });
}
/** 网盘上换一份新的（新 id）：别的设备传了新版本、或者转存进来的 */
function cloudReplace(rel: string, content: string, contentAt: number) {
  drive.tree.remove(`${ORIGIN}/${rel}`);
  return cloudFile(rel, content, contentAt);
}
function writeLocal(rel: string, content: string, mtimeMs = Date.now() - 10 * 60_000): void {
  const full = path.join(LOCAL, ...rel.split("/"));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  fs.utimesSync(full, mtimeMs / 1000, mtimeMs / 1000);
}
/** 把本地文件的修改时间往回拨，免得被「刚改过」跳过 */
function ageLocal(rel: string, mtimeMs = Date.now() - 10 * 60_000): void {
  const full = path.join(LOCAL, ...rel.split("/"));
  fs.utimesSync(full, mtimeMs / 1000, mtimeMs / 1000);
}
const localExists = (rel: string) => fs.existsSync(path.join(LOCAL, ...rel.split("/")));
const readLocal = (rel: string) => fs.readFileSync(path.join(LOCAL, ...rel.split("/")), "utf8");
const cloudAt = (rel: string) => drive.tree.allAt(`${ORIGIN}/${rel}`);

/** 跑一轮同步，等下载和后台上传都做完 */
async function sync() {
  const r = await startTask(TASK);
  for (let i = 0; i < 500 && isTaskRunning(TASK); i++) await sleep(20);
  await waitMetaUploads(TASK);
  return r;
}
const latestExec = () => getTaskExecution(getTaskHistory(TASK)[0].id)!;
const uploadLogs = (exec = latestExec()) => exec.logs.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.kind === "upload");

before(() => {
  baseline = { tasks: listTasks(), accounts: listAccounts(), settings: readAppSettings() };
  drive = new FakeDrive("115", account, { linkBase: base });
  setDriveProviderFactory((a) => (a.name === "m115" ? drive : null));
  replaceAccounts([account]);
  replaceTasks([task]);
  replaceAppSettings({ ...baseline.settings, strmExtensions: [".mkv"], downloadExtensions: [".nfo", ".jpg", ".srt"] });
  fs.rmSync(path.join(DATA_DIR, "meta-itest"), { recursive: true, force: true });

  cloudFile("S1/ep1.mkv", "video");
  cloudFile("S1/ep1.nfo", "cloud-ep1");
  writeLocal("S1/ep1-thumb.jpg", "thumb");
  writeLocal("tvshow.nfo", "show");
  writeLocal("Gone/poster.jpg", "gone");
  writeLocal("S1/extrafanart/f1.jpg", "fan");
  writeLocal("S1/ep2.strm", "/lib/Show/S1/ep2.mkv");
  writeLocal("S1/ep2.nfo", "ep2 nfo");
  writeLocal("S1/Poster.JPG", "poster");
});

after(async () => {
  await resetMetaUploads();
  setDriveProviderFactory(null);
  replaceTasks(baseline.tasks);
  replaceAccounts(baseline.accounts);
  replaceAppSettings(baseline.settings);
  fs.rmSync(path.join(DATA_DIR, "meta-itest"), { recursive: true, force: true });
  await new Promise<void>((r) => server.close(() => r()));
});

test("首轮：网盘有的下载；本地有的传上去（附属目录先建、扩展名大写的传成小写）；父目录没了的、跟着已删视频的本地删", async () => {
  const r = await sync();
  assert.equal(r.status, 200, String(r.body.message));
  assert.equal(readLocal("S1/ep1.strm"), "/lib/Show/S1/ep1.mkv");
  assert.equal(readLocal("S1/ep1.nfo"), "cloud-ep1", "网盘有、本地没有 → 下载");
  for (const gone of ["Gone/poster.jpg", "S1/ep2.nfo", "S1/ep2.strm"]) assert.ok(!localExists(gone), `${gone} 应已删掉`);

  assert.equal(drive.calls.upload, 4);
  assert.equal(drive.calls.mkdir, 1, "extrafanart 建一次");
  assert.equal(cloudAt("S1/ep1-thumb.jpg")[0]?.hash, sha1("thumb"));
  assert.equal(cloudAt("tvshow.nfo")[0]?.hash, sha1("show"));
  assert.equal(cloudAt("S1/extrafanart/f1.jpg")[0]?.hash, sha1("fan"));
  assert.equal(cloudAt("S1/Poster.jpg")[0]?.hash, sha1("poster"), "115 把 Poster.JPG 存成 Poster.jpg（扩展名小写）");
  assert.equal(cloudAt("S1/Poster.JPG").length, 0);

  const exec = latestExec();
  assert.equal(exec.taskInfo.extraFilesMode, "sync");
  assert.deepEqual(
    { ...exec.summary.meta?.upload, reason: undefined },
    { planned: 4, uploaded: 4, replaced: 0, failed: 0, skipped: 0, state: "done", reason: undefined },
  );
  assert.equal(exec.summary.meta?.deletedLocal, 2);
  assert.equal(uploadLogs(exec).filter((l) => l.uploadAction === "upload").length, 4);

  const state = listMetaSyncState(TASK);
  assert.ok(state.has("S1/Poster.JPG"), "记录用本地的名字");
  assert.ok(state.has("S1/ep1.nfo"), "下载完也记一笔");
});

test("再跑一轮：两边一致，不再传、不在本地多下一份小写的、网盘上没有重复文件", async () => {
  const uploads = drive.calls.upload;
  drive.log.length = 0;
  const r = await sync();
  assert.equal(r.status, 200);
  assert.equal(r.body.message, "no files to download");
  assert.equal(drive.calls.upload, uploads);
  assert.deepEqual(fs.readdirSync(path.join(LOCAL, "S1")).filter((n) => n.toLowerCase() === "poster.jpg"), ["Poster.JPG"]);
  assert.equal(cloudAt("S1/Poster.jpg").length, 1);
});

test("Emby 改写了本地 nfo → 替换：先删网盘旧的（进回收站）再传新的，网盘上只剩一份", async () => {
  writeLocal("S1/ep1.nfo", "emby rewrite", Date.now() - 5 * 60_000);
  drive.log.length = 0;
  await sync();
  const removeAt = drive.log.indexOf("remove /lib/Show/S1/ep1.nfo");
  const uploadAt = drive.log.indexOf("upload /lib/Show/S1/ep1.nfo");
  assert.ok(removeAt >= 0 && uploadAt > removeAt, `先删后传：${drive.log.join(" | ")}`);
  assert.equal(cloudAt("S1/ep1.nfo").length, 1);
  assert.equal(cloudAt("S1/ep1.nfo")[0].hash, sha1("emby rewrite"));
  assert.equal(latestExec().summary.meta?.upload?.replaced, 1);
  assert.equal(uploadLogs().find((l) => l.filePath === "S1/ep1.nfo")?.uploadAction, "replace");
});

test("网盘上换了新版本（本地没动）→ 下载覆盖本地", async () => {
  cloudReplace("tvshow.nfo", "show v2 from cloud", Date.now());
  const uploads = drive.calls.upload;
  await sync();
  assert.equal(readLocal("tvshow.nfo"), "show v2 from cloud");
  assert.equal(drive.calls.upload, uploads, "不该反过来传");
  assert.equal(latestExec().summary.meta?.overwritten, 1);
});

test("网盘那份换了 id、上传时间却比本地旧（转存、还原进来的）→ 仍是网盘赢", async () => {
  cloudReplace("S1/ep1-thumb.jpg", "thumb v2 transferred", Date.UTC(2020, 0, 1));
  await sync();
  assert.equal(readLocal("S1/ep1-thumb.jpg"), "thumb v2 transferred");
});

test("网盘上同名有好几份、其中一份和本地一样 → 不动，另外几份也不清", async () => {
  drive.tree.addDuplicate(`${ORIGIN}/S1/extrafanart/f1.jpg`, { size: 3, hash: sha1("dup"), contentAt: Date.now() });
  const before = { uploads: drive.calls.upload, removes: drive.calls.remove };
  await sync();
  assert.equal(readLocal("S1/extrafanart/f1.jpg"), "fan");
  assert.equal(cloudAt("S1/extrafanart/f1.jpg").length, 2);
  assert.deepEqual({ uploads: drive.calls.upload, removes: drive.calls.remove }, before);
});

test("双向同步那一步失败（115 搜索报错）→ 白名单文件一个都不动，strm 照常", async () => {
  cloudFile("S1/ep3.mkv", "video3");
  cloudFile("S1/ep3.nfo", "ep3 cloud");
  writeLocal("S1/new-local.nfo", "local only");
  const original = drive.listMetaFiles;
  drive.listMetaFiles = async () => {
    throw new Error("search boom");
  };
  const uploads = drive.calls.upload;
  try {
    const r = await sync();
    assert.match(String(r.body.warning), /双向同步这一步没做成：search boom/);
  } finally {
    drive.listMetaFiles = original;
  }
  assert.ok(localExists("S1/ep3.strm"), "strm 照常");
  assert.ok(!localExists("S1/ep3.nfo"), "网盘有的元数据这一轮也不下");
  assert.ok(localExists("S1/new-local.nfo"), "本地多出来的元数据不删");
  assert.equal(drive.calls.upload, uploads);
  assert.equal(latestExec().summary.meta?.error, "search boom");
});

test("「删除」档行为不变：不调 listMetaFiles、不传；网盘上没有的本地文件照删，网盘有的照下", async () => {
  updateTask(TASK, { extraFilesMode: "delete" });
  const before = { meta: drive.calls.listMetaFiles, uploads: drive.calls.upload };
  try {
    await sync();
  } finally {
    updateTask(TASK, { extraFilesMode: "sync" });
  }
  assert.deepEqual({ meta: drive.calls.listMetaFiles, uploads: drive.calls.upload }, before);
  assert.ok(!localExists("S1/new-local.nfo"), "删除档：网盘上没有就删");
  assert.equal(readLocal("S1/ep3.nfo"), "ep3 cloud");
});

/* ------------------------------- 后台上传本身 ------------------------------- */

function execFor(): string {
  return createTaskExecution(TASK, { account: "m115", originPath: ORIGIN, targetPath: task.targetPath, extraFilesMode: "sync" }).id;
}
const up = (local: string, replace: Array<{ id: string; rel: string }> = [], mkdirs: string[] = []): MetaUpload => ({
  local,
  dir: local.includes("/") ? local.slice(0, local.lastIndexOf("/")) : "",
  name: local.slice(local.lastIndexOf("/") + 1),
  replace,
  mkdirs,
});

test("上传前重查：网盘上已经有同内容的就不传；网盘那份和算清单时看到的不一样了，交给下一轮", async () => {
  writeLocal("S1/same.srt", "same content");
  cloudFile("S1/same.srt", "same content");
  writeLocal("S1/changed.srt", "mine");
  cloudFile("S1/changed.srt", "someone else uploaded this");
  const executionId = execFor();
  const uploads = drive.calls.upload;
  submitMetaUploads({ task, executionId, uploads: [up("S1/same.srt"), up("S1/changed.srt", [{ id: "stale-id", rel: "S1/changed.srt" }])] });
  await waitMetaUploads(TASK);
  assert.equal(drive.calls.upload, uploads);
  const exec = getTaskExecution(executionId)!;
  assert.equal(exec.summary.meta?.upload?.skipped, 2);
  const msgs = uploadLogs(exec).map((l) => String(l.message));
  assert.ok(msgs.some((m) => m.includes("网盘上已经有同内容的")));
  assert.ok(msgs.some((m) => m.includes("网盘那边变了")));
});

test("账号问题（登录失效）→ 整个停下，后面的不再传；记进账号状态的元数据上传那一处，下次传成一个就清掉", async () => {
  clearAccountHealth("m115");
  writeLocal("S2/a.nfo", "a");
  writeLocal("S2/b.nfo", "b");
  cloudFile("S2/video.mkv", "v");
  drive.failWriteOn = (op) => (op === "upload" ? new Error("请重新登录 login") : null);
  const executionId = execFor();
  try {
    submitMetaUploads({ task, executionId, uploads: [up("S2/a.nfo"), up("S2/b.nfo")] });
    await waitMetaUploads(TASK);
  } finally {
    drive.failWriteOn = null;
  }
  const u = getTaskExecution(executionId)!.summary.meta?.upload;
  assert.equal(u?.state, "stopped");
  assert.match(String(u?.reason), /登录失效/);
  assert.equal(u?.uploaded, 0);
  const h = accountHealth("m115");
  assert.equal(h.status, "auth");
  assert.deepEqual(h.entries.map((e) => [e.area, e.source]), [["upload", "lib/Show → meta-itest/Show"]]);

  const again = execFor();
  submitMetaUploads({ task, executionId: again, uploads: [up("S2/a.nfo")] });
  await waitMetaUploads(TASK);
  assert.equal(getTaskExecution(again)!.summary.meta?.upload?.uploaded, 1);
  assert.equal(accountHealth("m115").status, "ok");
  clearAccountHealth("m115");
});

test("任务上有整理在跑 → 停下；整理结束后自动补跑一轮同步，剩下的传上去", async () => {
  insertRun({ id: "meta-itest-run", taskId: TASK, accountName: "m115", scopePath: "", scopePaths: [], mode: "review", trigger: "manual" });
  const executionId = execFor();
  submitMetaUploads({ task, executionId, uploads: [up("S2/a.nfo")] });
  await waitMetaUploads(TASK);
  const u = getTaskExecution(executionId)!.summary.meta?.upload;
  assert.equal(u?.state, "interrupted");
  assert.match(String(u?.reason), /整理结束后自动补跑/);
  assert.deepEqual(__test_pausedForOrganize(), [TASK]);

  await __test_checkOrganizeWaits();
  assert.deepEqual(__test_pausedForOrganize(), [TASK], "整理还没结束就接着等");

  updateRun("meta-itest-run", { status: "done" });
  ageLocal("S2/a.nfo");
  ageLocal("S2/b.nfo");
  await __test_checkOrganizeWaits();
  for (let i = 0; i < 500 && isTaskRunning(TASK); i++) await sleep(20);
  await waitMetaUploads(TASK);
  assert.deepEqual(__test_pausedForOrganize(), []);
  assert.equal(cloudAt("S2/a.nfo")[0]?.hash, sha1("a"), "补跑的那一轮传上去了");
  assert.equal(cloudAt("S2/b.nfo")[0]?.hash, sha1("b"));
});

test("等整理结束的这段时间里重启了：等着的名单只在内存里，靠执行记录认得出来、启动后照样补跑", async () => {
  insertRun({ id: "meta-itest-run2", taskId: TASK, accountName: "m115", scopePath: "", scopePaths: [], mode: "review", trigger: "manual" });
  submitMetaUploads({ task, executionId: execFor(), uploads: [up("S2/a.nfo")] });
  await waitMetaUploads(TASK);
  assert.deepEqual(__test_pausedForOrganize(), [TASK]);
  await resetMetaUploads();
  assert.deepEqual(__test_pausedForOrganize(), []);
  updateRun("meta-itest-run2", { status: "failed" });
  assert.deepEqual(resumeInterruptedMetaUploads(3_600_000), [TASK]);
  await resetMetaUploads();
});

test("停机：正在传的传完、剩下的记成中断；启动时找出没传完的任务准备补跑", async () => {
  writeLocal("S3/x.nfo", "x");
  writeLocal("S3/y.nfo", "y");
  writeLocal("S4/z.nfo", "z");
  cloudFile("S3/v.mkv", "v");
  cloudFile("S4/v.mkv", "v");
  drive.beforeCall = () => sleep(150);
  const executionId = execFor();
  try {
    submitMetaUploads({ task, executionId, uploads: [up("S3/x.nfo"), up("S3/y.nfo"), up("S4/z.nfo")] });
    await sleep(50);
    await shutdownMetaUploads(5000);
  } finally {
    drive.beforeCall = null;
  }
  const u = getTaskExecution(executionId)!.summary.meta?.upload;
  assert.equal(u?.state, "interrupted");
  assert.equal(cloudAt("S4/z.nfo").length, 0, "S4 那个目录还没开始，停机后不再开始");
  for (const rel of ["S3/x.nfo", "S3/y.nfo"]) {
    const n = cloudAt(rel).length;
    assert.ok(n <= 1, `${rel} 不会传出重复的`);
  }

  // 启动：最近一次记录还标着「中断」→ 这个任务要补跑（延迟设得很长，测试里不真跑）
  assert.deepEqual(resumeInterruptedMetaUploads(3_600_000), [TASK]);
  await resetMetaUploads();
});

test("一个目录里文件多：不等整个目录传完，攒够一批就把进度和逐个文件的日志写进执行记录（进程被硬杀时历史不至于停在 0）", async () => {
  cloudFile("S5/v.mkv", "v");
  const names = Array.from({ length: 25 }, (_, i) => `S5/f${String(i + 1).padStart(2, "0")}.nfo`);
  for (const rel of names) writeLocal(rel, rel);
  // 第 22 个上传起卡住：前 21 个传完时这个目录还没做完
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const uploadsBefore = drive.calls.upload;
  drive.beforeCall = () => (drive.calls.upload - uploadsBefore > 21 ? gate : Promise.resolve());
  const executionId = execFor();
  try {
    submitMetaUploads({ task, executionId, uploads: names.map((rel) => up(rel)) });
    const uploadedNow = () => getTaskExecution(executionId)!.summary.meta?.upload?.uploaded ?? 0;
    for (let i = 0; i < 250 && uploadedNow() < 20; i++) await sleep(20);
    const mid = getTaskExecution(executionId)!;
    assert.ok((mid.summary.meta?.upload?.uploaded ?? 0) >= 20, "目录还没传完，记录里已经有进度");
    assert.equal(mid.summary.meta?.upload?.state, "running");
    assert.ok(uploadLogs(mid).length >= 20, "逐个文件的日志也先写进去了");
  } finally {
    release();
    drive.beforeCall = null;
  }
  await waitMetaUploads(TASK);
  const done = getTaskExecution(executionId)!;
  assert.equal(done.summary.meta?.upload?.uploaded, 25);
  assert.equal(done.summary.meta?.upload?.state, "done");
  assert.equal(uploadLogs(done).length, 25, "日志不重复写");
});

test("整轮停了（目录没权限）：排了的上传不交给后台，执行记录写「停了」和原因，不会一直「上传中」、重启也不补跑", { skip: process.getuid?.() === 0 ? "root 不受权限限制" : false }, async () => {
  await sync();
  cloudFile("S6/v6.mkv", "v6");
  writeLocal("S6/poster6.jpg", "poster6");
  const dir = path.join(LOCAL, "S6");
  fs.chmodSync(dir, 0o555);
  try {
    await sync();
  } finally {
    fs.chmodSync(dir, 0o755);
  }
  const exec = latestExec();
  assert.equal(exec.status, "failed");
  assert.ok(exec.summary.stopped, "整轮停");
  const u = exec.summary.meta?.upload;
  assert.equal(u?.state, "stopped", JSON.stringify(u));
  assert.match(u?.reason ?? "", /整轮停了/);
  assert.equal(cloudAt("S6/poster6.jpg").length, 0, "没交给后台上传");
  assert.deepEqual(resumeInterruptedMetaUploads(3_600_000), [], "重启也不补跑");
  // 权限恢复后下一轮照常
  await sync();
  assert.equal(cloudAt("S6/poster6.jpg").length, 1);
});

test("上次的记录还标着「中断」、这一轮从现状算下来没有要传的：那条记成交给了之后的同步，重启不再补跑", async () => {
  await sync();
  const stale = execFor();
  patchMetaUpload(stale, { planned: 3, uploaded: 1, state: "interrupted", reason: "进程重启时还没传完，启动后会自动补跑一轮同步" });
  assert.deepEqual(resumeInterruptedMetaUploads(3_600_000), [TASK]);
  await sync();
  assert.equal(getTaskExecution(stale)!.summary.meta?.upload?.state, "handed-off");
  assert.deepEqual(resumeInterruptedMetaUploads(3_600_000), [], "之后重启不再补跑");
});

test("后台上传刚被停掉、还没退出时交来新清单：等它退了另起一个，新清单照传，新记录不沾上一个的停止原因", async () => {
  cloudFile("S7/v.mkv", "v");
  writeLocal("S7/a.nfo", "a7");
  writeLocal("S7/b.nfo", "b7");
  // 执行记录的 id 是「任务 id_毫秒」：同一毫秒建两条会撞主键
  const first = execFor();
  await sleep(2);
  const second = execFor();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  try {
    drive.beforeCall = () => gate;
    submitMetaUploads({ task, executionId: first, uploads: [up("S7/a.nfo")] });
    await sleep(30);
    stopMetaUploads(TASK, "任务的账号或目录改了");
    submitMetaUploads({ task, executionId: second, uploads: [up("S7/a.nfo"), up("S7/b.nfo")] });
  } finally {
    release();
    drive.beforeCall = null;
  }
  await waitMetaUploads(TASK);
  const u = getTaskExecution(second)!.summary.meta?.upload;
  assert.equal(u?.state, "done", JSON.stringify(u));
  assert.equal((u?.uploaded ?? 0) + (u?.skipped ?? 0), 2);
  assert.equal(cloudAt("S7/a.nfo").length, 1);
  assert.equal(cloudAt("S7/b.nfo").length, 1);
});

test("一轮要删的太多：第一次只提醒、记下时间，本地不动；过了 30 分钟再碰到还是这样，当网盘上真删了照删", async () => {
  await sync();
  // 本地白名单文件（.nfo / .jpg / .srt）现在有几个：要删的得超过一半、而且多于 MASS_DELETE_MIN
  const countLocalMeta = (dir: string): number =>
    fs.readdirSync(dir, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? countLocalMeta(path.join(dir, e.name)) : /\.(nfo|jpg|srt)$/i.test(e.name) ? 1 : 0), 0);
  const n = Math.max(MASS_DELETE_MIN + 1, countLocalMeta(LOCAL) + 1);
  // 网盘上没有 Gone2 这个目录：它下面的本地元数据都要删
  for (let i = 0; i < n; i++) writeLocal(`Gone2/p${String(i).padStart(2, "0")}.jpg`, `p${i}`);

  await sync();
  assert.match(latestExec().summary.meta?.warning ?? "", /30 分钟后的下一轮还是这样就照删/);
  assert.ok(localExists("Gone2/p00.jpg"), "第一次只提醒，本地不动");
  const first = readMassDeletePending(TASK);
  assert.equal(first?.count, n);

  // 不到 30 分钟再跑：还是只提醒，时间从第一次算、不往后推
  await sync();
  assert.ok(localExists("Gone2/p00.jpg"));
  assert.equal(readMassDeletePending(TASK)?.since, first!.since);

  // 过了 30 分钟（把记下的时间往回拨）：照删，记录里写明
  writeMassDeletePending(TASK, { since: Date.now() - MASS_DELETE_CONFIRM_MS - 60_000, count: n });
  await sync();
  const exec = latestExec();
  assert.ok(!localExists("Gone2/p00.jpg"), "过了 30 分钟还是这样：照删");
  assert.match(exec.summary.meta?.warning ?? "", /按网盘上真删了处理/);
  assert.equal(exec.summary.meta?.deletedLocal, n);
  assert.equal(exec.summary.meta?.skipped?.["mass-delete"], undefined, "照删了的那一轮不算跳过");
  assert.equal(readMassDeletePending(TASK), null, "删完清掉");
});

/* ------------------------------- 监控两条规矩 ------------------------------- */

const monitorCtx = (): LifeContext => ({
  provider: drive,
  tasks: [{ ...task, originPath: "lib/Show" }],
  settings: { strmExtensions: [".mkv"], downloadExtensions: [".nfo", ".jpg", ".srt"] },
  eventModes: new Set(["create", "move", "rename", "remove"]),
  log: () => {},
});
const ev = (o: Partial<ChangeEvent> & Pick<ChangeEvent, "kind" | "path">): ChangeEvent => ({ id: o.path, oldPath: null, isDir: false, nodeId: "n", at: 1, ...o });

test("监控：双向同步档里本地已有的（名字不分大小写）新增事件跳过；单个文件的删除不删本地", async () => {
  const ctx = monitorCtx();
  // 后台上传把本地 Cover.JPG 传上去，网盘上是 Cover.jpg，回来的新增事件不该再下一份
  writeLocal("M/Cover.JPG", "cover");
  writeLocal("M/movie.nfo", "movie");
  const created = await handleCreate(ctx, ev({ kind: "create", path: "/lib/Show/M/Cover.jpg" }));
  assert.equal(created.status, "skipped", created.detail);
  assert.match(created.detail, /本地已经有/);
  assert.deepEqual(fs.readdirSync(path.join(LOCAL, "M")).filter((n) => n.toLowerCase() === "cover.jpg"), ["Cover.JPG"]);

  const removed = await handleRemove(ctx, ev({ kind: "remove", path: "/lib/Show/M/movie.nfo" }));
  assert.equal(removed.status, "skipped", removed.detail);
  assert.match(removed.detail, /本地先留着.*片子也没了就一起删/, "视频也删了的那一集下一轮是删本地，不能说成「会再传上去」");
  assert.ok(localExists("M/movie.nfo"), "本地不删");

  // 别的档照旧：删除档的单文件删除事件删本地
  const deleteCtx = { ...ctx, tasks: [{ ...task, originPath: "lib/Show", extraFilesMode: "delete" as const }] };
  const r = await handleRemove(deleteCtx, ev({ kind: "remove", path: "/lib/Show/M/movie.nfo" }));
  assert.equal(r.status, "done", r.detail);
  assert.ok(!localExists("M/movie.nfo"));

  // 整个目录进来的新增事件（转存、复制）逐个展开时同一条规矩：本地已有的（不分大小写）不下，没有的照下
  cloudFile("F/Fanart.jpg", "cloud fanart");
  cloudFile("F/new.nfo", "cloud new");
  writeLocal("F/Fanart.JPG", "local fanart (emby)");
  const folderId = drive.tree.get("/lib/Show/F")!.id;
  const folder = await handleCreate(ctx, ev({ kind: "create", path: "/lib/Show/F", isDir: true, nodeId: folderId }));
  assert.equal(folder.status, "done", folder.detail);
  assert.deepEqual(fs.readdirSync(path.join(LOCAL, "F")).filter((n) => n.toLowerCase() === "fanart.jpg"), ["Fanart.JPG"], "不多下一份小写的");
  assert.equal(readLocal("F/Fanart.JPG"), "local fanart (emby)", "本地的没被盖掉");
  assert.equal(readLocal("F/new.nfo"), "cloud new", "本地没有的照下");
});

/* ------------------------------- 视频没了、strm 先被清掉的 ------------------------------- */

/** 网盘上删一个文件，监控跟着处理那条删除事件 */
async function cloudRemoveSeen(rel: string) {
  drive.tree.remove(`${ORIGIN}/${rel}`);
  return handleRemove(monitorCtx(), ev({ kind: "remove", path: `${ORIGIN}/${rel}` }));
}

test("监控开着，网盘上删了一集（连它的 nfo 一起删）：strm 先被监控清掉，下一轮照样认得出是孤儿——本地跟着删，不传回网盘（评审）", async () => {
  cloudFile("D/e1.mkv", "v1");
  cloudFile("D/e1.nfo", "n1");
  cloudFile("D/e2.mkv", "v2");
  writeLocal("D/e1-thumb.jpg", "t1");
  writeLocal("D/e2-thumb.jpg", "t2");
  await sync();
  assert.equal(cloudAt("D/e1-thumb.jpg").length, 1, "先两边都有");

  // 一集的三个文件都删；还有一份只在本地的字幕
  writeLocal("D/e1.zh.srt", "only local");
  await cloudRemoveSeen("D/e1.mkv");
  await cloudRemoveSeen("D/e1.nfo");
  await cloudRemoveSeen("D/e1-thumb.jpg");
  assert.ok(!localExists("D/e1.strm"), "strm 监控当场就清了");
  assert.ok(localExists("D/e1.nfo"), "单个元数据监控不删本地，等下一轮同步");

  const uploads = drive.calls.upload;
  await sync();
  assert.equal(drive.calls.upload, uploads, "删掉的那一集，附属文件不能又传回去");
  for (const rel of ["D/e1.nfo", "D/e1-thumb.jpg", "D/e1.zh.srt"]) {
    assert.ok(!localExists(rel), `${rel} 本地跟着删`);
    assert.equal(cloudAt(rel).length, 0, `${rel} 没回到网盘上`);
  }
  assert.ok(localExists("D/e2-thumb.jpg") && localExists("D/e2.strm"), "别的集不受影响");
  assert.deepEqual(readGoneStrm(TASK), [], "处理完了就不用再记");
});

test("监控开着，单个视频改了名：留在旧名字上的附属文件不当成新加的传上去（评审）", async () => {
  writeLocal("D/e2.zh.srt", "only local");
  drive.tree.move(`${ORIGIN}/D/e2.mkv`, `${ORIGIN}/D/e2 v2.mkv`);
  await handleRename(monitorCtx(), ev({ kind: "rename", path: `${ORIGIN}/D/e2 v2.mkv`, oldPath: `${ORIGIN}/D/e2.mkv` }));
  assert.ok(localExists("D/e2 v2.strm") && !localExists("D/e2.strm"));
  const uploads = drive.calls.upload;
  await sync();
  assert.equal(drive.calls.upload, uploads);
  assert.ok(!localExists("D/e2.zh.srt"));
  assert.equal(cloudAt("D/e2.zh.srt").length, 0);

  // 旧名字的缩略图两边都有，不动；这时候还得记着：哪天网盘上那张也删了，本地跟着删，不是又传回去
  assert.ok(localExists("D/e2-thumb.jpg"));
  assert.deepEqual(readGoneStrm(TASK), ["D/e2.strm"]);
  await cloudRemoveSeen("D/e2-thumb.jpg");
  await sync();
  assert.equal(drive.calls.upload, uploads);
  assert.ok(!localExists("D/e2-thumb.jpg"));
  assert.deepEqual(readGoneStrm(TASK), []);
});

test("双向同步那一步失败的一轮 strm 照清；下一轮好了，跟着它的元数据照样删本地、不上传（评审）", async () => {
  cloudFile("D/e3.mkv", "v3");
  await sync();
  writeLocal("D/e3.nfo", "only local");
  drive.tree.remove(`${ORIGIN}/D/e3.mkv`);
  const original = drive.listMetaFiles;
  drive.listMetaFiles = async () => {
    throw new Error("search boom");
  };
  try {
    await sync();
  } finally {
    drive.listMetaFiles = original;
  }
  assert.ok(!localExists("D/e3.strm") && localExists("D/e3.nfo"), "strm 照常清，元数据这一轮不动");
  const uploads = drive.calls.upload;
  await sync();
  assert.equal(drive.calls.upload, uploads);
  assert.ok(!localExists("D/e3.nfo"));
});

test("视频没了的那一轮，附属文件刚写出来、先跳过：记到下一轮再删，不会因为 strm 已经清了就传上去（评审）", async () => {
  cloudFile("D/e4.mkv", "v4");
  await sync();
  writeLocal("D/e4.nfo", "emby just wrote", Date.now());
  drive.tree.remove(`${ORIGIN}/D/e4.mkv`);
  const uploads = drive.calls.upload;
  await sync();
  assert.ok(!localExists("D/e4.strm") && localExists("D/e4.nfo"), "刚改过的先不动");
  ageLocal("D/e4.nfo");
  await sync();
  assert.equal(drive.calls.upload, uploads);
  assert.ok(!localExists("D/e4.nfo"));
  assert.deepEqual(readGoneStrm(TASK), []);
});

test("视频删了又回来（换版本）：附属文件留着、照常传，记的那一笔划掉；别的档不记（评审）", async () => {
  cloudFile("D/e5.mkv", "v5");
  await sync();
  writeLocal("D/e5.nfo", "only local");
  await cloudRemoveSeen("D/e5.mkv");
  assert.deepEqual(readGoneStrm(TASK), ["D/e5.strm"]);
  cloudFile("D/e5.mkv", "v5 better");
  await handleCreate(monitorCtx(), ev({ kind: "create", path: `${ORIGIN}/D/e5.mkv` }));
  await sync();
  assert.equal(cloudAt("D/e5.nfo").length, 1, "视频在，它的 nfo 照常传上去");
  assert.ok(localExists("D/e5.nfo"));
  assert.deepEqual(readGoneStrm(TASK), []);

  const deleteCtx = { ...monitorCtx(), tasks: [{ ...task, extraFilesMode: "delete" as const }] };
  await handleRemove(deleteCtx, ev({ kind: "remove", path: `${ORIGIN}/D/e5.mkv` }));
  assert.deepEqual(readGoneStrm(TASK), [], "只有双向同步档要记");
});

test("同步算完、还没轮到传，目录在网盘上被删了：按路径拿到的还是旧 id，列的时候才知道——算跳过，不往没了的目录里传（2026-12-16 真机）", async () => {
  cloudFile("Late/a.mkv", "late");
  await sync();
  writeLocal("Late/a.nfo", "late nfo");
  const uploads = drive.calls.upload;
  const original = drive.listDir;
  drive.listDir = async () => {
    throw new RemoteDirNotFoundError("id 1");
  };
  try {
    await sync();
  } finally {
    drive.listDir = original;
  }
  assert.equal(drive.calls.upload, uploads);
  const u = latestExec().summary.meta?.upload;
  assert.deepEqual([u?.uploaded, u?.skipped, u?.failed], [0, 1, 0], JSON.stringify(u));
  await sync();
  assert.equal(cloudAt("Late/a.nfo").length, 1, "目录其实还在的话，下一轮照常传上去");
});

test("本地目录和网盘只差 Unicode 写法、盘认作同一个（macOS，issue #14）：本地改过的 nfo 传上去，不被网盘旧版盖掉；只有本地有的传进网盘那个目录", async () => {
  await onFoldingDisk(async () => {
    cloudFile(`${NFD}/${NFD}.mkv`, "video");
    cloudFile(`${NFD}/${NFD}.nfo`, "cloud old");
    writeLocal(`${NFC}/${NFC}.strm`, `/lib/Show/${NFD}/${NFD}.mkv`);
    writeLocal(`${NFC}/${NFC}.nfo`, "local new");
    writeLocal(`${NFC}/poster.jpg`, "only local");
    const uploads = drive.calls.upload;
    await sync();
    assert.equal(readLocal(`${NFC}/${NFC}.nfo`), "local new");
    assert.deepEqual(cloudAt(`${NFD}/${NFD}.nfo`).map((n) => n.hash), [sha1("local new")]);
    assert.equal(cloudAt(`${NFD}/poster.jpg`).length, 1);
    assert.equal(drive.calls.upload - uploads, 2);
    assert.equal(drive.tree.get(`${ORIGIN}/${NFC}`), undefined, "不另建一个看着一样的目录");
    const after = drive.calls.upload;
    await sync();
    assert.equal(drive.calls.upload, after, "再跑一轮没有要传的");
    assert.equal(drive.tree.get(`${ORIGIN}/${NFC}`), undefined);
  });
});

test("监控：本地已经有只差 Unicode 写法的元数据，新增事件不再下一份", async () => {
  await onFoldingDisk(async () => {
    drive.tree.addDir(`${ORIGIN}/M14`);
    writeLocal(`M14/${NFC}.nfo`, "local");
    const r = await handleCreate(monitorCtx(), ev({ kind: "create", path: `${ORIGIN}/M14/${NFD}.nfo` }));
    assert.equal(r.status, "skipped", r.detail);
    assert.equal(readLocal(`M14/${NFC}.nfo`), "local");
  });
});

test("双向同步：网盘上两个看着一样的目录里各有一份同名 nfo、本地只放得下一份——不拿另一份盖掉它，也不来回传（评审）", async () => {
  const [one, two] = [`TW ${NFC}`, `TW ${NFD}`];
  /** 这两个目录里的下载、上传、删除；别的用例留在网盘上的不算 */
  const moved = (prefix: string) => drive.log.filter((l) => /^(downloadLink|upload|remove) /.test(l) && l.includes(prefix)).length;
  await onFoldingDisk(async () => {
    cloudFile(`${one}/a.mkv`, "a");
    cloudFile(`${one}/movie.nfo`, "one old");
    cloudFile(`${two}/b.mkv`, "b");
    cloudFile(`${two}/movie.nfo`, "two old");
    writeLocal(`${one}/movie.nfo`, "edited by emby");
    await sync();
    assert.equal(readLocal(`${one}/movie.nfo`), "edited by emby");
    assert.deepEqual(cloudAt(`${one}/movie.nfo`).map((n) => n.hash), [sha1("edited by emby")]);
    assert.deepEqual(cloudAt(`${two}/movie.nfo`).map((n) => n.hash), [sha1("two old")], "另一个目录里的那份不动");
    const before = moved("TW ");
    await sync();
    assert.equal(readLocal(`${one}/movie.nfo`), "edited by emby");
    assert.equal(moved("TW "), before);

    // 本地一份都还没有：只下一份，不会两个一起往一个文件里写
    cloudFile(`TX ${NFC}/a.mkv`, "a");
    cloudFile(`TX ${NFC}/movie.nfo`, "first");
    cloudFile(`TX ${NFD}/b.mkv`, "b");
    cloudFile(`TX ${NFD}/movie.nfo`, "second");
    await sync();
    assert.deepEqual((latestExec().summary.recentFailures ?? []).filter((x) => x.file.startsWith("TX ")), []);
    const dirs = fs.readdirSync(LOCAL).filter((n) => n.startsWith("TX "));
    assert.equal(dirs.length, 1);
    const kept = readLocal(`${dirs[0]}/movie.nfo`);
    assert.ok(["first", "second"].includes(kept), kept);
    assert.deepEqual(fs.readdirSync(path.join(LOCAL, dirs[0])).sort(), ["a.strm", "b.strm", "movie.nfo"]);
    const once = moved("TX ");
    assert.equal(once, 1);
    await sync();
    assert.equal(moved("TX "), once);
    assert.equal(readLocal(`${dirs[0]}/movie.nfo`), kept);
  });
});
