#!/usr/bin/env node
/**
 * 真机测试和界面冒烟用的隔离环境，一个入口。规矩（什么要真机、哪些操作要先批准）见 CONTRIBUTING 第 8 节。
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { BACKEND, call, login } from "./lab/api.mjs";
import { openLab } from "./lab/browser.mjs";
import { die, ensureLab, file, LAB, LabError, logTail, PORTS, portInUse, readMeta, readText, REPO, running, say, start, stop, waitHttp, writeMeta } from "./lab/core.mjs";
import { saveKey } from "./lab/key.mjs";
import { labContainers, service, stopServices } from "./lab/services.mjs";
import { TELEGRAM, telegram } from "./lab/telegram.mjs";

const HELP = `用法：scripts/lab.mjs <命令>
lab 目录用 LAB_DIR 指定，默认 /tmp/openstrm-lab；所有端口只绑 127.0.0.1

隔离库
  db                    只读拷一份 config/openstrm.db，升到最新迁移，再清成「全新安装 + 账号、TMDB 令牌」
      --from <文件>       换一份库来拷（比如从服务器下载的备份）
      --empty            不拷，用全新的空库（配 up --fake）
      --account <名字>    lab 任务建在哪个账号上，默认第一个 115 账号
      --dir <目录>        lab 任务用的网盘目录，默认 lab<月日>
      --keep <几样>       多留：tmdb（缓存）,organize,library,pansou,hdhive
      --force            已经有隔离库时重建
  mkdir                 看 lab 任务的目录在网盘上有没有
      --yes              缺的建出来。会改动真网盘，先问账号主人
  key tmdb | key 115    把剪贴板里的测试凭据记进 config/openstrm.db，以后 db 拷库就带上。凭据的主人自己跑：
                        不打印内容，先在线核对，写之前整库备份。tmdb 要 API 读访问令牌（eyJ 开头那串），
                        115 要 App 端抓包的整行 Cookie
      --account <名字>    有几个 115 账号时说是哪个
      --to <文件>         记进另一份库
      -                  不读剪贴板，从标准输入读

进程
  up                    起后端，http://127.0.0.1:${PORTS.backend}。不跟着代码重启，改了代码 down backend 再 up
      --fake             网盘、TMDB、资源搜索都换成假的，外网不通（要先 db --empty）
      --import <文件>     启动前多加载一个脚本（打桩、造故障），可以给几次
  web                   起 next dev，http://127.0.0.1:${PORTS.web}
                        看事件流（校验进度、实时日志）别用它，它会整条缓冲：先 pnpm build:frontend，
                        再 FRONTEND_DIR=$PWD/apps/frontend/out scripts/lab.mjs up，页面就在后端那个端口上
  api <方法> <路径> [JSON | @文件 | -]   带登录调接口
  shot <路径> <图片>      无头 Chrome 打开一页截图，页面报的错也打出来
      --width <n>        窗口宽度，默认 1440；窄屏用 390
      --dark  --full     深色；整页
      --wait <表达式>     等这个 JS 表达式为真再截
                        多步的冒烟写临时脚本，引 scripts/lab/browser.mjs（用法在文件开头）
  log                   后端日志里的告警和报错
  telegram up           起一个假的 Telegram，http://127.0.0.1:4101，把 lab 后端接上去、几个开关都打开。
                        消息按真接口的规矩校验。lab 后端的 Telegram 地址一律指到这里，碰不到真机器人
  telegram say <话>      对机器人说一句，打印它回了什么
  telegram tap <按钮>    点一个按钮：写按钮上的字，写一部分也行；最近那条消息上的优先
  telegram show [几条]   最近几条消息

外部服务（Docker。本机没有镜像时要加 --pull 才下载）
  openlist up|down      端口 ${PORTS.openlist}，本地存储挂在 /lab；后端开着就自动加成账号 lab-openlist
  pansou up|down        端口 ${PORTS.pansou}，纯接口版；后端开着就自动填进设置
  cd2 up|down           端口 ${PORTS.cd2}，登录和令牌要在网页上手动弄
  emby up|main|down     端口 ${PORTS.emby}，转给 scripts/emby-lab.sh

收尾
  status                现在起着什么、lab 目录里有什么
  down [backend | web | telegram]  停掉这里起的进程和容器，lab 目录留着；写了名字就只停那一个
  rm                    先 down，再删 lab 目录

端口被占就用环境变量换：LAB_BACKEND_PORT、LAB_WEB_PORT、LAB_TELEGRAM_PORT、LAB_OPENLIST_PORT、LAB_PANSOU_PORT、LAB_CD2_PORT、EMBY_PORT`;

const BACKEND_DIR = path.join(REPO, "apps", "backend");
const DB = file("config", "openstrm.db");
const LAB_ENV = { LAB_DIR: LAB, OPENSTRM_LAB: "1", CONFIG_DIR: file("config"), DATA_DIR: file("data") };

const options = (args, spec, positionals = 0) => {
  let parsed;
  try {
    parsed = parseArgs({ args, options: spec, allowPositionals: true });
  } catch (err) {
    die(`${err.message.split(". ")[0]}。用法见 scripts/lab.mjs help`);
  }
  if (parsed.positionals.length > positionals) die(`多了参数：${parsed.positionals.slice(positionals).join(" ")}。用法见 scripts/lab.mjs help`);
  return { ...parsed.values, _: parsed.positionals };
};

/* ------------------------------- 隔离库 ------------------------------- */

