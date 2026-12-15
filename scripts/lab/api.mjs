/**
 * 带登录调 lab 后端的接口。口令和令牌都在 lab 目录里，自己管，不打印。
 *
 * 临时脚本里这么用（LAB_DIR 要和起后端时一样）：
 *   import { call } from "<仓库>/scripts/lab/api.mjs";
 *   const { status, body } = await call("GET", "/api/task");
 */
import { die, PORTS, readText, writeSecret } from "./core.mjs";

export const BACKEND = `http://127.0.0.1:${PORTS.backend}`;
/** 令牌带着端口存：换了 LAB_BACKEND_PORT 不会拿错 */
const TOKEN = `token-${PORTS.backend}.txt`;

async function send(method, path, body, token) {
  let res;
  const started = Date.now();
  try {
    res = await fetch(BACKEND + path, {
      method,
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    die(`连不上 lab 后端（${BACKEND}）：先 scripts/lab.mjs up`);
  }
  const text = await res.text();
  let parsed = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // 不是 JSON 就原样给
  }
  return { status: res.status, body: parsed, ms: Date.now() - started };
}

/** 登录并记下令牌 */
export async function login() {
  const password = readText("password.txt");
  if (!password) die("没有 lab 口令：先 scripts/lab.mjs db");
  const res = await send("POST", "/api/auth/login", { username: "admin", password });
  if (res.status !== 200) die(`登录 lab 后端失败（${res.status}）：${res.body?.message ?? ""}。这个端口上跑的可能不是这个 lab 目录的后端`);
  writeSecret(TOKEN, res.body.token);
  return res.body.token;
}

export async function call(method, path, body) {
  const res = await send(method, path, body, readText(TOKEN) || (await login()));
  // 重建过隔离库，旧令牌就作废了
  return res.status === 401 ? send(method, path, body, await login()) : res;
}

/** 同 call，不是 2xx 就停下来把后端的话说出来 */
export async function must(method, path, body) {
  const res = await call(method, path, body);
  if (res.status >= 300) die(`${method} ${path} 回了 ${res.status}：${res.body?.message ?? res.body}`);
  return res.body;
}

/** 给浏览器用的令牌：保证是能用的 */
export async function freshToken() {
  await must("GET", "/api/settings");
  return readText(TOKEN);
}
