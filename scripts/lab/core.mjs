/**
 * lab 脚本共用的：目录、端口、lab.json、起停后台进程、等接口就绪。
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const given = path.resolve(process.env.LAB_DIR || "/tmp/openstrm-lab");
/** 上级目录按真实位置写：macOS 的 /tmp 是指向 /private/tmp 的链接，两种写法要当成同一个 lab（容器标签按它认） */
export const LAB = path.join(fs.existsSync(path.dirname(given)) ? fs.realpathSync(path.dirname(given)) : path.dirname(given), path.basename(given));

const port = (name, fallback) => Number(process.env[name]) || fallback;
/** 避开平时自己跑的：3000 / 4000 是 pnpm dev，8096 是 Emby，5244 是 OpenList */
export const PORTS = {
  backend: port("LAB_BACKEND_PORT", 4100),
  web: port("LAB_WEB_PORT", 3223),
  telegram: port("LAB_TELEGRAM_PORT", 4101),
  openlist: port("LAB_OPENLIST_PORT", 5245),
  pansou: port("LAB_PANSOU_PORT", 8888),
  cd2: port("LAB_CD2_PORT", 19798),
  emby: port("EMBY_PORT", 8097),
};

/** 用法不对、环境不满足这类：只打一句话，不打堆栈 */
export class LabError extends Error {}
export const die = (message) => {
  throw new LabError(message);
};
const TAG = process.stderr.isTTY ? "\x1b[36m[lab]\x1b[0m" : "[lab]";
export const say = (message) => console.error(`${TAG} ${message}`);
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------- lab 目录 ------------------------------- */

/** lab 目录里的路径 */
export const file = (...parts) => path.join(LAB, ...parts);
const META = file("lab.json");

/** lab.json：有它才算 lab.mjs 建的目录（db、rm 都认它），顺便记着隔离库从哪来、任务用哪个目录。不放凭据 */
export function readMeta() {
  try {
    return JSON.parse(fs.readFileSync(META, "utf8"));
  } catch {
    return null;
  }
}

export function writeMeta(patch) {
  fs.writeFileSync(META, `${JSON.stringify({ ...readMeta(), ...patch }, null, 2)}\n`);
}

/** 要往 lab 目录写东西之前都先过它。别人的目录不占：rm 会把整个目录删掉 */
export function ensureLab() {
  if (readMeta()) return;
  if (fs.existsSync(LAB) && fs.readdirSync(LAB).length > 0) die(`${LAB} 已经有东西了，而且不是 lab.mjs 建的。用 LAB_DIR 换一个目录`);
  fs.mkdirSync(LAB, { recursive: true, mode: 0o700 });
  writeMeta({ createdAt: new Date().toISOString() });
}

/** 存口令、令牌：只有自己能读 */
export function writeSecret(name, value) {
  fs.mkdirSync(path.dirname(file(name)), { recursive: true });
  fs.writeFileSync(file(name), value, { mode: 0o600 });
}

export const readText = (name) => {
  try {
    return fs.readFileSync(file(name), "utf8").trim();
  } catch {
    return "";
  }
};

/* ------------------------------- 后台进程 ------------------------------- */

/** 时区也钉死：ps 打的启动时间跟着 TZ 变，拿别的时区起的后端（验定时的东西常这么干）换个终端就认不出了 */
const PS_ENV = { ...process.env, LC_ALL: "C", TZ: "UTC" };
/** 进程的启动时间。进程号会被别的进程用掉，停之前拿它对一遍 */
const startedAt = (pid) => spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: PS_ENV }).stdout.trim();

/** 起的时候记下的那个进程还在不在；在就回 { pid } */
export function running(name) {
  try {
    const rec = JSON.parse(fs.readFileSync(file("run", `${name}.json`), "utf8"));
    return rec.startedAt && startedAt(rec.pid) === rec.startedAt ? rec : null;
  } catch {
    return null;
  }
}

/** 起一个后台进程，输出进 <名字>.log。自成一个进程组：next dev 会再生子进程，停的时候一锅端 */
export function start(name, command, args, { cwd, env }) {
  const log = fs.openSync(file(`${name}.log`), "w", 0o600);
  const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, detached: true, stdio: ["ignore", log, log] });
  fs.closeSync(log);
  if (!child.pid) die(`${name} 起不来：${command}`);
  child.unref();
  fs.mkdirSync(file("run"), { recursive: true });
  fs.writeFileSync(file("run", `${name}.json`), JSON.stringify({ pid: child.pid, startedAt: startedAt(child.pid) }));
  return child.pid;
}

const groupAlive = (pid) => {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** 停掉自己起的那个；已经不在了回 false */
export async function stop(name) {
  const rec = running(name);
  fs.rmSync(file("run", `${name}.json`), { force: true });
  if (!rec) return false;
  process.kill(-rec.pid, "SIGTERM");
  for (let i = 0; i < 100 && groupAlive(rec.pid); i++) await sleep(100);
  if (groupAlive(rec.pid)) process.kill(-rec.pid, "SIGKILL");
  return true;
}

export const logTail = (name, lines = 15) => readText(`${name}.log`).split("\n").slice(-lines).join("\n");

/* ------------------------------- 端口和接口 ------------------------------- */

export const portInUse = (p) =>
  new Promise((resolve) => {
    const socket = net.connect({ port: p, host: "127.0.0.1" });
    socket.once("connect", () => (socket.destroy(), resolve(true)));
    socket.once("error", () => resolve(false));
  });

/** 等到接口回 2xx。alive 说进程没了就别干等 */
export async function waitHttp(url, { seconds = 60, alive = () => true } = {}) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(300)) {
    if (!alive()) return false;
    try {
      if ((await fetch(url, { signal: AbortSignal.timeout(3000) })).ok) return true;
    } catch {
      // 还没起来
    }
  }
  return false;
}
