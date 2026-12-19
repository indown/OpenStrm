import assert from "node:assert/strict";
import { test } from "node:test";
import { tokenLive } from "./axios";

/** 拼一串样子对的登录：签名是乱写的，前端本来也验不了签名，只看得到里面写的期限 */
const jwt = (payload: unknown, encoding: "base64" | "base64url" = "base64url") => ["h", Buffer.from(JSON.stringify(payload)).toString(encoding), "s"].join(".");
const NOW = Date.UTC(2026, 11, 19);
const SECONDS = NOW / 1000;

test("本机存的登录：没过期的才算数", () => {
  assert.equal(tokenLive(jwt({ id: 1, exp: SECONDS + 60 }), NOW), true);
  assert.equal(tokenLive(jwt({ id: 1, exp: SECONDS }), NOW), true, "正好到点的还算，和后端差不到一秒");
  assert.equal(tokenLive(jwt({ id: 1, exp: SECONDS - 1 }), NOW), false, "过期的");
  assert.equal(tokenLive(jwt({ id: 1, exp: 1 }), NOW), false, "早就过期的");
  // 没写期限的认不认由后端说了算，这里不拦
  assert.equal(tokenLive(jwt({ id: 1 }), NOW), true);
});

test("本机存的登录：没有、不成样子的都不算，光存着一串字不等于登录了", () => {
  for (const bad of [null, "", "随便一串字", "a.b", "a.b.c.d", "a..c", "a.%%%.c", jwt("一句话"), jwt(null), jwt(42), jwt([1])]) {
    assert.equal(tokenLive(bad, NOW), false, JSON.stringify(bad));
  }
});

test("本机存的登录：payload 里的中文、base64url 的 -_ 和省掉的补位都解得开", () => {
  // 连着五个 > 或 ? 不管落在哪个位置，编出来都带 - 或 _（标准 base64 里是 + 和 /）；末尾补 0、1、2 个字，三种补位都有
  const payloads = [0, 1, 2].map((extra) => ({ username: "管理员>>>>>?????" + "x".repeat(extra), exp: SECONDS + 60 }));
  for (const p of payloads) assert.match(jwt(p).split(".")[1], /-.*_|_.*-/, "样本里得有 - 和 _");
  assert.deepEqual(payloads.map((p) => jwt(p).split(".")[1].length % 4).sort(), [0, 2, 3], "样本里得有省掉补位的");
  // 换成标准 base64（带 + / 和 =）就不是登录接口发出来的样子了，但也别因此抛错
  for (const p of payloads) assert.equal(typeof tokenLive(jwt(p, "base64"), NOW), "boolean");
  for (const p of payloads) {
    assert.equal(tokenLive(jwt(p), NOW), true, p.username);
    assert.equal(tokenLive(jwt({ ...p, exp: SECONDS - 60 }), NOW), false, p.username);
  }
});