/**
 * 只读拷一份库。旁边有没合并的 -wal 说明有进程开着它：照普通只读开，最近的改动才带得上。
 * 没有的话带 immutable 开：不带它 SQLite 会在原库旁边留下 -wal / -shm
 */
async function copyDb(from, to) {
  const wal = `${from}-wal`;
  const live = fs.existsSync(wal) && fs.statSync(wal).size > 0;
  const url = pathToFileURL(from);
  url.search = live ? "?mode=ro" : "?mode=ro&immutable=1";
  const source = new DatabaseSync(url, { readOnly: true });
  try {
    await backup(source, to);
  } finally {
    source.close();
  }
  fs.chmodSync(to, 0o600);
}

/** 跑后端那边的一步（apps/backend/src/test/lab/cli.ts），拿回它打出来的 JSON */
function backendStep(command, opts) {
  const r = spawnSync(process.execPath, ["--import", "tsx", "src/test/lab/cli.ts", command, JSON.stringify(opts)], {
    cwd: BACKEND_DIR,
    encoding: "utf8",
    env: { ...process.env, ...LAB_ENV, LOG_LEVEL: "silent" },
  });
  if (r.status !== 0) die(r.stderr.trim() || `${command} 没做成`);
  return JSON.parse(r.stdout.trim().split("\n").at(-1));
}

const dropDb = () => {
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(DB + suffix, { force: true });
};

