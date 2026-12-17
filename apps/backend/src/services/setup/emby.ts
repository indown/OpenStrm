/**
 * 引导和体检的 Emby 那一站：连上、核对 strm 目录和网盘挂载、建媒体库。
 */
import fsp from "node:fs/promises";
import path from "node:path";
import type { SetupEmby, SetupEmbyInput, SetupEmbyTask, SetupLibraryType, SetupMount, TaskDefinition } from "@openstrm/shared";
import { getAccount } from "../../db/repositories/accounts.js";
import { updateAppSetting } from "../../db/repositories/settings.js";
import { getTask, listTasks } from "../../db/repositories/tasks.js";
import { HttpError, upstreamError } from "../../lib/http-error.js";
import { messageOf } from "../../lib/errors.js";
import { isMasked } from "../../lib/secrets.js";
import { DATA_DIR, resolveInDataDir } from "../../paths.js";
import { providerFor } from "../drive/registry.js";
import { driveErrorToHttp } from "../drive/errors.js";
import { embyBaseOf } from "../emby/api.js";
import { checkEmby, isFreshEmby } from "../emby/check.js";
import { emby, embyCall, ok, saidBy } from "./emby-http.js";
import { embyCanRead, embyContains, embyJoin, embyMountPoints, findDriveMounts, locateInEmby } from "./emby-fs.js";
import { directPrefix } from "./library.js";
import { embyMemory, rememberEmby } from "./state.js";

/** 在 Emby 的「API 密钥」页里看到的名字 */
const KEY_NAME = "OpenStrm";
/** 登录换密钥时自报的身份；会话列表里按它认出自己 */
export const SETUP_DEVICE_ID = "openstrm-setup";
const CLIENT = `MediaBrowser Client="${KEY_NAME}", Device="${KEY_NAME}", DeviceId="${SETUP_DEVICE_ID}", Version="1"`;

/** 用户名或密码不对 */
const REFUSED = "EMBY_REFUSED";

/** 拿管理员账号登录一次，换一个 OpenStrm 自己的密钥，再退出来。账号和密码用完就扔，不落库也不进日志 */
async function keyByLogin(base: string, username: string, password: string): Promise<string> {
  const anonymous = { base, headers: { "X-Emby-Authorization": CLIENT } };
  const login = await embyCall(anonymous, "/Users/AuthenticateByName", { method: "POST", body: { Username: username, Pw: password } });
  if (login.status === 401) throw new HttpError(400, "Emby 不认这个用户名或密码", { code: REFUSED });
  if (!ok(login)) throw new HttpError(400, `Emby 没让登录：${saidBy(login)}`);
  const session = login.body as { AccessToken?: string; User?: { Policy?: { IsAdministrator?: boolean } } };
  const signedIn = { base, headers: { "X-Emby-Authorization": CLIENT, "X-Emby-Token": session.AccessToken ?? "" } };
  try {
    if (!session.User?.Policy?.IsAdministrator) throw new HttpError(400, "这个账号不是 Emby 的管理员，建不了密钥，换管理员账号");
    const existing = async (): Promise<string> => {
      const r = await embyCall(signedIn, "/Auth/Keys");
      const items = (r.body as { Items?: Array<{ AppName?: string; AccessToken?: string }> } | null)?.Items;
      return (Array.isArray(items) ? items : []).find((k) => k.AppName === KEY_NAME)?.AccessToken ?? "";
    };
    // 以前建过的接着用，连几次也只有一个
    const had = await existing();
    if (had) return had;
    const made = await embyCall(signedIn, `/Auth/Keys?App=${KEY_NAME}`, { method: "POST" });
    const key = ok(made) ? await existing() : "";
    if (!key) throw new HttpError(400, `Emby 没建成密钥：${saidBy(made)}。到它的「API 密钥」页里手动建一个填进来也行`);
    return key;
  } finally {
    await embyCall(signedIn, "/Sessions/Logout", { method: "POST" }).catch(() => {});
  }
}

/**
 * 全新的 Emby：替人走完它自己的设置向导，建好管理员。这几步都不用登录，走完就关上了。
 * 自动端口映射要明着关掉：不碰那一页的话默认是开的（4.9.3、4.10.3 实测），它会去路由器上开端口，把 Emby 直接放到公网上
 */
async function walkWizard(base: string, username: string, password: string): Promise<void> {
  const anonymous = { base, headers: { "X-Emby-Authorization": CLIENT } };
  const steps: Array<[page: string, body?: object]> = [
    // 这一页只认界面语言。刮削用什么语言是建媒体库时按库给的
    ["Configuration", { UICulture: "zh-CN" }],
    ["User", { Name: username, Password: password }],
    ["RemoteAccess", { EnableRemoteAccess: true, EnableAutomaticPortMapping: false }],
    ["Complete"],
  ];
  for (const [page, body] of steps) {
    const r = await embyCall(anonymous, `/Startup/${page}`, { method: "POST", body });
    if (!ok(r)) throw new HttpError(400, `Emby 没设成：${saidBy(r)}。也可以打开它的网页自己设，再回来登录`);
  }
}

