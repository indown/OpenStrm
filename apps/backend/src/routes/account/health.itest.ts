/**
 * 账户接口上的账号状态：列表带 health、全站轮询的只读接口、换凭据 / 删账号清掉、「检测」（假网盘的正常 / 登录失效 / 风控 / 连不上，
 * 115 网页版 cookie 不碰网盘就报）。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/routes/account/health.itest.ts
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import type { AccountHealth, AccountInfo, AccountOpenlist } from "@openstrm/shared";
import { registerErrorHandling } from "../../plugins/error-handler.js";
import { authPlugin } from "../../plugins/auth.js";
import accountRoute from "./index.js";
import { DEFAULT_AUTH } from "../../db/defaults.js";
import { KEY } from "../../db/keys.js";
import { writeAuthPassword } from "../../db/repositories/auth.js";
import { getAccount, listAccounts, replaceAccounts, updateAccount } from "../../db/repositories/accounts.js";
import { deleteKv } from "../../db/repositories/life.js";
import { setDriveProviderFactory } from "../../services/drive/registry.js";
import { accountHealth, recordAccountIssue, resetAccountHealth } from "../../services/drive/account-health.js";
import { events } from "../../services/events.js";
import { FakeDrive } from "../../test/fake-drive.js";

let app: FastifyInstance;
let auth: Record<string, string>;
let baseline: AccountInfo[];
const drives = new Map<string, FakeDrive>();

const ACCOUNTS: AccountInfo[] = [
  { accountType: "115", name: "main", cookie: "UID=12_D1_123; CID=c; SEID=s" },
  { accountType: "quark", name: "qk", cookie: "kps=1; __puus=abcdef" },
  { accountType: "115", name: "web", cookie: "UID=12_A1_123; CID=c; SEID=s" },
];

before(async () => {
  baseline = listAccounts();
  await writeAuthPassword("account-health-itest-pw");
  setDriveProviderFactory((account) => {
    let d = drives.get(account.name);
    if (!d) {
      d = new FakeDrive(account.accountType as "115" | "quark", account);
      drives.set(account.name, d);
    }
    return d;
  });
  app = Fastify();
  registerErrorHandling(app);
  await app.register(authPlugin);
  await app.register(accountRoute);
  await app.ready();
  auth = { authorization: `Bearer ${await app.signJwt({ username: DEFAULT_AUTH.username })}` };
});

beforeEach(() => {
  replaceAccounts(ACCOUNTS);
  drives.clear();
  deleteKv(KEY.accountHealth);
  resetAccountHealth();
});

after(async () => {
  await app.close();
  setDriveProviderFactory(null);
  replaceAccounts(baseline);
  deleteKv(KEY.accountHealth);
  resetAccountHealth();
  await writeAuthPassword(DEFAULT_AUTH.password);
});

const call = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth, payload: payload as Record<string, unknown> | undefined });

const healthOf = async (name: string): Promise<AccountHealth> =>
  (await call("GET", "/api/account")).json().find((a: { name: string }) => a.name === name).health;

test("没登录 401", async () => {
  assert.equal((await app.inject({ method: "GET", url: "/api/account/health" })).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url: "/api/account/check", payload: { name: "main" } })).statusCode, 401);
});

test("GET /api/account 每项带 health；/api/account/health 只回有问题的账号、不带凭据；账号表里没有的不回", async () => {
  assert.deepEqual(await healthOf("main"), { status: "unknown", entries: [] });
  recordAccountIssue("main", "auth", "task", { message: "请重新登录", source: "/tv → tv" });
  recordAccountIssue("gone-account", "auth", "task", { message: "x" });

  const main = await healthOf("main");
  assert.equal(main.status, "auth");
  assert.equal(main.entries[0].source, "/tv → tv");

  const res = await call("GET", "/api/account/health");
  assert.equal(res.statusCode, 200);
  const body = res.json() as { accounts: Array<Record<string, unknown>> };
  assert.deepEqual(body.accounts.map((a) => a.name), ["main"]);
  assert.equal(body.accounts[0].accountType, "115");
  assert.ok(!("cookie" in body.accounts[0]), "全站轮询的接口不带凭据");
});

test("PUT：编辑表单把掩码原样交回不算换凭据；真换了 cookie 才清掉、发 account.credentials", async () => {
  const heard: string[] = [];
  const off = events.on("account.credentials", ({ name }) => heard.push(name));
  try {
    recordAccountIssue("main", "auth", "task", { message: "请重新登录" });
    const masked = (await call("GET", "/api/account")).json().find((a: { name: string }) => a.name === "main").cookie;
    assert.equal((await call("PUT", "/api/account", { name: "main", accountType: "115", cookie: masked })).statusCode, 200);
    assert.equal(accountHealth("main").status, "auth", "掩码原样交回：凭据没变，记录留着");
    assert.deepEqual(heard, []);

    assert.equal((await call("PUT", "/api/account", { name: "main", accountType: "115", cookie: "UID=12_D1_456; CID=c; SEID=s" })).statusCode, 200);
    assert.equal(accountHealth("main").status, "unknown");
    assert.deepEqual(heard, ["main"]);
  } finally {
    off();
  }
});

test("PUT 换了 OpenList 的密码：账号里存着的旧登录令牌一起作废（不然检测拿它照样「通过」）；掩码原样交回的不动", async () => {
  replaceAccounts([...ACCOUNTS, { accountType: "openlist", name: "ol", account: "u", password: "p", url: "http://127.0.0.1:1" }]);
  updateAccount("ol", { token: "tok-old", expiresAt: 9_999_999_999 });
  const masked = (await call("GET", "/api/account")).json().find((a: { name: string }) => a.name === "ol");
  assert.equal((await call("PUT", "/api/account", { name: "ol", accountType: "openlist", account: "u", password: masked.password, url: "http://127.0.0.1:1" })).statusCode, 200);
  assert.equal((getAccount("ol") as AccountOpenlist).token, "tok-old", "掩码原样交回：凭据没变，令牌留着");

  assert.equal((await call("PUT", "/api/account", { name: "ol", accountType: "openlist", account: "u", password: "p2", url: "http://127.0.0.1:1" })).statusCode, 200);
  const after = getAccount("ol") as AccountOpenlist;
  assert.deepEqual([after.password, after.token, after.expiresAt], ["p2", "", 0]);
});

test("DELETE 清掉；同名重建的账号不背旧记录", async () => {
  recordAccountIssue("qk", "auth", "monitor", { message: "require login" });
  assert.equal((await call("DELETE", "/api/account?name=qk")).statusCode, 200);
  assert.equal(accountHealth("qk").status, "unknown");

  recordAccountIssue("qk", "auth", "task", { message: "删之前在跑的那一轮" });
  assert.equal((await call("POST", "/api/account", { accountType: "quark", name: "qk", cookie: "kps=2; __puus=x" })).statusCode, 201);
  assert.equal(accountHealth("qk").status, "unknown");
});

test("检测：网盘正常 → ok，之前各处的记录全清掉", async () => {
  recordAccountIssue("main", "auth", "task", { message: "请重新登录" });
  recordAccountIssue("main", "blocked", "follow", { message: "405" });
  const res = await call("POST", "/api/account/check", { name: "main" });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.ok, true);
  assert.equal(body.health.status, "ok");
  assert.equal(body.health.okArea, "check");
  assert.equal(drives.get("main")?.calls.listDir, 1, "没实现 probe 的列一下根目录");
});

test("检测：登录失效 → auth 记在「检测」；风控 → blocked；原话带回给界面", async () => {
  const failing = (index: number, err: Error) => {
    const account = ACCOUNTS[index];
    const d = new FakeDrive(account.accountType as "115" | "quark", account);
    d.failWith = err;
    drives.set(account.name, d);
  };
  failing(0, new Error("登录超时，请重新登录"));
  const auth1 = (await call("POST", "/api/account/check", { name: "main" })).json();
  assert.deepEqual([auth1.ok, auth1.issue, auth1.message], [false, "auth", "登录超时，请重新登录"]);
  assert.deepEqual(auth1.health.entries.map((e: { area: string }) => e.area), ["check"]);

  failing(1, new Error("blocked by 405"));
  const blocked = (await call("POST", "/api/account/check", { name: "qk" })).json();
  assert.deepEqual([blocked.ok, blocked.issue, blocked.health.status], [false, "blocked", "blocked"]);
});

test("检测：连不上不是账号的问题 → issue null，不记；原来记着的也不动", async () => {
  recordAccountIssue("qk", "auth", "task", { message: "require login" });
  const d = new FakeDrive("quark", ACCOUNTS[1]);
  d.failWith = new Error("connect ECONNREFUSED 127.0.0.1:1");
  drives.set("qk", d);
  const body = (await call("POST", "/api/account/check", { name: "qk" })).json();
  assert.deepEqual([body.ok, body.issue, body.message], [false, null, "connect ECONNREFUSED 127.0.0.1:1"]);
  assert.deepEqual(body.health.entries.map((e: { area: string }) => e.area), ["task"]);
});

test("检测：115 网页版 cookie 不碰网盘就报 auth（它列得了目录、跑不了任务，探一下只会「通过」）", async () => {
  const d = new FakeDrive("115", ACCOUNTS[2]);
  drives.set("web", d);
  const body = (await call("POST", "/api/account/check", { name: "web" })).json();
  assert.equal(body.ok, false);
  assert.equal(body.issue, "auth");
  assert.match(body.message, /网页版/);
  assert.equal(d.calls.listDir, 0);
});

test("检测：账号不存在 404；没给名字 400", async () => {
  assert.equal((await call("POST", "/api/account/check", { name: "nobody" })).statusCode, 404);
  assert.equal((await call("POST", "/api/account/check", {})).statusCode, 400);
});
