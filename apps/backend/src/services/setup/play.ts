/**
 * 引导和体检的播放器那一站：放出来了没有、谁连错了端口。
 *
 * 两边对着看：代理记着它见过的设备和给过的直链（services/emby/proxy-activity.ts），Emby 记着所有连着它的设备。
 * Emby 那边有、代理没见过的，就是直接连了 Emby 自己的端口。来源地址看不出这个，Docker 会把它改掉。
 */
import type { SetupPlay, SetupPlayState, TaskDefinition } from "@openstrm/shared";
import { listTasks } from "../../db/repositories/tasks.js";
import { INTERNAL_HEADER, internalToken } from "../../lib/internal-token.js";
import { proxyPort } from "../../lib/ports.js";
import { ACTIVITY_PATH, type ProxyActivity, type ProxyPlay } from "../emby/proxy-activity.js";
import { SETUP_DEVICE_ID, taskLibraries, taskOfFile } from "./emby.js";
import { emby, ok } from "./emby-http.js";
import { patchSetupState, readSetupState } from "./state.js";

interface EmbyItem {
  Id?: string;
  Name?: string;
  Path?: string;
  ServerId?: string;
  SeriesName?: string;
  ParentIndexNumber?: number;
  IndexNumber?: number;
}

interface EmbySession {
  Client?: string;
  DeviceName?: string;
  DeviceId?: string;
  ServerId?: string;
  LastActivityDate?: string;
  NowPlayingItem?: EmbyItem;
}

/** 《繁花 S01E03》：剧集只给分集名的话看不出是哪部 */
function titleOf(item: EmbyItem | undefined): string {
  if (!item) return "";
  const pad = (n: number | undefined): string => String(n ?? 0).padStart(2, "0");
  if (item.SeriesName) return item.IndexNumber === undefined ? item.SeriesName : `${item.SeriesName} S${pad(item.ParentIndexNumber ?? 1)}E${pad(item.IndexNumber)}`;
  return item.Name ?? "";
}

/** 代理在哪听。两个进程同一份环境变量，取法和 proxy.ts 一样：指定了地址的（BACKEND_HOST）只在那个地址上听，从 127.0.0.1 连不上 */
function proxyBase(): string {
  const host = process.env.BACKEND_HOST?.trim() ?? "";
  const reachable = ["", "0.0.0.0", "::"].includes(host) ? "127.0.0.1" : host.includes(":") ? `[${host}]` : host;
  return `http://${reachable}:${proxyPort()}`;
}

async function askProxy(): Promise<ProxyActivity | null> {
  try {
    const res = await fetch(`${proxyBase()}${ACTIVITY_PATH}`, { headers: { [INTERNAL_HEADER]: internalToken() }, redirect: "manual", signal: AbortSignal.timeout(3_000) });
    const body = (await res.json()) as Partial<ProxyActivity>;
    return res.ok && Array.isArray(body.devices) && Array.isArray(body.plays) ? { upMs: body.upMs ?? 0, devices: body.devices, plays: body.plays } : null;
  } catch {
    return null;
  }
}

async function items(query: string): Promise<{ list: EmbyItem[]; total: number }> {
  const r = await emby(`/Items?${query}`).catch(() => null);
  const body = (r && ok(r) ? r.body : null) as { Items?: EmbyItem[]; TotalRecordCount?: number } | null;
  return { list: body?.Items ?? [], total: body?.TotalRecordCount ?? 0 };
}

const itemById = async (id: string): Promise<EmbyItem | undefined> => (await items(`Ids=${encodeURIComponent(id)}&Fields=Path`)).list[0];

/** 片库里有几部、拿哪一部试放 */
async function shelf(tasks: TaskDefinition[]): Promise<Pick<SetupPlayState, "items" | "sample">> {
  const libraries = await taskLibraries(tasks).catch(() => []);
  const each = await Promise.all(
    libraries.map((id) => items(`ParentId=${encodeURIComponent(id)}&Recursive=true&IncludeItemTypes=Movie,Episode&SortBy=DateCreated&SortOrder=Descending&Limit=1`)),
  );
  const first = each.flatMap((e) => e.list)[0];
  return {
    items: each.reduce((n, e) => n + e.total, 0),
    sample: first?.Id ? { id: first.Id, name: titleOf(first), serverId: first.ServerId ?? "" } : null,
  };
}