/** 没起过名字的 Emby，播放器里显示的是容器 id */
async function nameServer(base: string, apiKey: string): Promise<void> {
  const target = { base, headers: { "X-Emby-Token": apiKey } };
  const r = await embyCall(target, "/System/Configuration");
  if (!ok(r) || typeof r.body !== "object" || !r.body || (r.body as { ServerName?: string }).ServerName) return;
  await embyCall(target, "/System/Configuration", { method: "POST", body: { ...r.body, ServerName: "Emby" } });
}

/** 登录换密钥；全新的先建好管理员。页面不知道它是全新的、或者以为它还是，都说清楚，让页面换一张表单 */
async function keyByAccount(url: string, { username, password, fresh: expected }: { username: string; password: string; fresh?: boolean }): Promise<string> {
  const fresh = await isFreshEmby(url);
  if (fresh === null && expected) throw new HttpError(400, "Emby 没答上来，多半是刚起来还在忙。等一会儿再点一次");
  if (fresh) {
    if (!expected) throw new HttpError(409, "这台 Emby 是刚装好的，还没有账号。给它设一个管理员", { code: "EMBY_FRESH" });
    if (!password) throw new HttpError(400, "给 Emby 的管理员设一个密码");
    await walkWizard(url, username, password);
  }
  try {
    const key = await keyByLogin(url, username, password);
    // 起不成不碍事
    if (fresh) await nameServer(url, key).catch(() => {});
    return key;
  } catch (err) {
    if (expected && fresh === false && err instanceof HttpError && err.extra.code === REFUSED) {
      throw new HttpError(409, "这台 Emby 已经有人设过管理员了，用那个账号登录", { code: "EMBY_SET_UP" });
    }
    throw err;
  }
}

/** 连上 Emby 并存下地址和密钥。哪里不行直接抛，话是给人看的 */
export async function connectEmby(input: SetupEmbyInput): Promise<void> {
  const url = embyBaseOf(input.url);
  const { address } = await checkEmby({ url, apiKey: "" });
  if (!address.ok) throw new HttpError(400, address.message);
  let apiKey: string;
  if ("apiKey" in input) apiKey = input.apiKey.trim();
  else {
    try {
      apiKey = await keyByAccount(url, input);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw upstreamError(`登录 Emby 时出错：${messageOf(err)}`);
    }
  }
  const { key } = isMasked(apiKey) ? { key: { ok: false, message: "把 API 密钥重新填一遍" } } : await checkEmby({ url, apiKey });
  if (!key.ok) throw new HttpError(400, key.message);
  updateAppSetting("emby", (current) => ({ ...current, url, apiKey }));
}

interface EmbyLibrary {
  id: string;
  name: string;
  dirs: string[];
}

async function virtualFolders(): Promise<EmbyLibrary[]> {
  const r = await emby("/Library/VirtualFolders");
  if (!ok(r) || !Array.isArray(r.body)) throw upstreamError(`读不到 Emby 的媒体库：${saidBy(r)}`);
  return (r.body as Array<{ Name?: string; Locations?: string[]; ItemId?: string }>).map((f) => ({ id: f.ItemId ?? "", name: f.Name ?? "", dirs: f.Locations ?? [] }));
}

/**
 * 收着这个目录的媒体库：指着它、它的上级，或者它里面的某个子目录（一个任务分几个库的）。taskDirs 是所有任务的目录：
 * 子目录归另一个任务的，那个库收的是那个任务。先同步「电影/华语」建了库、再把「电影」加进来，不能就此当「电影」也收着了
 */
function libraryOf(folders: EmbyLibrary[], dir: string, taskDirs: Iterable<string>): EmbyLibrary | undefined {
  if (!dir) return undefined;
  const inner = [...taskDirs].filter((d) => d && embyContains(dir, d) && !embyContains(d, dir));
  return folders.find((f) => f.dirs.some((d) => embyContains(d, dir) || (embyContains(dir, d) && !inner.some((i) => embyContains(i, d)))));
}

/** 不问 Emby 就知道的几种；null 是写了挂载目录、要去 Emby 那边看 */
function knownMount(task: TaskDefinition): SetupMount | null {
  const prefix = task.strmPrefix ?? "";
  if (!prefix) return "unset";
  if (task.enable302 && prefix === directPrefix(task.account)) return "direct";
  return /^https?:\/\//i.test(prefix) ? "unknown" : null;
}