async function db(args) {
  const o = options(args, {
    from: { type: "string" },
    empty: { type: "boolean" },
    account: { type: "string" },
    dir: { type: "string" },
    keep: { type: "string" },
    force: { type: "boolean" },
  });
  if (o.empty && (o.from || o.keep || o.account)) die("--empty 是全新的空库，不能和 --from / --keep / --account 一起用");
  const from = path.resolve(o.from ?? path.join(REPO, "config", "openstrm.db"));
  if (!o.empty && !fs.existsSync(from)) die(`没有 ${from}。只看界面可以用 --empty`);
  if (running("backend")) die("lab 后端还开着，先 scripts/lab.mjs down");
  ensureLab();
  if (fs.existsSync(DB)) {
    if (!o.force) die(`${DB} 已经在了，要重建加 --force（strm 输出也会清掉）`);
    dropDb();
    fs.rmSync(file("data"), { recursive: true, force: true });
  }
  writeMeta({ db: undefined });
  for (const dir of ["config", "data"]) fs.mkdirSync(file(dir), { recursive: true });

  const now = new Date();
  const dir = o.dir ?? `lab${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
  const keep = o.keep?.split(",").map((s) => s.trim()).filter(Boolean) ?? [];
  let r;
  try {
    if (!o.empty) await copyDb(from, DB);
    r = backendStep("prepare", { dir, account: o.account, keep });
  } catch (err) {
    // 拷来的库里还是生产的设置，不能留着让人起起来
    dropDb();
    throw err;
  }
  writeMeta({ db: { source: o.empty ? "empty" : from, at: now.toISOString(), dir, keep, tasks: r.tasks.map((t) => t.id) } });

  say(`隔离库好了：${DB}`);
  if (!o.empty) {
    say(`迁移 ${r.migrations.before} → ${r.migrations.after}；清掉：${Object.entries(r.cleared).map(([t, n]) => `${t} ${n} 行`).join("、") || "没有别的数据"}`);
    say(`账号（凭据原样带过来了）：${r.accounts.map((a) => `${a.name}（${a.accountType}）`).join("、") || "没有"}`);
  }
  for (const t of r.tasks) say(`任务 ${t.id}：「${t.account}」的 /${t.originPath} → data/${t.targetPath}`);
  if (r.tasks.length > 0) say("这些目录网盘上可能还没有，scripts/lab.mjs mkdir 看一眼");
}

const needDb = () => readMeta()?.db ?? die("还没有准备好的隔离库，先 scripts/lab.mjs db");

function mkdir(args) {
  const o = options(args, { yes: { type: "boolean" } });
  needDb();
  const dirs = backendStep("dirs", { create: Boolean(o.yes) });
  const text = { exists: "已经有了", missing: "还没有", created: "建好了" };
  for (const d of dirs) say(`「${d.account}」${d.path}：${text[d.state]}`);
  if (dirs.length === 0) say("隔离库里没有 lab 任务");
  if (dirs.some((d) => d.state === "missing")) say("要建加 --yes：会改动真网盘，先问账号主人");
}

function key(args) {
  const o = options(args, { to: { type: "string" }, account: { type: "string" } }, 2);
  const [kind, from] = o._;
  if (from !== undefined && from !== "-") die("凭据别写在命令行上：复制到剪贴板再跑，或者用 - 从标准输入读");
  return saveKey(kind, { to: o.to, account: o.account, stdin: from === "-" });
}

/* ------------------------------- 进程 ------------------------------- */

async function up(args) {
  const o = options(args, { fake: { type: "boolean" }, import: { type: "string", multiple: true } });
  const { source } = needDb();
  if (running("backend")) return say(`后端已经开着：${BACKEND}。要换参数先 down`);
  if (o.fake && source !== "empty") die("--fake 只配空库：先 scripts/lab.mjs db --empty");
  if (await portInUse(PORTS.backend)) die(`端口 ${PORTS.backend} 被占着，用 LAB_BACKEND_PORT 换一个`);
  // lab 里的服务都在本机，别绕到代理上去；终端里原来设的不走代理的域名接着用。大小写都设：axios 先看小写的
  const local = "127.0.0.1,localhost";
  const direct = o.fake ? local : [process.env.no_proxy || process.env.NO_PROXY, local].filter(Boolean).join(",");
  const proxy = { NO_PROXY: direct, no_proxy: direct };
  if (o.fake) {
    // 外网一律不通：代理指到一个没人听的端口，真发出去的请求当场失败
    for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) proxy[name] = proxy[name.toLowerCase()] = "http://127.0.0.1:9";
    proxy.NODE_USE_ENV_PROXY = "1"; // 让 fetch 也认代理
  }
  const preloads = [...(o.fake ? ["./src/test/lab/fake-world.ts"] : []), ...(o.import ?? []).map((f) => pathToFileURL(path.resolve(f)).href)];
  start("backend", process.execPath, ["--import", "tsx", ...preloads.flatMap((p) => ["--import", p]), "src/index.ts"], {
    cwd: BACKEND_DIR,
    env: { ...LAB_ENV, BACKEND_PORT: String(PORTS.backend), BACKEND_HOST: "127.0.0.1", TELEGRAM_API_BASE: TELEGRAM, ...proxy },
  });
  if (!(await waitHttp(`${BACKEND}/api/health`, { alive: () => running("backend") }))) {
    await stop("backend");
    die(`后端没起来，日志最后几行：\n${logTail("backend")}`);
  }
  await login();
  say(`后端起好了：${BACKEND}（admin，口令在 ${file("password.txt")}）${o.fake ? "，网盘和搜索都是假的" : ""}`);
}

async function web() {
  if (running("web")) return say(`next dev 已经开着：http://127.0.0.1:${PORTS.web}`);
  if (await portInUse(PORTS.web)) die(`端口 ${PORTS.web} 被占着，用 LAB_WEB_PORT 换一个`);
  ensureLab();
  const cwd = path.join(REPO, "apps", "frontend");
  start("web", process.execPath, ["node_modules/next/dist/bin/next", "dev", "-p", String(PORTS.web), "-H", "127.0.0.1"], { cwd, env: { BACKEND_URL: BACKEND } });
  if (!(await waitHttp(`http://127.0.0.1:${PORTS.web}/login`, { seconds: 120, alive: () => running("web") }))) {
    await stop("web");
    die(`next dev 没起来，日志最后几行：\n${logTail("web")}`);
  }
  say(`next dev 起好了：http://127.0.0.1:${PORTS.web}，接的是 ${BACKEND}`);
}