async function fromProxy(play: ProxyPlay | undefined, sessions: EmbySession[]): Promise<SetupPlay | null> {
  if (!play) return null;
  const session = sessions.find((s) => s.DeviceId === play.id);
  const item = session?.NowPlayingItem?.Id === play.itemId ? session.NowPlayingItem : await itemById(play.itemId);
  return { at: play.at, client: session?.Client || play.client, device: session?.DeviceName || play.name, item: titleOf(item), direct: true };
}

/** 在放的这一部是不是我们写的 strm；是哪个任务的。目录还没核对过的，认得出是 strm、说不清是哪个任务 */
async function strmOf(tasks: TaskDefinition[], itemId: string): Promise<{ ours: boolean; task?: TaskDefinition }> {
  const file = (await itemById(itemId))?.Path ?? "";
  if (!/\.strm$/i.test(file)) return { ours: false };
  const task = taskOfFile(tasks, file);
  return { ours: task !== null, task: task ?? undefined };
}

/**
 * 都用「多久以前」（毫秒）而不是时刻：浏览器、这台机器、Emby 那台机器的钟不一定对得上。
 * waited：页面已经等了多久。连错端口的只报等的这段时间里有动静的，早先开着没关的 Emby 网页不算。
 * within：只认这么久以内放的。体检要给：代理一直没重启的话，几个礼拜前放的它还记着，说明不了现在还通
 */
export async function setupPlayState({ waited, within = Infinity }: { waited: number; within?: number }): Promise<SetupPlayState> {
  const tasks = listTasks();
  const redirecting = tasks.some((t) => t.enable302);
  const [activity, reply, onShelf] = await Promise.all([askProxy(), emby("/Sessions").catch(() => null), shelf(tasks)]);
  const sessions = reply && ok(reply) && Array.isArray(reply.body) ? (reply.body as EmbySession[]) : [];
  const seen = new Set(activity?.devices.map((d) => d.id));

  const newest = activity?.plays[0];
  let last = await fromProxy(newest && Date.now() - newest.at < within ? newest : undefined, sessions);
  const bypass: SetupPlayState["bypass"] = [];
  for (const s of sessions) {
    // API Key 发的请求也算一个会话，设备号就是 Emby 自己的；换密钥时登录的那次是我们自己
    if (!s.DeviceId || s.DeviceId === s.ServerId || s.DeviceId === SETUP_DEVICE_ID) continue;
    const playing = s.NowPlayingItem;
    if (playing?.Id && activity?.plays.some((p) => p.id === s.DeviceId && p.itemId === playing.Id)) continue;
    const { ours, task } = playing?.Id ? await strmOf(tasks, playing.Id) : { ours: false, task: undefined };
    if (redirecting && !seen.has(s.DeviceId)) {
      // 在放的说明得了问题：开着 302 的才要走 8091，没开的任务、别的媒体库里的片子直接连 Emby 放是对的。没在放的看它最近有没有动静
      const needsProxy = playing ? ours && (task?.enable302 ?? tasks.every((t) => t.enable302)) : true;
      if (needsProxy) {
        const idle = (reply?.now ?? 0) - (Date.parse(s.LastActivityDate ?? "") || 0);
        // 代理重启之后就没动过的：它没见过，不等于没走它
        if (idle < (activity?.upMs ?? 0) && (playing || idle < waited)) bypass.push({ client: s.Client ?? "", device: s.DeviceName ?? "", playing: titleOf(playing) });
        continue;
      }
    }
    // 没走直链、但确实在放：关了 302 的任务、路由规则交给 Emby 的客户端。只认我们的 strm，别的媒体库里的片子不算
    if (ours && (!last || last.at < Date.now() - 60_000)) last = { at: Date.now(), client: s.Client ?? "", device: s.DeviceName ?? "", item: titleOf(playing), direct: false };
  }

  const state = readSetupState();
  if (last && !state.firstPlay && (state.guide === "open" || state.guide === "skipped")) patchSetupState({ guide: "done", firstPlay: last });
  return { proxy: activity !== null, last, bypass, ...onShelf };
}