/** 任务的本地目录相对数据目录的路径。手填的 targetPath 可能写成 ./tv，直接拼上去和媒体库里的路径对不上 */
const inDataDir = (t: TaskDefinition): string => path.relative(path.resolve(DATA_DIR), resolveInDataDir(t.targetPath) ?? path.resolve(DATA_DIR, t.targetPath));

/** 各任务的本地目录在 Emby 里的路径：整个数据目录看得到的往下接，只挂了子目录的看那一个 */
function taskDirs(found: Record<string, string>, tasks: TaskDefinition[]): Map<string, string> {
  const whole = found[""];
  return new Map(tasks.map((t) => [t.id, whole !== undefined ? embyJoin(whole, inDataDir(t)) : (found[t.id] ?? "")]));
}

async function locate(tasks: TaskDefinition[], folders: EmbyLibrary[]): Promise<Record<string, string>> {
  const remembered = embyMemory().dirs;
  const local = new Map(tasks.flatMap((t) => {
    const dir = resolveInDataDir(t.targetPath);
    return dir ? [[t.id, dir] as const] : [];
  }));
  const found = await locateInEmby({ remembered, libraryDirs: folders.flatMap((f) => f.dirs), tasks: local });
  // 找不到时别把上次的忘了：Emby 重启的那几十秒也会走到这里
  if (Object.keys(found).length > 0 && JSON.stringify(found) !== JSON.stringify(remembered)) rememberEmby({ dirs: found });
  return found;
}

export async function inspectEmby(): Promise<SetupEmby> {
  const check = await checkEmby();
  const tasks = listTasks();
  if (!check.address.ok || !check.key.ok) {
    return { check, dir: "", tasks: tasks.map((t) => ({ id: t.id, dir: "", library: "", mount: knownMount(t) ?? "unknown" })), mountPoints: [] };
  }
  const folders = await virtualFolders();
  const found = await locate(tasks, folders);
  const dirs = taskDirs(found, tasks);
  // 几个任务常常写着同一个挂载目录，同一个路径只问一次
  const asked = new Map<string, Promise<SetupMount>>();
  const mountAt = (p: string): Promise<SetupMount> => {
    const known = asked.get(p);
    if (known) return known;
    const job = embyCanRead(p).then((can): SetupMount => (can === null ? "unknown" : can ? "ok" : "missing"));
    asked.set(p, job);
    return job;
  };
  const seen = await Promise.all(
    tasks.map(async (t): Promise<SetupEmbyTask> => {
      const dir = dirs.get(t.id) ?? "";
      const mount = knownMount(t) ?? (await mountAt(embyJoin(t.strmPrefix ?? "", t.originPath)));
      return { id: t.id, dir, library: libraryOf(folders, dir, dirs.values())?.name ?? "", mount };
    }),
  );
  return {
    check,
    dir: found[""] ?? Object.values(found)[0] ?? "",
    tasks: seen,
    mountPoints: seen.some((t) => t.mount === "missing" || t.mount === "unset") ? await embyMountPoints() : [],
  };
}

interface Fetchers {
  Type?: string;
  MetadataFetchers?: Array<{ Name?: string; DefaultEnabled?: boolean }>;
  ImageFetchers?: Array<{ Name?: string; DefaultEnabled?: boolean }>;
}

/** 从视频里截图当海报：要把片子从网盘读下来，不开 */
const READS_VIDEO = /image capture|screen grabber/i;

/**
 * 新媒体库的选项：照 Emby 自己的默认，语言换成中文，去掉从视频里截图。
 * 刮削器一定要写出来，接口和界面不一样，不写就什么都不刮；老一点的 Emby 不给默认选项，从可选的里面挑默认勾着的
 */
async function libraryOptions(): Promise<Record<string, unknown>> {
  const r = await emby("/Libraries/AvailableOptions");
  const all = (ok(r) && typeof r.body === "object" && r.body ? r.body : {}) as { TypeOptions?: Fetchers[]; DefaultLibraryOptions?: Record<string, unknown> };
  const on = (list: Fetchers["MetadataFetchers"]): string[] => (list ?? []).filter((f) => f.DefaultEnabled).map((f) => f.Name ?? "");
  const defaults = (all.DefaultLibraryOptions?.TypeOptions ?? all.TypeOptions?.map((t) => ({ Type: t.Type, MetadataFetchers: on(t.MetadataFetchers), ImageFetchers: on(t.ImageFetchers) })) ?? []) as Array<{
    ImageFetchers?: string[];
  }>;
  return {
    ...all.DefaultLibraryOptions,
    EnableInternetProviders: true,
    PreferredMetadataLanguage: "zh-CN",
    MetadataCountryCode: "CN",
    TypeOptions: defaults.map((t) => ({ ...t, ImageFetchers: (t.ImageFetchers ?? []).filter((n) => !READS_VIDEO.test(n)) })),
  };
}