async function api(args) {
  const [method, to, input] = args;
  if (!method || !to?.startsWith("/")) die("用法：scripts/lab.mjs api <方法> <路径> [JSON | @文件 | -]");
  const text = input === undefined ? undefined : input === "-" ? fs.readFileSync(0, "utf8") : input.startsWith("@") ? fs.readFileSync(input.slice(1), "utf8") : input;
  let body;
  try {
    body = text === undefined ? undefined : JSON.parse(text);
  } catch {
    die("请求体不是合法的 JSON");
  }
  const r = await call(method.toUpperCase(), to, body);
  // 状态走标准错误：标准输出只有结果，可以直接接 jq
  console.error(`HTTP ${r.status} · ${r.ms} ms`);
  console.log(typeof r.body === "string" ? r.body : JSON.stringify(r.body, null, 2));
  if (r.status >= 400) process.exitCode = 1;
}

async function shot(args) {
  const o = options(args, { width: { type: "string" }, height: { type: "string" }, dark: { type: "boolean" }, full: { type: "boolean" }, wait: { type: "string" } }, 2);
  const [to, image] = o._;
  if (!to?.startsWith("/") || !image) die("用法：scripts/lab.mjs shot <路径> <图片> [--width 390] [--dark] [--full] [--wait <JS 表达式>]");
  const num = (s) => (s === undefined ? undefined : Number(s) || die(`不是数字：${s}`));
  const page = await openLab({ width: num(o.width), height: num(o.height), dark: o.dark });
  try {
    await page.goto(to);
    if (o.wait) await page.waitFor(o.wait);
    say(`存到 ${await page.shot(image, { full: o.full })}（停在 ${await page.eval("location.pathname + location.search")}）`);
    for (const e of page.errors) say(`页面报错：${e}`);
  } finally {
    await page.close();
  }
}

