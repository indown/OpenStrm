/**
 * 无头 Chrome，不用装浏览器扩展也能做冒烟：本机的 Chrome 加 Node 自带的 WebSocket，走 DevTools 协议。
 *
 * 截一页用 scripts/lab.mjs shot；多步的冒烟写个临时脚本（LAB_DIR 要和起后端时一样）：
 *
 *   import { openLab } from "<仓库>/scripts/lab/browser.mjs";
 *   const page = await openLab({ width: 390, dark: true });
 *   await page.goto("/follow");
 *   await page.clickText("新建");
 *   await page.waitFor(`document.querySelector('[role=dialog][data-state=open]')`);
 *   await page.shot("/tmp/follow.png");
 *   console.log(page.errors);
 *   await page.close();
 *
 * 几个坑：
 * - 弹框关掉以后节点会多留一阵，判断开着只认 `[role=dialog][data-state=open]`；等它消失了再点下一处。
 * - 会改变行高的操作（勾选、出按钮）后面紧跟着点别的，先重新取位置。click 每次都现取，别自己记坐标。
 * - 量数字、看进度条之前等两三秒，不然截到入场动画中间。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BACKEND, freshToken } from "./api.mjs";
import { die, PORTS, running, sleep } from "./core.mjs";

const CHROMES = [
  process.env.CHROME_BIN,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

const KEYS = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" }, // 不带 text 触发不了表单提交
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
};

/** 起一个用完就扔的 Chrome，连上它的第一个标签页 */
export async function launch({ width = 1440, height = 900 } = {}) {
  const bin = CHROMES.find((p) => p && fs.existsSync(p)) ?? die("没找到 Chrome，用 CHROME_BIN 指定");
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "openstrm-lab-chrome-"));
  const chrome = spawn(
    bin,
    ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, `--window-size=${width},${height}`, "--no-first-run", "--no-default-browser-check", "about:blank"],
    { stdio: "ignore" },
  );
  const cleanup = () => {
    chrome.kill("SIGKILL");
    // Chrome 刚死的一瞬间还可能在写，删不掉就多试几次
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  process.once("exit", cleanup);

  // 端口让 Chrome 自己挑，挑好了写在这个文件的第一行
  const portFile = path.join(profile, "DevToolsActivePort");
  for (let i = 0; i < 100 && !fs.existsSync(portFile); i++) await sleep(100);
  if (!fs.existsSync(portFile)) die("Chrome 没起来");
  await sleep(100);
  const port = fs.readFileSync(portFile, "utf8").split("\n")[0];
  const target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === "page");
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = reject)));

  let seq = 0;
  let view = { w: width, h: height };
  const pending = new Map();
  const inflight = new Set();
  const errors = [];
  ws.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    const p = msg.params;
    if (msg.id) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    } else if (msg.method === "Network.requestWillBeSent") inflight.add(p.requestId);
    else if (msg.method === "Network.loadingFinished" || msg.method === "Network.loadingFailed") inflight.delete(p.requestId);
    else if (msg.method === "Runtime.exceptionThrown") errors.push(p.exceptionDetails.exception?.description ?? p.exceptionDetails.text);
    else if (msg.method === "Runtime.consoleAPICalled" && p.type === "error") errors.push(p.args.map((a) => a.value ?? a.description).join(" "));
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      pending.set(++seq, { resolve, reject });
      ws.send(JSON.stringify({ id: seq, method, params }));
    });
  for (const domain of ["Page", "Runtime", "Network"]) await send(`${domain}.enable`);

  const page = {
    /** 直接发 DevTools 协议的命令 */
    send,
    /** 页面抛的错和 console.error */
    errors,
    async eval(expression) {
      const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    },
    /** 等一个 JS 表达式为真；按布尔取值，表达式回 DOM 元素也行 */
    async waitFor(expression, seconds = 20) {
      for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(200)) {
        try {
          if (await page.eval(`!!(${expression})`)) return;
        } catch {
          // 页面正在跳转
        }
      }
      die(`等不到：${expression}`);
    },
    /** 等请求都回来并安静一会儿；轮询、事件流一直不停的页面等到上限就走 */
    async settle(seconds = 15) {
      let quietSince = Date.now();
      for (const end = Date.now() + seconds * 1000; Date.now() < end && Date.now() - quietSince < 800; await sleep(100)) {
        if (inflight.size > 0) quietSince = Date.now();
      }
    },
    async nav(url) {
      inflight.clear();
      const r = await send("Page.navigate", { url });
      if (r.errorText) die(`打不开 ${url}：${r.errorText}`);
      await page.waitFor("document.readyState === 'complete'", 90);
      await page.settle();
    },
    /** 点一个元素（传取元素的 JS 表达式）：发真的鼠标事件，Radix 的下拉、弹框才认 */
    async click(element) {
      const at = await page.eval(
        `(() => { const el = ${element}; if (!el) return null; el.scrollIntoView({ block: "center" }); const b = el.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`,
      );
      if (!at) die(`找不到元素：${element}`);
      for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 });
      await sleep(300);
    },
    /** 按文字找看得见、能点的元素；回的是表达式，给 click / waitFor 用 */
    byText: (text, { within = "document", tags = "button,a,label,[role=option],[role=menuitem],[role=tab],[role=switch]" } = {}) =>
      `[...${within}.querySelectorAll(${JSON.stringify(tags)})].find((e) => e.offsetParent !== null && e.textContent.replace(/\\s+/g, " ").trim().includes(${JSON.stringify(text)}))`,
    clickText: (text, opts) => page.click(page.byText(text, opts)),
    /** 往当前焦点里打字 */
    async type(text) {
      await send("Input.insertText", { text });
      await sleep(150);
    },
    async key(name) {
      const { keyCode, ...k } = KEYS[name];
      for (const type of ["keyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, ...k, windowsVirtualKeyCode: keyCode });
      await sleep(200);
    },
    async viewport(w, h = 900) {
      view = { w, h };
      await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: w < 768 });
      await sleep(300);
    },
    /** full 是整页：先把窗口拉到内容那么高再截。只截超出窗口的部分的话，固定一屏高的侧栏下面会空一块 */
    async shot(to, { full = false } = {}) {
      const { w, h } = view;
      if (full) {
        await page.viewport(w, Math.min(Math.max(h, await page.eval("document.documentElement.scrollHeight")), 8000));
        await page.settle(5);
      }
      const { data } = await send("Page.captureScreenshot", { format: "png" });
      if (full) await page.viewport(w, h);
      fs.mkdirSync(path.dirname(path.resolve(to)), { recursive: true });
      fs.writeFileSync(to, Buffer.from(data, "base64"));
      return path.resolve(to);
    },
    async close() {
      ws.close();
      process.off("exit", cleanup);
      cleanup();
    },
  };
  await page.viewport(width, height);
  return page;
}

/** 打开 lab 的界面：登录、主题、窗口大小都弄好。有 next dev 就看它，没有就看后端自己托管的静态页（起后端时给了 FRONTEND_DIR） */
export async function openLab({ width = 1440, height = width < 768 ? 844 : 900, dark = false } = {}) {
  const base = running("web") ? `http://127.0.0.1:${PORTS.web}` : BACKEND;
  const token = await freshToken();
  const page = await launch({ width, height });
  // 每次打开页面、页面自己的脚本跑之前：放好登录和主题，藏掉 next dev 左下角的角标（会挡住靠左的东西）
  await page.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `localStorage.setItem("auth-token", ${JSON.stringify(token)});
      localStorage.setItem("theme", ${JSON.stringify(dark ? "dark" : "light")});
      addEventListener("DOMContentLoaded", () => document.head.insertAdjacentHTML("beforeend", "<style>nextjs-portal{display:none!important}</style>"));`,
  });
  page.goto = (to) => page.nav(new URL(to, base).href);
  return page;
}
