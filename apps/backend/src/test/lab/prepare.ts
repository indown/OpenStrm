/**
 * 真机用的隔离库（scripts/lab.mjs db）：把配置库的拷贝清成「全新安装 + 账号」。
 *
 * 按「留什么」来，不按「关什么」来：迁移跑完以后所有表清空、所有设置删掉，重新写一遍默认值，再把名单里的放回来。
 * 这样以后新加的表、新加的设置默认就在「清空」那一边。后端一起来会接着推的东西（云下载回执、复制队列、
 * 没传完的元数据上传、追更、订阅、监控游标）跟着全没了，lab 后端不会替生产再做一遍。
 */
import { randomBytes } from "node:crypto";
import type { AccountInfo, AppSettings, TaskDefinition } from "@openstrm/shared";
import { sqlite } from "../../db/client.js";
import { initDb } from "../../db/migrate.js";
import { seedIfEmpty } from "../../db/seed.js";
import { listAccounts } from "../../db/repositories/accounts.js";
import { writeAuthPassword } from "../../db/repositories/auth.js";
import { readKv, writeKv } from "../../db/repositories/life.js";
import { patchAppSettings, readAppSettings } from "../../db/repositories/settings.js";
import { listTasks, replaceTasks } from "../../db/repositories/tasks.js";
import { providerForTask } from "../../services/drive/registry.js";
import { patchSetupState } from "../../services/setup/state.js";
import { normalizePath, splitPath } from "../../services/drive/types.js";
import { assertLab } from "./guard.js";

/** 一直留着的设置：读写网盘、认片要用，自己不会动，也碰不到生产 */
const ALWAYS: Array<keyof AppSettings> = ["user-agent", "strmExtensions", "downloadExtensions", "throttle", "tmdb"];

interface KeepGroup {
  settings?: Array<keyof AppSettings>;
  tables?: string[];
  /** 不带 app. 的运行状态，按前缀 */
  state?: string;
}

/**
 * `--keep` 能点名多留的。会连到生产的（Telegram、Emby、网盘监控、智能体、复制引擎）故意不给选：
 * 要验它们就在 lab 里另配一份
 */
export const KEEP_GROUPS = {
  /** 只是缓存，令牌本来就留着。默认清掉：验整理、订阅时拿到的才是 TMDB 现在的样子 */
  tmdb: { tables: ["tmdb_cache"] },
  organize: { settings: ["organize"], tables: ["organize_matches", "organize_skips"] },
  /** state 一起留：少了版本号，启动时会把整个收藏夹重算一遍 */
  library: { tables: ["media_library", "library_nodes", "library_shares", "library_units", "library_saves"], state: "library." },
  pansou: { settings: ["pansou"] },
  hdhive: { settings: ["hdhive"] },
} satisfies Record<string, KeepGroup>;

export type KeepName = keyof typeof KEEP_GROUPS;
export const KEEP_NAMES = Object.keys(KEEP_GROUPS) as KeepName[];

/** 默认值里有两样在 lab 里不能要：一个指着本机的 Emby，一个每天自己去查分享 */
const LAB_SETTINGS: Partial<AppSettings> = { emby: {}, library: { patrol: false } };

export interface PrepareOptions {
  /** lab 任务用的网盘目录（根目录下的一层），如 lab1215 */
  dir: string;
  /** lab 任务建在哪个账号上；不给取第一个 115 账号，没有 115 就取第一个 */
  account?: string;
  keep?: KeepName[];
}

export interface PrepareResult {
  /** 管理口令，换成临时随机的 */
  password: string;
  migrations: { before: number; after: number };
  accounts: Array<Pick<AccountInfo, "name" | "accountType">>;
  tasks: TaskDefinition[];
  /** 清掉的行数，0 行的不列 */
  cleared: Record<string, number>;
}