function log() {
  const lines = readText("backend.log").split("\n").filter(Boolean);
  if (lines.length === 0) die("还没有后端日志");
  let hits = 0;
  for (const line of lines) {
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      // 不是 pino 打的（预加载脚本、Node 自己的警告）：照样给看
      console.log(line);
      continue;
    }
    if (rec.level < 40) continue;
    hits++;
    const err = rec.err ? ` · ${[rec.err.type, rec.err.code, rec.err.message].filter(Boolean).join(" ")}` : "";
    console.log(`${new Date(rec.time).toLocaleTimeString("zh-CN", { hour12: false })} ${rec.level >= 50 ? "报错" : "告警"}${rec.mod ? ` [${rec.mod}]` : ""} ${rec.msg ?? ""}${err}`);
  }
  say(`${lines.length} 行日志，${hits} 条告警和报错`);
}

/* ------------------------------- 收尾 ------------------------------- */

function status() {
  const meta = readMeta();
  if (!meta) return say(`${LAB}：还没建`);
  say(`lab 目录：${LAB}（${execFileSync("du", ["-sh", LAB], { encoding: "utf8" }).split("\t")[0].trim()}）`);
  say(meta.db ? `隔离库：${meta.db.source === "empty" ? "全新的空库" : `拷自 ${meta.db.source}，里面有网盘凭据；任务用的网盘目录 /${meta.db.dir}`}` : "隔离库：没有");
  for (const [name, p] of [["backend", PORTS.backend], ["web", PORTS.web], ["telegram", PORTS.telegram]]) if (running(name)) say(`${name} 开着：http://127.0.0.1:${p}`);
  for (const c of labContainers()) say(`容器 ${c.name}：${c.status}`);
  const disk = fs.statfsSync(LAB);
  say(`磁盘还剩 ${((disk.bavail * disk.bsize) / 1024 ** 3).toFixed(0)} GB`);
}

async function stopAll() {
  const stopped = [];
  for (const name of ["web", "backend", "telegram"]) if (await stop(name)) stopped.push(name);
  stopped.push(...(await stopServices()));
  say(stopped.length > 0 ? `停了：${stopped.join("、")}` : "没有在跑的");
}

async function down(args) {
  const [only] = options(args, {}, 1)._;
  if (only !== undefined && !["backend", "web", "telegram"].includes(only)) die("只停一个的写法：down backend、down web、down telegram；容器用 scripts/lab.mjs <服务> down");
  if (!readMeta()) return say(`${LAB}：还没建，没什么要停的`);
  if (only) return say((await stop(only)) ? `停了：${only}` : `${only} 没在跑`);
  await stopAll();
  say(`lab 目录还在：${LAB}`);
}

async function rm() {
  const meta = readMeta() ?? die(`${LAB} 不是 lab.mjs 建的目录，不删`);
  await stopAll();
  fs.rmSync(LAB, { recursive: true, force: true });
  say(`删了 ${LAB}`);
  if (meta.db && meta.db.source !== "empty") say(`网盘上的 /${meta.db.dir} 要是建过，得自己去删`);
}

/* ------------------------------- 入口 ------------------------------- */

// lab 目录里有网盘 cookie 和口令：建出来的东西只有自己能读
process.umask(0o077);

const COMMANDS = { db, mkdir, key, up, web, api, shot, log, telegram, status, down, rm };
const [command, ...rest] = process.argv.slice(2);
try {
  if (!command || ["help", "-h", "--help"].includes(command)) console.log(HELP);
  else if (Object.hasOwn(COMMANDS, command)) await COMMANDS[command](rest);
  else if (["openlist", "pansou", "cd2", "emby"].includes(command)) {
    const o = options(rest, { pull: { type: "boolean" } }, 1);
    await service(command, o._[0], { pull: o.pull });
  } else die(`没有「${command}」这个命令。用法见 scripts/lab.mjs help`);
} catch (err) {
  // 只打说法，不打整个错误对象：里面可能带着请求头
  console.error(err instanceof LabError ? `✗ ${err.message}` : `✗ ${err.stack ?? err}`);
  process.exitCode = 1;
}
