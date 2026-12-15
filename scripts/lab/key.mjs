/**
 * 把测试用的凭据记进本地库（config/openstrm.db），以后 lab.mjs db 拷库就带上，不用每次再要。
 *
 * 由凭据的主人自己跑。内容从剪贴板来（或者管道接标准输入），不出现在命令行和输出里，只说长度这类特征。
 * 先在线核一次（只读），用不了就不写；写之前整库备份，只改那一个字段，读回来对过再清空剪贴板。
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { die, REPO, say } from "./core.mjs";

/** 只说错误的类型和代号：整个错误对象里可能带着请求头 */
async function ask(url, headers) {
  try {
    const res = await fetch(url, { headers: { Accept: "application/json", ...headers }, signal: AbortSignal.timeout(20_000) });
    return { ok: res.ok, status: res.status, body: await res.json().catch(() => ({})) };
  } catch (err) {
    return die(`在线核对没连上（${err.cause?.code ?? err.name}），没有写入`);
  }
}

const setting = (db, key) => JSON.parse(db.prepare("select value from settings where key = ?").get(key)?.value ?? "null");

/* ------------------------------- TMDB ------------------------------- */

const tmdb = {
  what: "TMDB 的 API 读访问令牌",
  parse(raw) {
    const token = raw.trim().replace(/^(authorization:\s*)?bearer\s+/i, "");
    if (/^[0-9a-f]{32}$/i.test(token)) die("这是 32 位的 v3 API Key，OpenStrm 用不了。要的是同一页上的「API 读访问令牌」（API Read Access Token），eyJ 开头、很长的那串");
    if (!/^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) die("这不像 TMDB 的 API 读访问令牌：它是 eyJ 开头、中间有两个点的一长串");
    return token;
  },
  describe: (token) => `${token.length} 个字符`,
  async check(token) {
    const { ok, status, body } = await ask("https://api.themoviedb.org/3/authentication", { Authorization: `Bearer ${token}` });
    if (!ok) die(`TMDB 不认这个令牌（HTTP ${status}：${body.status_message ?? ""}），没有写入`);
  },
  locate(db) {
    const current = setting(db, "app.tmdb");
    return {
      name: "设置里的 TMDB 令牌",
      value: current?.apiKey,
      write: (token) =>
        db
          .prepare("insert into settings (key, value) values ('app.tmdb', ?) on conflict (key) do update set value = excluded.value, updated_at = unixepoch()")
          .run(JSON.stringify({ language: "zh-CN", ...current, apiKey: token })),
    };
  },
};

/* ------------------------------- 115 ------------------------------- */

/** UID 中段是登录端。网页版（A1）的列得了目录，但跑不了同步和直链，见 plans/drive-notes.md「cookie 和登录端绑定」 */
const ENDS = { D1: "iOS App", F1: "安卓 App", I1: "电视端", R1: "微信小程序", R2: "支付宝小程序" };
const field = (cookie, key) => new RegExp(`(?:^|[;\\s])${key}=([^;\\s]+)`).exec(cookie)?.[1];
const endOf = (cookie) => field(cookie, "UID")?.split("_")[1] ?? "?";

const cookie115 = {
  what: "115 的 cookie",
  parse(raw) {
    const cookie = raw
      .trim()
      .replace(/^cookie\s*:\s*/i, "")
      .split(/[;\r\n]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .join("; ");
    if (!/^[\x20-\x7e]+$/.test(cookie) || cookie.length > 8192) die("这不像 cookie（有非 ASCII 字符，或者太长），看看复制的是不是 Cookie 那一行");
    for (const key of ["UID", "CID", "SEID"]) if (!field(cookie, key)) die(`缺 ${key}=：115 的 cookie 至少要有 UID、CID、SEID`);
    if (endOf(cookie) === "A1") die("这是网页版登录的 cookie（UID 中段 A1），跑不了同步任务，要 App 端的");
    return cookie;
  },
  describe: (cookie) => `${ENDS[endOf(cookie)] ?? `认不出的登录端（${endOf(cookie)}）`}，${cookie.length} 个字符，${field(cookie, "KID") ? "有" : "没有"} KID`,
  async check(cookie, db) {
    const { body } = await ask("https://webapi.115.com/files?cid=0&offset=0&limit=1&show_dir=1", { Cookie: cookie, "User-Agent": setting(db, "app.user-agent") ?? "Mozilla/5.0" });
    if (body.state !== true) die(`115 说这份 cookie 用不了（${body.errno ?? ""} ${body.error ?? body.message ?? ""}），没有写入`);
  },
  locate(db, account) {
    const all = db.prepare("select name, data from accounts where account_type = '115' order by name").all();
    const names = all.map((a) => a.name).join("、") || "一个都没有";
    if (account === undefined && all.length > 1) die(`库里有几个 115 账号（${names}），用 --account 说是哪个`);
    const hit = account === undefined ? all[0] : all.find((a) => a.name === account);
    if (!hit) die(`没有${account === undefined ? "" : `叫「${account}」的`} 115 账号，库里有：${names}`);
    const data = JSON.parse(hit.data);
    return {
      name: `账号「${hit.name}」的 cookie`,
      value: data.cookie,
      write: (cookie) => db.prepare("update accounts set data = ?, updated_at = unixepoch() where name = ?").run(JSON.stringify({ ...data, cookie }), hit.name),
    };
  },
};

/* ------------------------------- 统一流程 ------------------------------- */

const KINDS = { tmdb, 115: cookie115 };

function clipboard() {
  const r = spawnSync("pbpaste", { encoding: "utf8" });
  if (r.error) die("读不了剪贴板（只支持 macOS）。别的系统把内容接到标准输入：… | scripts/lab.mjs key <哪一种> -");
  return r.stdout;
}

export async function saveKey(name, { to, account, stdin }) {
  const kind = KINDS[name] ?? die("用法：scripts/lab.mjs key tmdb|115 [-]");
  const file = path.resolve(to ?? path.join(REPO, "config", "openstrm.db"));
  if (!fs.existsSync(file)) die(`没有 ${file}`);

  const raw = stdin ? fs.readFileSync(0, "utf8") : clipboard();
  if (!raw.trim()) die(`${stdin ? "标准输入" : "剪贴板"}是空的，先把 ${kind.what}复制好`);
  const value = kind.parse(raw);
  say(`拿到 ${kind.what}：${kind.describe(value)}`);

  // 后端开着的话，它可能正要写同一行（夸克、OpenList 会把换新的凭据写回来）
  const holders = spawnSync("lsof", ["-t", file], { encoding: "utf8" }).stdout?.split(/\s+/).filter(Boolean) ?? [];
  if (holders.length > 0) die(`库正被进程 ${holders.join("、")} 开着（OpenStrm 在跑？），停掉再来`);

  const db = new DatabaseSync(file);
  try {
    const target = kind.locate(db, account);
    await kind.check(value, db);
    say("在线核对过，能用");
    if (target.value === value) say(`和库里存的一样，没改：${target.name}`);
    else {
      const stamp = new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
      const saved = `${file}.bak-${stamp}`;
      await backup(db, saved);
      fs.chmodSync(saved, 0o600);
      target.write(value);
      if (kind.locate(db, account).value !== value) die(`写完读回来对不上，用备份恢复：${saved}`);
      say(`记好了：${target.name}（${file}，只改了这一项）`);
      say(`改之前的整库备份：${saved}，里面也有凭据，不要了就删`);
    }
  } finally {
    db.close();
  }
  if (!stdin) {
    spawnSync("pbcopy", { input: "" });
    say("剪贴板清空了");
  }
}