const tableNames = (): string[] =>
  (sqlite.prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%'").all() as Array<{ name: string }>)
    .map((r) => r.name)
    .filter((name) => name !== "__drizzle_migrations");

const rowCount = (table: string): number => (sqlite.prepare(`select count(*) as n from "${table}"`).get() as { n: number }).n;

/** 拷来的老库才有；全新的空库还没有这张表 */
function appliedMigrations(): number {
  const exists = sqlite.prepare("select 1 from sqlite_master where type = 'table' and name = '__drizzle_migrations'").get();
  return exists ? rowCount("__drizzle_migrations") : 0;
}

function pickAccount(accounts: AccountInfo[], name: string | undefined): AccountInfo | null {
  if (name === undefined) return accounts.find((a) => a.accountType === "115") ?? accounts[0] ?? null;
  const hit = accounts.find((a) => a.name === name);
  if (!hit) throw new Error(`没有叫「${name}」的账号，库里有：${accounts.map((a) => a.name).join("、") || "一个都没有"}`);
  return hit;
}

/** 电影、剧集各一个，不带 cron、整理先出预览 */
const labTasks = (account: AccountInfo, dir: string): TaskDefinition[] =>
  (["movies", "tv"] as const).map((kind) => ({
    id: `lab-${kind}`,
    account: account.name,
    accountType: account.accountType,
    originPath: `${dir}/${kind}`,
    targetPath: `${dir}/${kind}`,
    strmPrefix: "/lab",
    organize: { mode: "review", libraryType: kind === "tv" ? "tv" : "movie" },
  }));

export async function prepareLab(opts: PrepareOptions): Promise<PrepareResult> {
  assertLab();
  if (splitPath(opts.dir).length !== 1) throw new Error(`lab 目录只能是网盘根目录下的一层：${opts.dir}`);
  const unknown = (opts.keep ?? []).filter((name) => !KEEP_NAMES.includes(name));
  if (unknown.length > 0) throw new Error(`--keep 不认识 ${unknown.join("、")}，能留的有：${KEEP_NAMES.join("、")}`);

  // 先升级再清空：「用带生产数据形状的库跑一次升级」要的就是这一步
  const before = appliedMigrations();
  await initDb();
  const after = appliedMigrations();

  const account = pickAccount(listAccounts(), opts.account);
  const groups: KeepGroup[] = [...new Set(opts.keep ?? [])].map((name) => KEEP_GROUPS[name]);
  const keepTables = new Set(["accounts", ...groups.flatMap((g) => g.tables ?? [])]);

  const current = readAppSettings();
  const keptSettings = Object.fromEntries(
    [...ALWAYS, ...groups.flatMap((g) => g.settings ?? [])].filter((key) => current[key] !== undefined).map((key) => [key, current[key]]),
  );
  const statePrefixes = groups.flatMap((g) => g.state ?? []);
  const keptState = (sqlite.prepare("select key from settings").all() as Array<{ key: string }>)
    .filter(({ key }) => statePrefixes.some((prefix) => key.startsWith(prefix)))
    .map(({ key }) => [key, readKv(key)] as const);

  const cleared: Record<string, number> = {};
  // 整张表清空，不用管谁引用谁；外键开关在事务里改不了，所以放外面
  sqlite.pragma("foreign_keys = OFF");
  try {
    sqlite.transaction(() => {
      for (const table of tableNames()) {
        if (keepTables.has(table)) continue;
        const n = rowCount(table);
        if (n === 0) continue;
        sqlite.prepare(`delete from "${table}"`).run();
        // 设置下面会重新写默认值，行数没有意义
        if (table !== "settings") cleared[table] = n;
      }
    })();
  } finally {
    sqlite.pragma("foreign_keys = ON");
  }

  // settings 已经空了，「已初始化」的标记也没了：照全新安装写一遍默认值，再把要留的盖上去
  await seedIfEmpty();
  patchAppSettings({ ...keptSettings, ...LAB_SETTINGS });
  for (const [key, value] of keptState) writeKv(key, value);

  const password = randomBytes(12).toString("hex");
  await writeAuthPassword(password);
  // lab 里账号和任务都建好了，打开就该是管理界面。要看首次使用引导：lab.mjs api POST /api/setup/guide '{"guide":"open"}'
  patchSetupState({ guide: "skipped" });

  const tasks = account ? labTasks(account, opts.dir) : [];
  replaceTasks(tasks);

  // 删掉的 bot token、API key 还躺在空闲页里，整理一遍才真没了
  sqlite.exec("vacuum");
  sqlite.pragma("wal_checkpoint(TRUNCATE)");

  return {
    password,
    migrations: { before, after },
    accounts: listAccounts().map(({ name, accountType }) => ({ name, accountType })),
    tasks,
    cleared,
  };
}

export interface LabDir {
  account: string;
  path: string;
  state: "exists" | "missing" | "created";
}

/**
 * lab 任务的目录在网盘上有没有；create 才把缺的建出来。只建目录，别的都不碰。
 * 按目录 id 一层层列着走，不按路径问：115 刚建的目录要等几分钟，按路径才查得到 id（见 plans/drive-notes.md）
 */
export async function labDirs(opts: { create: boolean }): Promise<LabDir[]> {
  assertLab();
  const out: LabDir[] = [];
  const seen = new Map<string, { id: string } | null>();
  for (const task of listTasks().filter((t) => t.id.startsWith("lab-"))) {
    const provider = providerForTask(task, opts.create ? "write" : undefined);
    let parent: { id: string; path: string } | null = { id: provider.rootId, path: "/" };
    let path = "";
    for (const name of splitPath(task.originPath)) {
      path = normalizePath(`${path}/${name}`);
      const key = `${task.account}:${path}`;
      let node = seen.get(key);
      if (node === undefined) {
        node = parent ? ((await provider.listDir(parent.id, undefined, { fresh: true })).find((e) => e.isDir && e.name === name) ?? null) : null;
        let state: LabDir["state"] = node ? "exists" : "missing";
        if (!node && parent && opts.create) {
          node = await provider.write!.mkdir(parent, name);
          state = "created";
        }
        out.push({ account: task.account, path, state });
        seen.set(key, node);
      }
      parent = node ? { id: node.id, path } : null;
    }
  }
  return out;
}
