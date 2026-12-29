/**
 * lab 用的外部服务：OpenList、PanSou、CloudDrive2、Emby 的容器。
 * up 可以重复跑：容器已经在就不重起；后端开着的话，顺手把它接到 lab 后端上。
 */
import { randomBytes } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { call, must } from "./api.mjs";
import { die, ensureLab, file, LAB, PORTS, portInUse, readMeta, readText, REPO, running, say, sleep, waitHttp, writeMeta, writeSecret } from "./core.mjs";

/* ------------------------------- Docker ------------------------------- */

/** 带着 lab 目录：只停这个 lab 起的 */
const LABEL = `openstrm-lab=${LAB}`;

const docker = (args, opts = {}) => execFileSync("docker", args, { encoding: "utf8", ...opts }).trim();
const dockerOk = (args) => spawnSync("docker", args, { stdio: "ignore" }).status === 0;

async function needDocker() {
  if (dockerOk(["info"])) return;
  if (process.platform !== "darwin") die("Docker 没在跑");
  say("Docker Desktop 没开，起一下");
  spawnSync("open", ["-ga", "Docker"]);
  for (let i = 0; i < 60; i++) {
    await sleep(2000);
    if (dockerOk(["info"])) return writeMeta({ startedDocker: true });
  }
  die("等了两分钟 Docker 还没就绪");
}

/** 镜像不在本机就停下：要下载得明着加 --pull */
function needImage(image, pull) {
  if (dockerOk(["image", "inspect", image])) return;
  if (!pull) die(`本机没有镜像 ${image}，加 --pull 才会去下载`);
  say(`拉镜像 ${image}`);
  execFileSync("docker", ["pull", image], { stdio: ["ignore", process.stderr, process.stderr] });
}

/** 这个名字的容器现在怎么样；没有是 null。owner 是起它的那个 lab 目录 */
function inspect(name) {
  const r = spawnSync("docker", ["inspect", "-f", '{{.State.Running}}\t{{index .Config.Labels "openstrm-lab"}}', name], { encoding: "utf8" });
  if (r.status !== 0) return null;
  const [up, owner] = r.stdout.trim().split("\t");
  return { up: up === "true", owner };
}
const containerUp = (name) => inspect(name)?.up === true;

/** 起一个只绑本机的容器。口令这类经 env 传给 docker 进程、命令行里只写变量名，ps 里看不到 */
async function runContainer(name, image, { port, inner, secrets = {}, args = [], pull }) {
  const now = inspect(name);
  if (now?.up && now.owner !== LAB) die(`${name} 已经在跑，是另一个 lab 目录（${now.owner || "不是 lab.mjs"}）起的，先在那边 down`);
  if (now?.up) return false;
  needImage(image, pull);
  if (await portInUse(port)) die(`端口 ${port} 被占着，换一个：LAB_*_PORT（见 help）`);
  spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" });
  docker(
    ["run", "-d", "--name", name, "--label", LABEL, "-p", `127.0.0.1:${port}:${inner}`, ...Object.keys(secrets).flatMap((k) => ["-e", k]), ...args, image],
    { env: { ...process.env, ...secrets } },
  );
  return true;
}

/** 挂进容器的目录。容器里的进程不一定是 root，放开写权限；外面一层 lab 目录是 700，别人进不来 */
function bindDir(...parts) {
  const dir = file(...parts);
  fs.mkdirSync(dir, { recursive: true });
  fs.chmodSync(dir, 0o777);
  return dir;
}

const containerLog = (name) => spawnSync("docker", ["logs", "--tail", "15", name], { encoding: "utf8" });
async function ready(name, url, seconds = 60) {
  if (await waitHttp(url, { seconds, alive: () => containerUp(name) })) return;
  const { stdout, stderr } = containerLog(name);
  die(`${name} 没就绪，容器日志最后几行：\n${stdout}${stderr}`);
}

/** 后端没开就没得接：再跑一次 up 就会接上 */
function backendUp(command) {
  if (running("backend")) return true;
  say(`后端没开，先不接。起了后端再跑一次 scripts/lab.mjs ${command} 就会接上`);
  return false;
}

/** 按名字加账号，已经有了就更新 */
async function putAccount(account) {
  const res = await call("POST", "/api/account", account);
  if (res.status === 409) await must("PUT", "/api/account", account);
  else if (res.status >= 300) die(`加账号失败（${res.status}）：${res.body?.message}`);
}

/* ------------------------------- OpenList ------------------------------- */

const OPENLIST = "openstrm-lab-openlist";