const CONTENT: Record<SetupLibraryType, string> = { movie: "&collectionType=movies", tv: "&collectionType=tvshows", mixed: "" };

/** 给还没有媒体库的任务各建一个，返回建了哪些 */
export async function createEmbyLibraries(taskIds: string[]): Promise<string[]> {
  const folders = await virtualFolders();
  const all = listTasks();
  const dirs = taskDirs(await locate(all, folders), all);
  // 上级目录的先建：一起勾了「电影」和「电影/华语」的，「电影」建好就把里面的也收着了，再建一个的话那些片子会出现两遍
  const tasks = all.filter((t) => taskIds.includes(t.id)).sort((a, b) => dirs.get(a.id)!.length - dirs.get(b.id)!.length);
  const options = await libraryOptions();
  const taken = new Set(folders.map((f) => f.name));
  const created: string[] = [];
  for (const task of tasks) {
    const dir = dirs.get(task.id);
    if (!dir) throw new HttpError(400, "Emby 还看不到 strm 目录，先把目录挂给它");
    if (libraryOf(folders, dir, dirs.values())) continue;
    // 同步还没写出第一个文件时目录还不在，Emby 不肯把库建在不存在的目录上
    const local = resolveInDataDir(task.targetPath);
    if (local) await fsp.mkdir(local, { recursive: true });
    // 重名的 Emby 照建不误，列表里就有两个一样的：后面带上账号名
    const base = task.originPath.split("/").filter(Boolean).pop() ?? task.account;
    let name = base;
    for (let n = 1; taken.has(name); n++) name = n === 1 ? `${base}（${task.account}）` : `${base}（${task.account} ${n}）`;
    const r = await emby(`/Library/VirtualFolders?name=${encodeURIComponent(name)}${CONTENT[task.organize?.libraryType ?? "mixed"]}&refreshLibrary=true`, {
      method: "POST",
      // 建库要等 Emby 把目录监视装上，机械盘上能有十几秒
      timeoutMs: 60_000,
      body: { LibraryOptions: { ...options, PathInfos: [{ Path: dir }] } },
    });
    if (!ok(r)) throw upstreamError(`Emby 没建成「${name}」：${saidBy(r)}`);
    taken.add(name);
    folders.push({ id: "", name, dirs: [dir] });
    created.push(name);
  }
  return created;
}

/** 收着这些任务的媒体库的 id。目录用上次核对到的，不再放标记文件：这个每几秒问一次 */
export async function taskLibraries(tasks: TaskDefinition[]): Promise<string[]> {
  const dirs = taskDirs(embyMemory().dirs, tasks);
  const folders = await virtualFolders();
  return [...new Set([...dirs.values()].map((d) => libraryOf(folders, d, dirs.values())?.id ?? "").filter(Boolean))];
}

/** Emby 里的这个文件是哪个任务写的；都不是是 null。任务的目录还没核对过（不知道在 Emby 的哪里）是 undefined */
export function taskOfFile(tasks: TaskDefinition[], file: string): TaskDefinition | null | undefined {
  const dirs = taskDirs(embyMemory().dirs, tasks);
  if ([...dirs.values()].every((d) => !d)) return undefined;
  // 一个任务套着另一个时，归里面的那个
  const holding = tasks.filter((t) => dirs.get(t.id) && embyContains(dirs.get(t.id)!, file));
  return holding.sort((a, b) => dirs.get(b.id)!.length - dirs.get(a.id)!.length)[0] ?? null;
}

/** 网盘在 Emby 那边挂在哪，给填错了、或者还不知道的人挑。几个任务是同一个账号的 */
export async function findMounts(taskIds: string[]): Promise<string[]> {
  const tasks = taskIds.map((id) => getTask(id)).filter((t): t is TaskDefinition => t !== null);
  const task = tasks[0];
  if (!task) throw new HttpError(404, "任务不存在");
  const account = getAccount(task.account);
  if (!account) throw new HttpError(400, `任务的账号不在了：${task.account}`);
  const origin = task.originPath.split("/").filter(Boolean).join("/");
  const provider = providerFor(account);
  let names: string[] = [];
  try {
    const node = await provider.resolvePath(origin);
    if (node) names = (await provider.listDir(node.id)).slice(0, 20).map((e) => e.name);
  } catch (err) {
    throw driveErrorToHttp(err, "列网盘目录失败");
  }
  const all = listTasks();
  const found = await locate(all, await virtualFolders());
  return findDriveMounts(origin, names, Object.values(found));
}
