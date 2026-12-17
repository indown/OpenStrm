import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, it } from "node:test";
import { sqlite } from "../../db/client.js";
import { KEY } from "../../db/keys.js";
import { insertAccount, listAccounts } from "../../db/repositories/accounts.js";
import { isSetupPending, readAuthConfig, resolveJwtSecret } from "../../db/repositories/auth.js";
import { readSetupState } from "../../services/setup/state.js";
import { writeKv } from "../../db/repositories/life.js";
import { patchAppSettings, readAppSettings } from "../../db/repositories/settings.js";
import { getTask, listTasks } from "../../db/repositories/tasks.js";
import { seedIfEmpty } from "../../db/seed.js";
import { CONFIG_DIR } from "../../paths.js";
import { setDriveProviderFactory } from "../../services/drive/registry.js";
import { verifyPassword } from "../../services/password.js";
import { FakeDrive } from "../fake-drive.js";
import { labProblem } from "./guard.js";
import { KEEP_GROUPS, KEEP_NAMES, labDirs, prepareLab } from "./prepare.js";

process.env.OPENSTRM_LAB = "1";

const tables = (): string[] =>
  (sqlite.prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%'").all() as Array<{ name: string }>)
    .map((r) => r.name)
    .filter((n) => n !== "__drizzle_migrations");
const count = (table: string): number => (sqlite.prepare(`select count(*) as n from "${table}"`).get() as { n: number }).n;
const settingKeys = (): string[] => (sqlite.prepare("select key from settings order by key").all() as Array<{ key: string }>).map((r) => r.key);

/** 按表结构造一行：NOT NULL 又没默认值的列才填。以后新加的表不用改这里也会被塞上 */
function fillEveryTable(): void {
  sqlite.pragma("foreign_keys = OFF");
  for (const table of tables()) {
    if (table === "settings" || table === "accounts") continue;
    const cols = (sqlite.prepare(`pragma table_info("${table}")`).all() as Array<{ name: string; type: string; notnull: number; dflt_value: string | null; pk: number }>).filter(
      (c) => (c.notnull && c.dflt_value === null) || (c.pk && !/int/i.test(c.type)),
    );
    sqlite
      .prepare(`insert into "${table}" (${cols.map((c) => `"${c.name}"`).join(", ")}) values (${cols.map(() => "?").join(", ")})`)
      .run(...cols.map((c) => (/int|real|num/i.test(c.type) ? 1 : `prod-${c.name}`)));
  }
  sqlite.pragma("foreign_keys = ON");
}

const BOT = "prod-bot-token-do-not-leak";

/** 一台用了很久的生产库：每张表都有东西，会自己动的设置全开着，运行状态里有没办完的事 */
async function seedProduction(): Promise<void> {
  sqlite.pragma("foreign_keys = OFF");
  for (const t of tables()) sqlite.prepare(`delete from "${t}"`).run();
  await seedIfEmpty();
  fillEveryTable();
  insertAccount({ accountType: "quark", name: "夸克", cookie: "quark-cookie" });
  insertAccount({ accountType: "115", name: "主号", cookie: "115-cookie" });
  patchAppSettings({
    "user-agent": "prod-ua",
    strmExtensions: [".mkv"],
    downloadExtensions: [".nfo"],
    throttle: { requestsPerSecond: 1, requestConcurrency: 1, downloadConcurrency: 1 },
    telegram: { botToken: BOT, chatId: "1", pollingEnabled: true },
    emby: { url: "http://prod-emby:8096", apiKey: "prod-emby-key" },
    lifeMonitor: { enabled: true },
    agent: { enabled: true } as never,
    update: { enabled: true },
    openlistCopy: { account: "nas", dstDir: "/hdd" },
    tmdb: { apiKey: "prod-tmdb", language: "zh-CN" },
    hdhive: { apiKey: "prod-hdhive" },
    pansou: { baseUrl: "http://prod-pansou" },
    organize: { templates: { movie: "{title}" } } as never,
    subscribe: { prefer: "1080p" },
    将来某个会自己动的功能: { enabled: true },
  });
  for (const key of [KEY.copyQueue, KEY.offlineFollowups, KEY.lifeCursor("主号"), KEY.metaMassDelete("t"), KEY.accountHealth, KEY.updateState, KEY.librarySearchTextVersion]) {
    writeKv(key, { prod: true });
  }
  resolveJwtSecret();
}

beforeEach(async () => {
  setDriveProviderFactory(null);
  await seedProduction();
});

describe("隔离库：只留账号和读写网盘要的设置", () => {
  it("每一张表都清空，只剩账号和两个 lab 任务", async () => {
    const before = Object.fromEntries(tables().map((t) => [t, count(t)]));
    assert.ok(Object.values(before).every((n) => n > 0), "前提：每张表都塞上了东西");

    const r = await prepareLab({ dir: "lab1215" });
    assert.deepEqual(
      tables().filter((t) => count(t) > 0),
      ["settings", "accounts", "tasks"].sort((a, b) => tables().indexOf(a) - tables().indexOf(b)),
    );
    assert.deepEqual(listAccounts().map((a) => a.name).sort(), ["主号", "夸克"].sort());
    assert.equal((listAccounts().find((a) => a.name === "主号") as { cookie: string }).cookie, "115-cookie", "账号原样留着，不然连不上网盘");
    // 默认建在 115 账号上，不是库里排第一的那个
    assert.deepEqual(
      listTasks().map((t) => [t.id, t.account, t.originPath, t.targetPath, t.cronExpression, t.organize?.mode]),
      [
        ["lab-movies", "主号", "lab1215/movies", "lab1215/movies", undefined, "review"],
        ["lab-tv", "主号", "lab1215/tv", "lab1215/tv", undefined, "review"],
      ],
    );
    assert.equal(r.cleared.tasks, 1);
    assert.equal(r.cleared.subscriptions, 1);
    assert.equal(r.migrations.before, r.migrations.after, "测试库本来就是最新的");
  });

  it("设置回到全新安装的样子，只有名单里的几项沿用；没见过的键和运行状态都不留", async () => {
    await prepareLab({ dir: "lab1215" });
    assert.deepEqual(settingKeys(), [
      KEY.seededMarker,
      "app.downloadExtensions",
      "app.emby",
      "app.library",
      "app.strmExtensions",
      "app.telegram",
      "app.throttle",
      "app.tmdb",
      "app.user-agent",
      "auth.mustChangePassword",
      "auth.password",
      "auth.setupPending",
      "auth.username",
      KEY.setupState,
    ]);
    assert.deepEqual([isSetupPending(), readSetupState().guide], [false, "skipped"], "账号和任务都建好了，打开就是管理界面，不进引导");
    const s = readAppSettings();
    assert.equal(s["user-agent"], "prod-ua");
    assert.deepEqual(s.strmExtensions, [".mkv"]);
    assert.equal(s.throttle?.requestsPerSecond, 1);
    assert.equal(s.tmdb?.apiKey, "prod-tmdb", "测试用的 TMDB 令牌和 115 cookie 一样跟着带过来");
    assert.equal(count("tmdb_cache"), 0);
    assert.deepEqual(s.emby, {}, "默认值里那个指着本机 Emby 的地址也不要");
    assert.equal(s.telegram?.botToken, "");
    assert.equal(s.library?.patrol, false, "缺省是开的，得明着关");
  });

  it("口令换成随机的、旧令牌作废，删掉的密钥不留在库文件里", async () => {
    const secret = resolveJwtSecret();
    const inFile = (text: string) => fs.readFileSync(path.join(CONFIG_DIR, "openstrm.db")).includes(text);
    // 写满几十页：只有一两行的话，删掉的那页马上被后面的写入盖掉，看不出空闲页里还留着东西
    for (let i = 0; i < 300; i++) writeKv(KEY.lifeCursor(`旧账号${i}`), { token: `${BOT}-${"x".repeat(200)}` });
    sqlite.pragma("wal_checkpoint(TRUNCATE)");
    assert.equal(inFile(BOT), true, "前提：清之前文件里真有");
    const { password } = await prepareLab({ dir: "lab1215" });
    const auth = readAuthConfig();
    assert.equal(auth.username, "admin");
    assert.equal(auth.mustChangePassword, false);
    assert.equal(await verifyPassword(password, String(auth.password)), true);
    assert.notEqual(resolveJwtSecret(), secret);
    assert.equal(inFile(BOT), false);
    assert.equal(inFile("prod-emby-key"), false);
  });

  it("--keep：点名的那组连缓存、运行状态一起留，没点名的照清", async () => {
    await prepareLab({ dir: "lab1215", keep: ["tmdb", "library"] });
    for (const t of [...KEEP_GROUPS.tmdb.tables, ...KEEP_GROUPS.library.tables]) assert.equal(count(t), 1, t);
    assert.ok(settingKeys().includes(KEY.librarySearchTextVersion));
    assert.equal(readAppSettings().library?.patrol, false, "留了收藏夹也不让它自己去巡检");
    assert.equal(readAppSettings().pansou, undefined);
    assert.equal(count("organize_matches"), 0);
  });

  it("--keep 写错了（包括故意不给留的）：什么都还没动就停下", async () => {
    await assert.rejects(prepareLab({ dir: "lab1215", keep: ["telegram"] as never }), /不认识 telegram，能留的有：tmdb/);
    assert.equal(count("subscriptions"), 1);
  });

  it("--keep 的每一组都指着真有的表", () => {
    for (const name of KEEP_NAMES) {
      for (const t of (KEEP_GROUPS[name] as { tables?: string[] }).tables ?? []) assert.ok(tables().includes(t), `${name}：没有 ${t} 这张表`);
    }
  });

  it("--account 指定账号；写错了说清有哪些；目录只能是根下的一层", async () => {
    await assert.rejects(prepareLab({ dir: "lab1215", account: "没有" }), /没有叫「没有」的账号.*夸克/);
    await assert.rejects(prepareLab({ dir: "tv/lab" }), /根目录下的一层/);
    await assert.rejects(prepareLab({ dir: "/" }), /根目录下的一层/);
    await prepareLab({ dir: "lab1215", account: "夸克" });
    assert.equal(getTask("lab-tv")?.accountType, "quark");
  });

  it("没有账号的库（--empty）：不建任务", async () => {
    sqlite.exec("delete from accounts");
    assert.deepEqual((await prepareLab({ dir: "lab1215" })).tasks, []);
    assert.equal(listTasks().length, 0);
  });
});

describe("隔离库：只在 lab 目录上动手", () => {
  it("没有 lab.mjs 给的标记、没给 CONFIG_DIR、指着仓库的 config（包括经链接指过去）都拒绝", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lab-guard-"));
    const repoConfig = path.join(dir, "config");
    const link = path.join(dir, "link");
    fs.mkdirSync(repoConfig);
    fs.symlinkSync(repoConfig, link);
    try {
      assert.match(labProblem({ CONFIG_DIR: path.join(dir, "lab") }, repoConfig) ?? "", /lab\.mjs/);
      assert.match(labProblem({ OPENSTRM_LAB: "1" }, repoConfig) ?? "", /拒绝/);
      assert.match(labProblem({ OPENSTRM_LAB: "1", CONFIG_DIR: repoConfig }, repoConfig) ?? "", /拒绝/);
      assert.match(labProblem({ OPENSTRM_LAB: "1", CONFIG_DIR: link }, repoConfig) ?? "", /拒绝/);
      assert.equal(labProblem({ OPENSTRM_LAB: "1", CONFIG_DIR: path.join(dir, "lab") }, repoConfig), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("lab 任务的网盘目录", () => {
  it("不带 create 只看不动；create 建出来，再跑一次什么都不建", async () => {
    await prepareLab({ dir: "lab1215", account: "主号" });
    const drive = new FakeDrive("115", listAccounts().find((a) => a.name === "主号")!);
    setDriveProviderFactory(() => drive);

    const paths = ["/lab1215", "/lab1215/movies", "/lab1215/tv"];
    assert.deepEqual((await labDirs({ create: false })).map((d) => [d.account, d.path, d.state]), paths.map((p) => ["主号", p, "missing"]));
    assert.equal(drive.calls.mkdir, 0);

    assert.deepEqual((await labDirs({ create: true })).map((d) => [d.path, d.state]), paths.map((p) => [p, "created"]));
    assert.equal(drive.calls.mkdir, 3);
    assert.deepEqual((await labDirs({ create: true })).map((d) => d.state), ["exists", "exists", "exists"]);
    assert.equal(drive.calls.mkdir, 3);
    // 115 刚建的目录按路径要几分钟才查得到：全程按 id 列着走
    assert.equal(drive.calls.resolvePath, 0);
  });
});