async function openlistUp({ pull }) {
  ensureLab();
  await needDocker();
  if (!readText("openlist/password.txt")) writeSecret("openlist/password.txt", randomBytes(12).toString("hex"));
  const password = readText("openlist/password.txt");
  const base = `http://127.0.0.1:${PORTS.openlist}`;

  // 放两个占位文件，接上就有东西可列
  const media = bindDir("openlist", "media");
  for (const f of ["movies/示例电影 (2024)/示例电影 (2024) - 1080p.mkv", "tv/示例剧集 (2024)/Season 1/示例剧集 - S01E01.mkv"]) {
    if (fs.existsSync(path.join(media, f.split("/")[0]))) continue;
    fs.mkdirSync(path.join(media, path.dirname(f)), { recursive: true });
    fs.writeFileSync(path.join(media, f), "placeholder");
  }
  spawnSync("chmod", ["-R", "a+rwX", media]);

  const fresh = await runContainer(OPENLIST, "openlistteam/openlist:latest", {
    port: PORTS.openlist,
    inner: 5244,
    pull,
    // v4.2.9 起首次启动不自动建 admin，要靠这个变量；v4.1 起默认不是 root 跑，挂进去的目录写不了
    secrets: { OPENLIST_ADMIN_PASSWORD: password },
    args: ["-e", "PUID=0", "-e", "PGID=0", "-v", `${bindDir("openlist", "data")}:/opt/openlist/data`, "-v", `${media}:/media`],
  });
  await ready(OPENLIST, `${base}/ping`);

  let token = "";
  const admin = async (method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: { "content-type": "application/json", ...(token ? { authorization: token } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const json = await res.json();
    // 出错也回 HTTP 200，看里面的 code
    if (json.code !== 200) die(`OpenList ${url} 回了 ${json.code}：${json.message}`);
    return json.data;
  };
  token = (await admin("POST", "/api/auth/login", { username: "admin", password })).token;
  const mounted = ((await admin("GET", "/api/admin/storage/list")).content ?? []).some((s) => s.mount_path === "/lab");
  if (!mounted) {
    // addition 是字符串套 JSON
    await admin("POST", "/api/admin/storage/create", { mount_path: "/lab", driver: "Local", order: 0, remark: "", addition: JSON.stringify({ root_folder_path: "/media" }) });
  }
  // 不关「签名所有」的话，/d/ 直链不带签名打不开，Emby、strm 就放不了
  const sign = await admin("GET", "/api/admin/setting/get?key=sign_all");
  if (sign.value !== "false") await admin("POST", "/api/admin/setting/save", [{ ...sign, value: "false" }]);

  say(`OpenList ${fresh ? "起好了" : "已经在跑"}：${base}（admin，口令在 ${file("openlist/password.txt")}）`);
  say(`本地存储挂在 /lab，对应 ${media}，往里放文件就行`);
  if (backendUp("openlist up")) {
    await putAccount({ accountType: "openlist", name: "lab-openlist", url: base, account: "admin", password });
    const check = await must("POST", "/api/account/check", { name: "lab-openlist" });
    if (!check.ok) die(`账号接上了，但检测没过：${check.message}`);
    say("已接到 lab 后端：账号 lab-openlist");
  }
}

/* ------------------------------- PanSou ------------------------------- */

const PANSOU = "openstrm-lab-pansou";
const PANSOU_COMPOSE = "https://raw.githubusercontent.com/fish2018/pansou/refs/heads/main/docker-compose.yml";

/**
 * 纯接口的版本，自己不带频道和插件，名单写在上游的 compose 里、会更新。只从里面取环境变量，容器自己起：
 * 上游那份监听所有网卡、开机自启、名字固定叫 pansou（会和你自己部署的撞）。它以后加什么挂载也带不进来。
 * 下载一次就留在 lab 目录：换频道、走代理（PROXY=socks5://host.docker.internal:端口）改那份文件里的环境变量，要更新就删掉它
 */
async function pansouEnv() {
  const compose = file("pansou", "docker-compose.yml");
  if (!fs.existsSync(compose)) {
    const res = await fetch(PANSOU_COMPOSE, { signal: AbortSignal.timeout(30_000) }).catch((err) => die(`下载 PanSou 的频道和插件名单失败：${err.message}。浏览器打开 ${PANSOU_COMPOSE}，存成 ${compose} 也行`));
    if (!res.ok) die(`下载 PanSou 的频道和插件名单失败：HTTP ${res.status}`);
    fs.mkdirSync(path.dirname(compose), { recursive: true });
    fs.writeFileSync(compose, await res.text());
  }
  const config = JSON.parse(docker(["compose", "-f", compose, "config", "--format", "json"], { stdio: ["ignore", "pipe", "ignore"] }));
  const env = config.services?.pansou?.environment;
  if (!env?.CHANNELS || !env?.ENABLED_PLUGINS) die(`上游的 compose 换了写法，看一眼 ${compose}`);
  return { ...env, PORT: "8888" };
}

async function pansouUp({ pull }) {
  ensureLab();
  await needDocker();
  const env = await pansouEnv();
  const base = `http://127.0.0.1:${PORTS.pansou}`;
  const fresh = await runContainer(PANSOU, "ghcr.io/fish2018/pansou:latest", {
    port: PORTS.pansou,
    inner: 8888,
    pull,
    args: Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
  });
  await ready(PANSOU, `${base}/api/health`);
  const health = await (await fetch(`${base}/api/health`)).json();
  say(`PanSou ${fresh ? "起好了" : "已经在跑"}：${base}（${health.channels?.length ?? 0} 个频道、${health.plugins?.length ?? 0} 个插件）`);
  if (backendUp("pansou up")) {
    await must("PUT", "/api/settings", { pansou: { baseUrl: base } });
    await must("POST", "/api/resource/status", {});
    say("已接到 lab 后端：设置页「资源搜索」");
  }
}

/* ------------------------------- CloudDrive2 ------------------------------- */

const CD2 = "openstrm-lab-cd2";

async function cd2Up({ pull }) {
  ensureLab();
  await needDocker();
  const base = `http://127.0.0.1:${PORTS.cd2}`;
  const local = bindDir("cd2", "local");
  const fresh = await runContainer(CD2, "cloudnas/clouddrive2:latest", {
    port: PORTS.cd2,
    inner: 19798,
    pull,
    // 只挂 /Config 不够：不给 CLOUDDRIVE_HOME，登录、授权、令牌都留在容器层里，删容器就没了
    args: ["-e", "CLOUDDRIVE_HOME=/Config", "-v", `${bindDir("cd2", "config")}:/Config`, "-v", `${local}:/local`],
  });
  await ready(CD2, base, 90);
  say(`CloudDrive2 ${fresh ? "起好了" : "已经在跑"}：${base}`);
  say(`下面几步要在它的网页上手动做：
  1. 登录 CloudDrive2 的账号
  2. 加一个本地文件夹：/local（对应 ${local}）；要接真网盘就在这里扫码
  3. 设置里生成 API 令牌，勾：列出文件、读取文件、创建文件夹、重命名、移动、复制、删除、获取传输任务
  4. lab 后端的账户页加一个 CloudDrive2 账号，地址填 ${base}，令牌填刚生成的`);
}

/* ------------------------------- Emby ------------------------------- */

/** 转给 scripts/emby-lab.sh（proxy.e2e.ts 用的就是它），目录和端口换成 lab 的 */
async function emby(sub, { pull }) {
  if (!["up", "main", "down"].includes(sub)) die("用法：scripts/lab.mjs emby up|main|down");
  if (sub !== "down") {
    ensureLab();
    await needDocker();
    // 镜像名和 emby-lab.sh 的默认值是同一个；设了 EMBY_IMAGE 的两边都跟着它
    needImage(sub === "up" ? process.env.EMBY_IMAGE || "emby/embyserver:latest" : "nginx:1.27.1", pull);
  }
  execFileSync("bash", [path.join(REPO, "scripts", "emby-lab.sh"), sub], {
    cwd: REPO,
    stdio: ["ignore", process.stderr, process.stderr],
    env: { ...process.env, LAB_DIR: file("emby"), EMBY_PORT: String(PORTS.emby) },
  });
}

/* ------------------------------- 统一入口 ------------------------------- */

const UP = { openlist: openlistUp, pansou: pansouUp, cd2: cd2Up };
const NAMES = { openlist: OPENLIST, pansou: PANSOU, cd2: CD2 };

export async function service(name, sub, opts) {
  if (name === "emby") return emby(sub, opts);
  if (sub === "up") return UP[name](opts);
  if (sub !== "down") die(`用法：scripts/lab.mjs ${name} up|down`);
  const hit = dockerOk(["info"]) && inspect(NAMES[name])?.owner === LAB;
  if (hit) docker(["rm", "-f", NAMES[name]]);
  say(hit ? `${name} 停了，数据还在 ${file(name)}` : `${name} 没在跑`);
}

/** 这个 lab 起的容器 */
export function labContainers() {
  if (!dockerOk(["info"])) return [];
  const own = docker(["ps", "-a", "--filter", `label=${LABEL}`, "--format", "{{.Names}}\t{{.Status}}"]);
  // emby-lab.sh 起的没有标签，按名字认；数据在这个 lab 目录里才算
  const emby = fs.existsSync(file("emby")) ? docker(["ps", "-a", "--filter", "name=^(nginx-)?emby-lab$", "--format", "{{.Names}}\t{{.Status}}"]) : "";
  return [own, emby]
    .flatMap((text) => text.split("\n"))
    .filter(Boolean)
    .map((line) => ({ name: line.split("\t")[0], status: line.split("\t")[1] }));
}

/** 停掉自己起的容器。Docker Desktop 也是 lab 起的、又没有别的容器在跑，就一起退了 */
export async function stopServices() {
  const names = labContainers().map((c) => c.name);
  if (names.some((n) => n.includes("emby-lab"))) await emby("down", {});
  const own = names.filter((n) => !n.includes("emby-lab"));
  if (own.length > 0) docker(["rm", "-f", ...own]);
  if (readMeta()?.startedDocker && dockerOk(["info"])) {
    if (docker(["ps", "-q"])) say("还有别的容器在跑，Docker Desktop 不退");
    else {
      spawnSync("docker", ["desktop", "stop"], { stdio: "ignore" });
      say("Docker Desktop 退了（它是 lab 起的）");
    }
    writeMeta({ startedDocker: false });
  }
  return names;
}
