/**
 * 新装的第一次设管理密码：没有默认口令，设之前登不上，只有第一个人设得上，设完就是登录状态；
 * 老库不受影响；忘了密码的重设命令只换密码。
 *
 * 用例有先后：test/setup.ts 给每个文件一个刚建好的库，正好就是「新装的」。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/routes/auth/setup.itest.ts
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import Fastify, { type FastifyInstance } from "fastify";
import { db } from "../../db/client.js";
import { DEFAULT_AUTH } from "../../db/defaults.js";
import { isSetupPending, isUsingDefaultPassword } from "../../db/repositories/auth.js";
import { readKv } from "../../db/repositories/life.js";
import { settings } from "../../db/schema.js";
import { authPlugin } from "../../plugins/auth.js";
import { registerErrorHandling } from "../../plugins/error-handler.js";
import { loginThrottle } from "../../services/login-throttle.js";
import loginRoute from "./login.js";
import setupRoute from "./setup.js";

let app: FastifyInstance;
before(async () => {
  app = Fastify();
  registerErrorHandling(app);
  await app.register(authPlugin);
  await app.register(loginRoute);
  await app.register(setupRoute);
  app.get("/api/_probe", { preHandler: [app.authenticate] }, async () => ({ ok: true }));
  await app.ready();
});
after(() => app.close());

const pending = async () => (await app.inject({ method: "GET", url: "/api/auth/setup" })).json();
const setup = (password: string) => app.inject({ method: "POST", url: "/api/auth/setup", payload: { password } });
const login = (password: string) => app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "admin", password } });
const probe = (token: string) => app.inject({ method: "GET", url: "/api/_probe", headers: { authorization: `Bearer ${token}` } });

test("新库：等着设密码，没有能用的默认口令，也不算「还在用默认口令」；引导是打开的", async () => {
  assert.deepEqual(await pending(), { pending: true, username: "admin" });
  assert.equal(isUsingDefaultPassword(), false);
  for (const guess of [DEFAULT_AUTH.password, ""]) {
    const res = await login(guess);
    assert.equal(res.statusCode, 403);
    assert.equal(res.json().code, "SETUP_REQUIRED");
  }
  assert.deepEqual(readKv("setup.state"), { guide: "open" });
});

test("太短的不收，还是等着设", async () => {
  const res = await setup("1234567");
  assert.equal(res.statusCode, 400);
  assert.match(res.json().message, /至少 8 位/);
  assert.equal(isSetupPending(), true);
});

test("两个人同时设：只有一个设得上，拿到的令牌直接能用；另一个的密码登不上", async () => {
  const [a, b] = await Promise.all([setup("first-password"), setup("second-password")]);
  const codes = [a.statusCode, b.statusCode].sort();
  assert.deepEqual(codes, [201, 409]);
  const [won, lost] = a.statusCode === 201 ? ["first-password", "second-password"] : ["second-password", "first-password"];
  assert.equal((await probe((a.statusCode === 201 ? a : b).json().token)).statusCode, 200);
  const ok = await login(won!);
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().mustChangePassword, false);
  assert.equal((await login(lost!)).statusCode, 401);
});

test("设过以后这个接口就没用了：不能拿它改密码", async () => {
  assert.deepEqual(await pending(), { pending: false, username: "admin" });
  const res = await setup("another-password");
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().code, "SETUP_DONE");
});

test("老库没有这个标记：算设过", () => {
  db.delete(settings).where(eq(settings.key, "auth.setupPending")).run();
  assert.equal(isSetupPending(), false);
});

test("忘了密码：命令换一个随机的打出来，旧密码和旧会话作废，别的设置不动", async () => {
  loginThrottle.reset?.();
  const script = path.resolve(fileURLToPath(import.meta.url), "../../../reset-password.ts");
  const before = readKv("setup.state");
  const r = spawnSync(process.execPath, ["--import", "tsx", script], { encoding: "utf8", env: { ...process.env, LOG_LEVEL: "silent" } });
  assert.equal(r.status, 0, r.stderr);
  const password = /密码\s+(\S{16})\n/.exec(r.stdout)?.[1];
  assert.ok(password, r.stdout);
  const res = await login(password);
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().mustChangePassword, false, "随机的不算默认口令，不强制改");
  assert.equal((await login("first-password")).statusCode + (await login("second-password")).statusCode, 802);
  assert.deepEqual(readKv("setup.state"), before);
});
