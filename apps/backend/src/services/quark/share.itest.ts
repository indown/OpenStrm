/**
 * 夸克分享客户端对着本地假服务跑：stoken 缓存、分享目录翻页（带 share_fid_token）、转存 + 任务轮询、各种失败。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/services/quark/share.itest.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import http from "node:http";
import type { AccountQuark } from "@openstrm/shared";
import { listAccounts, replaceAccounts } from "../../db/repositories/accounts.js";
import { resetThrottle } from "../throttle.js";
import { clearQuarkCaches, QuarkError, setQuarkApiBase } from "./client.js";
import {
  clearQuarkShareCaches,
  QuarkShareError,
  QuarkTaskError,
  quarkShareIncUpdate,
  quarkShareList,
  quarkShareSave,
  quarkShareToken,
  quarkWaitTask,
} from "./share.js";

type RawFile = { fid: string; file_name: string; dir: boolean; size?: number; updated_at?: number; share_fid_token: string };
const shareTree: Record<string, RawFile[]> = {
  "0": [
    { fid: "d-s1", file_name: "Season 1", dir: true, share_fid_token: "tok-d-s1" },
    { fid: "f-nfo", file_name: "show &amp; more.nfo", dir: false, size: 3, share_fid_token: "tok-f-nfo" },
  ],
  "d-s1": Array.from({ length: 120 }, (_, i) => ({ fid: `f-${i + 1}`, file_name: `E${i + 1}.mkv`, dir: false, size: 10, share_fid_token: `tok-f-${i + 1}` })),
};
const calls = { token: 0, detail: 0, save: 0, task: 0, inc: 0 };
let lastInc: Record<string, unknown> | null = null;
/** 分享者刷新分享：token 接口开始发新一代 stoken，旧的一律 41008 */
let stokenGeneration = 1;
/** /task 前几次回 500，模拟查进度抖动 */
let flakyTaskPolls = 0;
let saved: { fid_list: string[]; fid_token_list: string[]; to_pdir_fid: string; pwd_id: string; stoken: string } | null = null;

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  const json = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    if (url.pathname === "/share/sharepage/token") {
      calls.token++;
      if (body.pwd_id === "gone") return json(400, { status: 400, code: 41007, message: "share not exist" });
      // 真机（2026-11-27）：分享者取消了的分享，换 stoken 时回 HTTP 404 + 这一句
      if (body.pwd_id === "cancelled") return json(404, { status: 404, code: 41012, message: "好友已取消了分享" });
      if (body.pwd_id === "locked" && body.passcode !== "abcd") return json(400, { status: 400, code: 41010, message: "passcode error" });
      // 真机（2026-12-21）：发分享的人被封了，换 stoken 时回 HTTP 403 + 41031。是这条分享不能看，不是我们的账号被风控
      if (body.pwd_id === "banned") return json(403, { status: 403, code: 41031, message: "分享者用户封禁链接查看受限" });
      return json(200, { status: 200, code: 0, data: { stoken: `stk-${body.pwd_id}${stokenGeneration > 1 ? `-g${stokenGeneration}` : ""}`, title: "The &amp; Show" } });
    }
    if (url.pathname === "/share/sharepage/detail") {
      calls.detail++;
      const pwd = url.searchParams.get("pwd_id") ?? "";
      const expected = `stk-${pwd}${stokenGeneration > 1 ? `-g${stokenGeneration}` : ""}`;
      if (url.searchParams.get("stoken") !== expected) return json(400, { status: 400, code: 41008, message: "stoken invalid" });
      const all = shareTree[url.searchParams.get("pdir_fid") ?? "0"] ?? [];
      const page = Number(url.searchParams.get("_page") ?? 1);
      const size = Number(url.searchParams.get("_size") ?? 50);
      const slice = all.slice((page - 1) * size, page * size);
      // nototal：这个分享的接口不给 _total
      if (pwd === "nototal") return json(200, { status: 200, code: 0, data: { list: slice }, metadata: {} });
      return json(200, { status: 200, code: 0, data: { list: slice }, metadata: { _total: all.length } });
    }
    if (url.pathname === "/share/inc_update_list") {
      calls.inc++;
      lastInc = body;
      if (body.pwd_id === "quiet") return json(403, { status: 403, code: 41040, message: "分享没有更新" });
      if (body.pwd_id === "never") return json(403, { status: 403, code: 41043, message: "用户未转存过此分享" });
      if (body.pwd_id === "gone") return json(400, { status: 400, code: 41007, message: "share not exist" });
      if (body.pwd_id === "loggedout") return json(401, { status: 401, code: 31001, message: "require login [guest]" });
      // 真机：自己转存过的分享回 200，list 空就是没更新
      if (body.pwd_id === "saved") return json(200, { status: 200, code: 0, data: { finish: true, task_id: "t", share_inc_update: { list: [], total: 0 } } });
      if (body.pwd_id === "pending") return json(200, { status: 200, code: 0, data: { finish: false, task_id: "t" } });
      if (body.pwd_id === "odd") return json(200, { status: 200, code: 0, data: {} });
      return json(200, { status: 200, code: 0, data: { finish: true, share_inc_update: { list: [{ fid: "f-new" }], total: 1 } } });
    }
    if (url.pathname === "/share/sharepage/save") {
      calls.save++;
      saved = body as typeof saved;
      return json(200, { status: 200, code: 0, data: { task_id: body.to_pdir_fid === "full" ? "t-fail" : "t-ok" } });
    }
    if (url.pathname === "/task") {
      calls.task++;
      if (flakyTaskPolls > 0) {
        flakyTaskPolls--;
        return json(500, { status: 500, code: 15000, message: "inner error" });
      }
      const id = url.searchParams.get("task_id");
      const retry = Number(url.searchParams.get("retry_index") ?? 0);
      if (id === "t-fail") return json(200, { status: 200, code: 0, data: { status: 3, task_title: "空间不足" } });
      // 第一次还在跑，第二次完成
      if (retry === 0) return json(200, { status: 200, code: 0, data: { status: 1, task_title: "转存" } });
      return json(200, { status: 200, code: 0, data: { status: 2, task_title: "转存", save_as: { save_as_top_fids: ["n-1", "n-2"] } } });
    }
    res.writeHead(404);
    res.end();
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

