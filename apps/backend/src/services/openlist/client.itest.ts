/**
 * OpenList 登录换来的令牌写回账号：库里的凭据已经不是这次登录用的那份（登录飞着的时候用户在账户页换了密码 / 地址），
 * 就不写回去——不然改错的密码会被旧密码换来的令牌盖住，检测照样「通过」。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/services/openlist/client.itest.ts
 */
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import type { AccountInfo, AccountOpenlist } from "@openstrm/shared";
import { getAccount, listAccounts, replaceAccounts } from "../../db/repositories/accounts.js";
import { openlistLogin } from "./client.js";

let logins = 0;
const server = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    res.writeHead(200, { "content-type": "application/json" });
    // 地址带尾斜杠时请求路径是 //api/auth/login，一样认
    if (req.url?.endsWith("/api/auth/login")) {
      logins++;
      res.end(JSON.stringify({ code: 200, data: { token: `tok-${logins}` } }));
      return;
    }
    res.end(JSON.stringify({ code: 404, message: "not found" }));
  });
});
let base = "";
let baseline: AccountInfo[];

before(async () => {
  baseline = listAccounts();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  replaceAccounts(baseline);
  await new Promise<void>((r) => server.close(() => r()));
});

const stored = () => getAccount("ol") as AccountOpenlist;

test("登录飞着的时候账户页换了密码：旧凭据换来的令牌不写回；凭据没变的照常写回", async () => {
  replaceAccounts([{ accountType: "openlist", name: "ol", account: "u", password: "new-wrong", url: base }]);
  // 任务拿的是换密码之前那份账号对象
  const stale: AccountOpenlist = { accountType: "openlist", name: "ol", account: "u", password: "old", url: base };
  assert.equal(await openlistLogin(stale), "tok-1", "这一次请求自己照样用它");
  assert.ok(!stored().token, "库里不留旧密码换来的令牌");

  // 地址换了也一样
  const otherHost: AccountOpenlist = { ...stored(), url: `${base}/` };
  await openlistLogin(otherHost);
  assert.ok(!stored().token);

  const current = stored();
  assert.equal(await openlistLogin(current), "tok-3");
  assert.equal(stored().token, "tok-3", "凭据没变：写回，下次直接用");
  assert.ok((stored().expiresAt ?? 0) > Date.now() / 1000);
});
