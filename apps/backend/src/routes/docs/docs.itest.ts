/**
 * 帮助文档的接口：要登录才读得到（令牌也不行），篇名只认规矩的写法，读不到别的文件；文档目录能换。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/routes/docs/docs.itest.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import type { AppSettings } from "@openstrm/shared";
import { DEFAULT_AUTH } from "../../db/defaults.js";
import { createApiToken, deleteAllApiTokens } from "../../db/repositories/api-tokens.js";
import { writeAuthPassword } from "../../db/repositories/auth.js";
import { patchAppSettings, readAppSettings, replaceAppSettings } from "../../db/repositories/settings.js";
import { DOCS_DIR } from "../../paths.js";
import { authPlugin } from "../../plugins/auth.js";
import { registerErrorHandling } from "../../plugins/error-handler.js";
import docsRoute from "./index.js";

let app: FastifyInstance;
let session: Record<string, string>;
let baseline: AppSettings;
let elsewhere: string;
const apps: FastifyInstance[] = [];

async function build(dir?: string): Promise<FastifyInstance> {
  const built = Fastify();
  registerErrorHandling(built);
  await built.register(authPlugin);
  await built.register(docsRoute, dir ? { dir } : {});
  await built.ready();
  apps.push(built);
  return built;
}

before(async () => {
  baseline = readAppSettings();
  await writeAuthPassword("docs-itest-pw");
  app = await build();
  session = { authorization: `Bearer ${await app.signJwt({ username: DEFAULT_AUTH.username })}` };
  // 文档目录外面放一个文件：下面看篇名能不能把它带出来
  elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "openstrm-docs-"));
  fs.mkdirSync(path.join(elsewhere, "docs"));
  fs.writeFileSync(path.join(elsewhere, "docs", "only-here.md"), "# 只在这里\n\n换了目录才有的一篇\n");
  fs.writeFileSync(path.join(elsewhere, "outside.md"), "# 目录外面的\n");
});

after(async () => {
  for (const built of apps) await built.close();
  fs.rmSync(elsewhere, { recursive: true, force: true });
  deleteAllApiTokens();
  replaceAppSettings(baseline);
  await writeAuthPassword(DEFAULT_AUTH.password);
});

const get = (slug: string, headers: Record<string, string> = session, on = app) => on.inject({ method: "GET", url: `/api/docs/${slug}`, headers });

test("没登录读不到：一个字都不回，只有 401", async () => {
  const strangers: Record<string, string>[] = [{}, { authorization: "Bearer not-a-token" }];
  for (const headers of strangers) {
    const res = await get("install", headers);
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().code, "UNAUTHORIZED");
    assert.doesNotMatch(res.body, /compose|升级/);
  }
});

test("登录以后每一篇都读得到，就是仓库 docs/ 里那份原文", async () => {
  const files = fs.readdirSync(DOCS_DIR).filter((f) => f.endsWith(".md"));
  assert.ok(files.length >= 8, `docs/ 下只有 ${files.length} 篇`);
  for (const file of files) {
    const slug = file.slice(0, -3);
    const res = await get(slug);
    assert.equal(res.statusCode, 200, slug);
    assert.deepEqual(res.json(), { slug, markdown: fs.readFileSync(path.join(DOCS_DIR, file), "utf8") });
  }
});

test("没有的篇是 404", async () => {
  const res = await get("no-such-doc");
  assert.equal(res.statusCode, 404);
  assert.equal(res.json().code, "NOT_FOUND");
});

test("篇名只认小写字母、数字、连字符：带路径、带后缀、大写的都是 400，读不到别的文件", async () => {
  const outside = await build(path.join(elsewhere, "docs"));
  for (const slug of ["..%2Foutside", "%2E%2E%2Foutside", "..%5Coutside", "only-here.md", "only-here%00", "Only-Here", "-only-here", "only_here", "a".repeat(65), "%E5%AE%89%E8%A3%85"]) {
    const res = await get(slug, session, outside);
    assert.equal(res.statusCode, 400, slug);
    assert.equal(res.json().code, "VALIDATION", slug);
    assert.doesNotMatch(res.body, /目录外面的|只在这里/, slug);
  }
  // 路径里真带了斜杠的根本到不了这个路由
  for (const url of ["/api/docs/../outside", "/api/docs/only-here/x", "/api/docs/"]) {
    const res = await outside.inject({ method: "GET", url, headers: session });
    assert.ok([400, 404].includes(res.statusCode), `${url} → ${res.statusCode}`);
    assert.doesNotMatch(res.body, /目录外面的|只在这里/, url);
  }
});

test("文档目录能换（镜像里是 DOCS_DIR 指的那个）：读的是那个目录里的；目录不在就都是 404", async () => {
  const moved = await build(path.join(elsewhere, "docs"));
  const res = await get("only-here", session, moved);
  assert.equal(res.statusCode, 200);
  assert.match(res.json().markdown, /换了目录才有的一篇/);
  assert.equal((await get("install", session, moved)).statusCode, 404);

  const missing = await build(path.join(elsewhere, "nowhere"));
  assert.equal((await get("install", session, missing)).statusCode, 404);
});

test("令牌读不了：文档接口不对智能体开放", async () => {
  patchAppSettings({ agent: { enabled: true } });
  const { token } = createApiToken({ name: "读文档", scopes: ["read", "run", "write", "danger"], toolsets: ["sync", "transfer"], expiresAt: null });
  const res = await get("install", { authorization: `Bearer ${token}` });
  assert.equal(res.statusCode, 403);
  assert.equal(res.json().code, "TOKEN_NOT_ALLOWED");
});
