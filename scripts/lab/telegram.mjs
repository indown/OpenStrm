/**
 * lab 用的假 Telegram：起它、把 lab 后端接上去、在终端里和机器人说话、点按钮。
 * 本体是 apps/backend/src/test/fake-telegram.ts，测试用的也是它。
 */
import path from "node:path";
import { must } from "./api.mjs";
import { die, ensureLab, logTail, PORTS, portInUse, REPO, running, say, start, stop, waitHttp } from "./core.mjs";

export const TELEGRAM = `http://127.0.0.1:${PORTS.telegram}`;
/** 和机器人私聊的那个人 */
const ME = 42;

async function control(action, text) {
  if (!running("telegram")) die("假 Telegram 没开：先 scripts/lab.mjs telegram up");
  const res = await fetch(`${TELEGRAM}/lab/${action}`, { method: "POST", body: JSON.stringify({ text }) });
  const body = await res.json();
  return res.ok ? body : die(body.message);
}

const indent = (text) => text.split("\n").map((line) => `  ${line}`).join("\n");
function print(m) {
  console.log(m.from === "user" ? `\n你：${m.text}` : `\n机器人 #${m.id}\n${indent(m.text)}`);
  for (const row of m.buttons) console.log(`  ${row.map((b) => `[${b.text}]`).join(" ")}`);
}

async function up() {
  ensureLab();
  if (!running("telegram")) {
    if (await portInUse(PORTS.telegram)) die(`端口 ${PORTS.telegram} 被占着，用 LAB_TELEGRAM_PORT 换一个`);
    const code = `import { FakeTelegram } from "./src/test/fake-telegram.ts"; await new FakeTelegram().start(${PORTS.telegram});`;
    start("telegram", process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], { cwd: path.join(REPO, "apps", "backend"), env: {} });
    if (!(await waitHttp(`${TELEGRAM}/lab/messages`, { seconds: 30, alive: () => running("telegram") }))) {
      await stop("telegram");
      die(`假 Telegram 没起来，日志最后几行：\n${logTail("telegram")}`);
    }
  }
  if (!running("backend")) return say(`假 Telegram 起好了：${TELEGRAM}。后端没开，起了后端再跑一次 telegram up 就会接上`);
  // 令牌随便编：这个假的不核对
  const telegram = { botToken: `1:${"x".repeat(35)}`, chatId: String(ME), allowedUsers: [ME], allowTaskStart: true, allowOfflineAdd: true, allowShareReceive: true };
  await must("PUT", "/api/settings", { telegram });
  await must("PUT", "/api/telegram/polling");
  say(`lab 后端接上了假 Telegram（${TELEGRAM}），几个开关都打开了。说一句试试：scripts/lab.mjs telegram say /help`);
}

export async function telegram(args) {
  const [sub, ...rest] = args;
  if (sub === "up") return up();
  if (sub === "down") return say((await stop("telegram")) ? "停了：telegram" : "telegram 没在跑");
  if (sub === "show") {
    const { messages, rejected } = await control("messages");
    for (const m of messages.slice(-(Number(rest[0]) || 3))) print(m);
    for (const r of rejected) say(`Telegram 不收的：${r.reason}\n${indent(r.text)}`);
    return;
  }
  const text = rest.join(" ");
  if ((sub !== "say" && sub !== "tap") || !text) die("用法：scripts/lab.mjs telegram up | down | say <话> | tap <按钮上的字> | show [几条]");
  const { answer, since, messages, rejected } = await control(sub, text);
  if (sub === "tap") console.log(`\n你点了 [${text}]${answer?.text ? `\n  （${answer.alert ? "弹框" : "提示"}：${answer.text}）` : ""}`);
  for (const m of messages.filter((x) => x.rev > since)) print(m);
  for (const r of rejected) say(`Telegram 不收的：${r.reason}\n${indent(r.text)}`);
}