const account: AccountQuark = { accountType: "quark", name: "qs-itest", cookie: "a=1" };
const baseline = listAccounts();

before(() => {
  setQuarkApiBase(base);
  replaceAccounts([{ ...account }]);
});

after(async () => {
  setQuarkApiBase(null);
  clearQuarkCaches();
  clearQuarkShareCaches();
  resetThrottle();
  replaceAccounts(baseline);
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

test("stoken 按 pwd_id + 提取码缓存；标题反转义", async () => {
  const a = await quarkShareToken(account, "abc", "");
  assert.equal(a.stoken, "stk-abc");
  assert.equal(a.title, "The & Show");
  await quarkShareToken(account, "abc", "");
  assert.equal(calls.token, 1, "第二次走缓存");
});

test("分享不存在 / 提取码错：QuarkShareError 带错误码", async () => {
  await assert.rejects(quarkShareToken(account, "gone", ""), (e: unknown) => e instanceof QuarkShareError && e.code === 41007 && /share not exist/.test(e.message));
  await assert.rejects(quarkShareToken(account, "locked", "xxxx"), (e: unknown) => e instanceof QuarkShareError && e.code === 41010);
  assert.equal((await quarkShareToken(account, "locked", "abcd")).stoken, "stk-locked");
});

test("分享者取消了分享（404 + 41012「好友已取消了分享」）：也是 QuarkShareError，追更靠它判失效", async () => {
  await assert.rejects(quarkShareToken(account, "cancelled", ""), (e: unknown) => e instanceof QuarkShareError && e.code === 41012 && /已取消了分享/.test(e.message));
});

test("发分享的人被封了（403 + 41031「分享者用户封禁链接查看受限」）：是这条分享打不开，不是账号被风控", async () => {
  await assert.rejects(quarkShareToken(account, "banned", ""), (e: unknown) => e instanceof QuarkShareError && e.code === 41031);
  const { QuarkProvider } = await import("../drive/providers/quark.js");
  const { accountIssueOf } = await import("../drive/errors.js");
  const provider = new QuarkProvider(account);
  const err = await provider.share!.open({ kind: "quark", code: "banned", password: "", url: "https://pan.quark.cn/s/banned" }).then(
    () => null,
    (e: unknown) => e,
  );
  assert.ok(err, "打不开");
  assert.equal(accountIssueOf(provider, err), "gone", "订阅、追更按这条分享失效处理，不记账号风控、不发告警");
});

test("列分享目录：翻页拼齐、目录标记、名字反转义、带 share_fid_token；stoken 不对是 QuarkShareError", async () => {
  const root = await quarkShareList(account, "abc", "stk-abc", "0", 1);
  assert.equal(root.total, 2);
  assert.deepEqual(root.list.map((f) => [f.name, f.isDir, f.token]), [["Season 1", true, "tok-d-s1"], ["show & more.nfo", false, "tok-f-nfo"]]);
  const p1 = await quarkShareList(account, "abc", "stk-abc", "d-s1", 1);
  const p3 = await quarkShareList(account, "abc", "stk-abc", "d-s1", 3);
  assert.equal(p1.total, 120);
  assert.equal(p1.list.length, 50);
  assert.equal(p3.list.length, 20);
  assert.equal(p3.list[19].fid, "f-120");
  await assert.rejects(quarkShareList(account, "abc", "bad", "0", 1), (e: unknown) => e instanceof QuarkShareError && e.code === 41008);
});

test("转存：fid 和 token 一一对应地提交，轮询到完成拿到顶层 fid；任务失败是 QuarkTaskError", async () => {
  const { taskId } = await quarkShareSave(account, { pwdId: "abc", stoken: "stk-abc", items: [{ id: "d-s1", token: "tok-d-s1" }, { id: "f-nfo", token: "tok-f-nfo" }], toPdirFid: "dst" });
  assert.equal(taskId, "t-ok");
  assert.deepEqual(saved, { fid_list: ["d-s1", "f-nfo"], fid_token_list: ["tok-d-s1", "tok-f-nfo"], to_pdir_fid: "dst", pwd_id: "abc", stoken: "stk-abc", pdir_fid: "0", scene: "link" } as unknown);
  const done = await quarkWaitTask(account, taskId);
  assert.equal(done.status, 2);
  assert.deepEqual(done.topIds, ["n-1", "n-2"]);
  assert.ok(calls.task >= 2, "第一次还在跑，轮询到第二次才完成");

  const failing = await quarkShareSave(account, { pwdId: "abc", stoken: "stk-abc", items: [{ id: "f-1", token: "tok-f-1" }], toPdirFid: "full" });
  await assert.rejects(quarkWaitTask(account, failing.taskId), (e: unknown) => e instanceof QuarkTaskError && /空间不足/.test(e.message));
});

test("追更信号 inc_update_list：转存过且 list 空 / 41040 是 none，list 非空是 some；没转存过、没算完、结构不认识都是 unknown；分享没了是 QuarkShareError，登录态问题仍是 QuarkError", async () => {
  assert.equal(await quarkShareIncUpdate(account, "saved", "stk-saved"), "none");
  assert.deepEqual(lastInc, { pwd_id: "saved", stoken: "stk-saved", page: 1, page_size: 50 });
  assert.equal(await quarkShareIncUpdate(account, "quiet", "stk-quiet"), "none");
  assert.equal(await quarkShareIncUpdate(account, "fresh", "stk-fresh"), "some");
  assert.equal(await quarkShareIncUpdate(account, "never", "stk-never"), "unknown");
  assert.equal(await quarkShareIncUpdate(account, "pending", "stk-pending"), "unknown");
  assert.equal(await quarkShareIncUpdate(account, "odd", "stk-odd"), "unknown");
  await assert.rejects(quarkShareIncUpdate(account, "gone", "x"), QuarkShareError);
  await assert.rejects(quarkShareIncUpdate(account, "loggedout", "x"), (e: unknown) => e instanceof QuarkError && !(e instanceof QuarkShareError));
  assert.equal(calls.inc, 8);
});

test("stoken 失效（41008）：丢掉缓存重新换一个再试一次，新 stoken 写回会话", async () => {
  const { QuarkProvider } = await import("../drive/providers/quark.js");
  const provider = new QuarkProvider(account);
  const share = provider.share!;
  clearQuarkShareCaches();
  stokenGeneration = 1;
  const session = await share.open(share.parseLink("https://pan.quark.cn/s/abc123def456")!);
  assert.equal(session.token, "stk-abc123def456");
  const before = calls.token;
  // 分享者刷新了分享：旧 stoken 全部 41008
  stokenGeneration = 2;
  try {
    const page = await share.list(session, "0");
    assert.equal(page.entries.length, 2);
    assert.equal(session.token, "stk-abc123def456-g2", "新 stoken 写回会话");
    assert.equal(calls.token, before + 1, "只重新换了一次");
    await share.list(session, "0");
    assert.equal(calls.token, before + 1, "后面的调用直接用会话里的新 stoken");
  } finally {
    stokenGeneration = 1;
    clearQuarkShareCaches();
  }
});

test("转存：给了所在目录的，在这次会话里把那一层重新列一遍换新 token（记下来的 token 跟着 stoken 过期）", async () => {
  const { QuarkProvider } = await import("../drive/providers/quark.js");
  const share = new QuarkProvider(account).share!;
  clearQuarkShareCaches();
  const session = await share.open(share.parseLink("https://pan.quark.cn/s/abc123def456")!);
  const before = calls.detail;
  await share.receive(
    session,
    [
      { id: "f-2", token: "stale-f-2", parentId: "d-s1" },
      { id: "d-s1", token: "stale-d-s1", parentId: "0" },
      { id: "f-nfo", token: "kept-f-nfo" },
    ],
    "dst",
  );
  assert.deepEqual(saved?.fid_token_list, ["tok-f-2", "tok-d-s1", "tok-f-nfo"], "给了目录的换成这次列出来的；列到了的都用新的");
  assert.ok(calls.detail > before, "重新列了那两层");
  // 这一批一层都不用列：带来的照用，不多发请求
  const quiet = calls.detail;
  await share.receive(session, [{ id: "f-nfo", token: "kept-f-nfo" }], "dst");
  assert.deepEqual(saved?.fid_token_list, ["kept-f-nfo"]);
  assert.equal(calls.detail, quiet);
  // 没带 token、也没给目录的老数据：按分享根补
  await share.receive(session, [{ id: "d-s1" }], "dst");
  assert.deepEqual(saved?.fid_token_list, ["tok-d-s1"]);
  // 给了目录、那一层里却没有它（上传者删了）：退回带来的 token，交给夸克去判
  await share.receive(session, [{ id: "f-gone", token: "stale-gone", parentId: "d-s1" }], "dst");
  assert.deepEqual(saved?.fid_token_list, ["stale-gone"]);
  clearQuarkShareCaches();
});

test("查转存进度抖动：前两次 500 不算失败，接着轮询到完成", async () => {
  flakyTaskPolls = 2;
  const before = calls.task;
  const done = await quarkWaitTask(account, "t-ok", { timeoutMs: 10_000 });
  assert.equal(done.status, 2);
  assert.ok(calls.task - before >= 3, `500、500、然后才拿到结果，至少 3 次：${calls.task - before}`);
  assert.equal(flakyTaskPolls, 0, "两次抖动都吃掉了");
});

test("分享接口不给 _total：页满就继续翻，半页收尾", async () => {
  const { QuarkProvider } = await import("../drive/providers/quark.js");
  shareTree["nt-dir"] = Array.from({ length: 100 }, (_, i) => ({ fid: `nt-${i + 1}`, file_name: `N${i + 1}.mkv`, dir: false, size: 1, share_fid_token: `tok-nt-${i + 1}` }));
  const share = new QuarkProvider(account).share!;
  const session = await share.open(share.parseLink("https://pan.quark.cn/s/nototal")!);
  const p1 = await share.list(session, "nt-dir");
  assert.equal(p1.entries.length, 50);
  assert.equal(p1.total, undefined);
  assert.equal(p1.next, "2", "页满了，接着翻");
  const p2 = await share.list(session, "nt-dir", p1.next);
  assert.equal(p2.entries.length, 50);
  assert.equal(p2.next, "3", "还是满页，再翻一次才知道完了");
  const p3 = await share.list(session, "nt-dir", p2.next);
  assert.equal(p3.entries.length, 0);
  assert.equal(p3.next, undefined);
});

test("分享列表有 _total 但这页是满的：照样翻下一页，下一页空了才收尾", async () => {
  const { QuarkProvider } = await import("../drive/providers/quark.js");
  shareTree["exact"] = Array.from({ length: 50 }, (_, i) => ({ fid: `ex-${i + 1}`, file_name: `X${i + 1}.mkv`, dir: false, size: 1, share_fid_token: `tok-ex-${i + 1}` }));
  const share = new QuarkProvider(account).share!;
  const session = await share.open(share.parseLink("https://pan.quark.cn/s/abc123def456")!);
  const p1 = await share.list(session, "exact");
  assert.equal(p1.entries.length, 50);
  assert.equal(p1.total, 50);
  assert.equal(p1.next, "2", "_total 说完了，但页是满的，再确认一页");
  const p2 = await share.list(session, "exact", p1.next);
  assert.equal(p2.entries.length, 0);
  assert.equal(p2.next, undefined);
});
