/**
 * 115 网页端上传（cloud-115/upload.ts）对着本地假服务走一遍：要凭证 → 传对象存储。
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/services/cloud-115/upload.itest.ts
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Cloud115ApiError } from "./client.js";
import { isLandedUnknown, setUploadApiBase, Upload115Error, uploadFile115 } from "./upload.js";

interface Hit {
  path: string;
  cookie: string | undefined;
  body: string;
}

let server: http.Server;
let base = "";
let hits: Hit[] = [];
/** 要凭证那一步回什么；null 用默认 */
let initResponse: Record<string, unknown> | null = null;
/** 对象存储那一步：status + 原样的响应体；null 用默认的成功回调 */
let ossResponse: { status: number; body: string } | null = null;
/** 对象存储那一步收完请求直接断开连接 */
let ossDestroy = false;
let tmp = "";

before(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("latin1");
      hits.push({ path: req.url ?? "", cookie: req.headers.cookie, body });
      if (req.url === "/3.0/sampleinitupload.php") {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify(
            initResponse ?? { host: `${base}/oss`, object: "obj/key", accessid: "AKID", policy: "POLICY", signature: "SIG", callback: "CB", expire: 1 },
          ),
        );
        return;
      }
      if (req.url === "/oss") {
        if (ossDestroy) {
          req.socket.destroy();
          return;
        }
        if (ossResponse) {
          res.statusCode = ossResponse.status;
          res.end(ossResponse.body);
          return;
        }
        // 115 的 file_id 超过 JS 安全整数，回调里是裸数字
        res.setHeader("content-type", "application/json");
        res.end(
          '{"state":true,"message":"","code":0,"data":{"file_id":3581930075500578273,"file_name":"poster.jpg","file_size":"5","sha1":"abcdef0123","file_ptime":1797015339,"cid":"9"}}',
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}`;
  setUploadApiBase(base);
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "upload115-"));
});

after(async () => {
  setUploadApiBase(null);
  await new Promise<void>((r) => server.close(() => r()));
  await fs.rm(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  hits = [];
  initResponse = null;
  ossResponse = null;
  ossDestroy = false;
});

const ctx = { accountInfo: { name: "acc", cookie: "c=1" } };

async function localFile(name: string, content: string): Promise<{ path: string; size: number }> {
  const p = path.join(tmp, name);
  await fs.writeFile(p, content);
  return { path: p, size: Buffer.byteLength(content) };
}

test("两步都成：凭证请求带 cookie、目标是 U_1_<cid>；传对象存储不带 cookie、文件放最后；大 id 原样保留", async () => {
  const src = await localFile("Poster.JPG", "hello");
  const r = await uploadFile115("9", "Poster.JPG", src, ctx);
  assert.equal(r.fileId, "3581930075500578273");
  assert.equal(r.name, "poster.jpg", "回的是网盘上存下来的名字");
  assert.equal(r.size, 5);
  assert.equal(r.sha1, "ABCDEF0123");
  assert.equal(r.ptime, 1797015339);

  const [init, oss] = hits;
  assert.equal(init.path, "/3.0/sampleinitupload.php");
  assert.equal(init.cookie, "c=1");
  const form = new URLSearchParams(init.body);
  assert.equal(form.get("filename"), "Poster.JPG");
  assert.equal(form.get("target"), "U_1_9");
  assert.equal(form.get("path"), "");

  assert.equal(oss.path, "/oss");
  assert.equal(oss.cookie, undefined, "cookie 不能带到对象存储");
  for (const field of ['name="key"', 'name="policy"', 'name="OSSAccessKeyId"', 'name="callback"', 'name="signature"']) {
    assert.ok(oss.body.includes(field), `表单里要有 ${field}`);
  }
  assert.ok(oss.body.indexOf('name="file"') > oss.body.indexOf('name="signature"'), "文件那一项在最后");
  assert.ok(oss.body.includes("hello"));
});

test("对象存储回 XML 错误：Upload115Error 带 Code，不算 115 接口错误", async () => {
  ossResponse = { status: 403, body: "<Error><Code>SignatureDoesNotMatch</Code><Message>bad sig</Message><StringToSign>secret</StringToSign></Error>" };
  const src = await localFile("a.nfo", "x");
  await assert.rejects(uploadFile115("9", "a.nfo", src, ctx), (err: unknown) => {
    assert.ok(err instanceof Upload115Error);
    assert.match(err.message, /HTTP 403 SignatureDoesNotMatch（bad sig）/);
    assert.doesNotMatch(err.message, /secret/, "别的字段不进错误信息");
    return true;
  });
});

test("凭证缺字段：Cloud115ApiError 说缺什么，不去传对象存储", async () => {
  initResponse = { host: `${base}/oss`, object: "k" };
  const src = await localFile("b.nfo", "x");
  await assert.rejects(uploadFile115("9", "b.nfo", src, ctx), (err: unknown) => {
    assert.ok(err instanceof Cloud115ApiError);
    assert.match(err.message, /accessid/);
    return true;
  });
  assert.equal(hits.length, 1);
});

test("回调说没成：Cloud115ApiError 带 115 的原话", async () => {
  ossResponse = { status: 200, body: '{"state":false,"message":"空间不足","code":10009}' };
  const src = await localFile("c.nfo", "x");
  await assert.rejects(uploadFile115("9", "c.nfo", src, ctx), (err: unknown) => {
    assert.ok(err instanceof Cloud115ApiError);
    assert.equal(err.message, "115：空间不足");
    assert.equal(err.errno, 10009);
    return true;
  });
});

test("凭证请求回 state:false（cookie 失效）：照 ensureOk 抛出 115 的原话", async () => {
  initResponse = { state: false, errno: 990001, error: "登录超时，请重新登录。" };
  const src = await localFile("d.nfo", "x");
  await assert.rejects(uploadFile115("9", "d.nfo", src, ctx), (err: unknown) => {
    assert.ok(err instanceof Cloud115ApiError);
    assert.match(err.message, /登录超时/);
    return true;
  });
});

/* ---------- 文件交出去之后拿不到结果：记成「不知道传没传上」，调用方列目录核对（2026-12-14 真机） ---------- */

test("对象存储回 203 + XML（收下了文件、回调 115 没成功）：说清状态码和 Code，记成不知道传没传上", async () => {
  ossResponse = { status: 203, body: "<Error><Code>CallbackFailed</Code><Message>Error status : 502.</Message><RequestId>RID-secret</RequestId></Error>" };
  const src = await localFile("e.nfo", "x");
  await assert.rejects(uploadFile115("9", "e.nfo", src, ctx), (err: unknown) => {
    assert.ok(err instanceof Upload115Error);
    assert.match(err.message, /不是 JSON：HTTP 203 CallbackFailed（Error status : 502\.）/);
    assert.doesNotMatch(err.message, /RID-secret/, "别的字段不进错误信息");
    assert.equal(isLandedUnknown(err), true);
    return true;
  });
});

test("回调说成了却没回文件 id：也记成不知道传没传上", async () => {
  ossResponse = { status: 200, body: '{"state":true,"data":{}}' };
  const src = await localFile("f.nfo", "x");
  await assert.rejects(uploadFile115("9", "f.nfo", src, ctx), (err: unknown) => err instanceof Upload115Error && isLandedUnknown(err));
});

test("传对象存储时连接断了：错误类型不变（照样按网络错重试），记成不知道传没传上", async () => {
  ossDestroy = true;
  const src = await localFile("g.nfo", "x");
  await assert.rejects(uploadFile115("9", "g.nfo", src, ctx), (err: unknown) => {
    assert.ok(!(err instanceof Upload115Error), "不包成别的错误");
    assert.equal(isLandedUnknown(err), true);
    return true;
  });
});

test("明确失败的不记：对象存储回 4xx、115 说没成、凭证请求就失败了", async () => {
  ossResponse = { status: 403, body: "<Error><Code>AccessDenied</Code></Error>" };
  await assert.rejects(uploadFile115("9", "h.nfo", await localFile("h.nfo", "x"), ctx), (err: unknown) => !isLandedUnknown(err));
  ossResponse = { status: 200, body: '{"state":false,"message":"空间不足","code":10009}' };
  await assert.rejects(uploadFile115("9", "i.nfo", await localFile("i.nfo", "x"), ctx), (err: unknown) => !isLandedUnknown(err));
  ossResponse = null;
  initResponse = { state: false, errno: 990001, error: "登录超时，请重新登录。" };
  await assert.rejects(uploadFile115("9", "j.nfo", await localFile("j.nfo", "x"), ctx), (err: unknown) => !isLandedUnknown(err));
});
