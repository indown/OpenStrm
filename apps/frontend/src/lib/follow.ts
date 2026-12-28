import type { FollowLinkRelation, FollowLinkVia, FollowRelinkPreview, ShareFollowFind, ShareFollowOrganized, ShareFollowRun, ShareFollowSummary } from "@openstrm/shared";
import type { DriveKind } from "./api";

/** 追更检查间隔的预设（分钟）。上下限由后端夹（30 分钟 ~ 7 天） */
export const FOLLOW_INTERVALS = [
  { value: 60, label: "每 1 小时" },
  { value: 180, label: "每 3 小时" },
  { value: 360, label: "每 6 小时" },
  { value: 720, label: "每 12 小时" },
  { value: 1440, label: "每天" },
] as const;

export const DEFAULT_FOLLOW_INTERVAL = 360;

export function intervalLabel(minutes: number): string {
  const hit = FOLLOW_INTERVALS.find((o) => o.value === minutes);
  if (hit) return hit.label;
  if (minutes % 1440 === 0) return `每 ${minutes / 1440} 天`;
  if (minutes % 60 === 0) return `每 ${minutes / 60} 小时`;
  return `每 ${minutes} 分钟`;
}

/** 一条整理沿用拆成几段：片名 (年)、第 N 季、集偏移；补空的季是第 1 季就不提 */
export function organizedParts(o: ShareFollowOrganized): string[] {
  const season = o.season ?? (o.seasonFallback !== null && o.seasonFallback !== 1 ? o.seasonFallback : null);
  return [
    `${o.title}${o.year ? ` (${o.year})` : ""}`,
    season !== null ? `第 ${season} 季` : "",
    o.episodeOffset ? `集偏移 ${o.episodeOffset > 0 ? "+" : ""}${o.episodeOffset}` : "",
  ].filter(Boolean);
}

/** 一条整理沿用的一句话：「我和僵尸有个约会 (1998) · 第 2 季 · 集偏移 +12」 */
export const organizedLabel = (o: ShareFollowOrganized): string => organizedParts(o).join(" · ");

/** 任务的自动整理，和任务弹框里的说法一样 */
export const TASK_ORGANIZE_LABEL = { off: "关", review: "生成待确认清单", auto: "把握大的直接执行" } as const;

/** 追更的「新集整理」三档：task 跟任务的设置、on 整理、off 不整理（存的是 null / true / false） */
export type FollowOrganizeChoice = "task" | "on" | "off";
export const followOrganizeChoice = (organize: boolean | null): FollowOrganizeChoice => (organize === null ? "task" : organize ? "on" : "off");
export const followOrganizeValue = (choice: FollowOrganizeChoice): boolean | null => (choice === "task" ? null : choice === "on");

/** 追更范围的一句话："整个目录" 或目录名列表 */
export function scopeLabel(f: Pick<ShareFollowSummary, "scope">): string {
  const scope = f.scope ?? [];
  if (scope.length === 0 || scope.includes("")) return "整个目录";
  return scope.join("、");
}

/** 「下次 即将」的线：还差不到这么久（或者已经过点）就算马上要查 */
export const DUE_SOON_MS = 30_000;

/**
 * 这条订阅到点了：后台循环马上会查它（一分钟一拍）。页面这时候要盯着，不然行上一直写着「下次 即将」，
 * 查到的东西（新增、找到的候选）要手动刷新才看得到（2026-11-27 真机）
 */
export function dueSoon(f: Pick<ShareFollowSummary, "enabled" | "nextCheckAt">, now: number): boolean {
  return f.enabled && f.nextCheckAt - now <= DUE_SOON_MS;
}

/**
 * 离最近一条开着的订阅到点（dueSoon 成立）还有多少毫秒：已经有到点的是 0，一条开着的都没有是 null。
 * 页面拿它定一个闹钟：到点是时间走出来的，列表数据不会跟着变，光等数据变化的话，开着没动的页面不知道该开始盯了
 */
export function msUntilDue(follows: ReadonlyArray<Pick<ShareFollowSummary, "enabled" | "nextCheckAt">>, now: number): number | null {
  let wait: number | null = null;
  for (const f of follows) {
    if (!f.enabled) continue;
    const ms = Math.max(0, f.nextCheckAt - now - DUE_SOON_MS);
    if (wait === null || ms < wait) wait = ms;
  }
  return wait;
}

/**
 * 手动检查之后说什么。分享不会更新的订阅那个按钮是「立即找一次新链接」：找到等人点头的候选要说找到了
 * （它不算新增，run 是空的），没找到说没找到新链接；这次压根没去找的（等确认的攒满了、名字里拿不出片名），
 * 后端在订阅上留了一句为什么（状态还是正常），照着说
 */
export function checkOutcome(
  before: Pick<ShareFollowSummary, "name" | "frozen" | "pending">,
  after: Pick<ShareFollowSummary, "pending"> & Partial<Pick<ShareFollowSummary, "status" | "lastError">>,
  run: ShareFollowRun | null | undefined,
): { tone: "success" | "error" | "info"; text: string } {
  const name = `「${before.name}」`;
  if (run?.added.length) return { tone: "success", text: `${name}新增 ${run.added.length} 个，生成 ${run.generated} 个 strm` };
  if (run?.error) return { tone: "error", text: `${name}检查出错：${run.error}` };
  if (run?.skipped.length) return { tone: "info", text: `${name}有 ${run.skipped.length} 项变化被跳过，详情见最近动态` };
  const fresh = after.pending.filter((p) => !before.pending.some((x) => x.code === p.code)).length;
  if (fresh > 0) return { tone: "info", text: `${name}找到 ${fresh} 条像是新一期的链接，看一眼再决定转不转存` };
  if (after.status === "idle" && after.lastError) return { tone: "info", text: `${name}${after.lastError}` };
  return { tone: "info", text: before.frozen ? `${name}没有找到新的链接` : `${name}没有新增` };
}

/* ------------------------------- 分享不会更新的网盘（115）：靠新链接续 ------------------------------- */

/**
 * 「转存后追更」下面要不要多说一句。115 的分享是建好那一刻的快照，之后不会再变（2026-11-27 真机核实，
 * 见 .claude/plans/follow-115.md）：订了以后新集靠新链接续。夸克的分享跟着文件夹走，不用说
 */
export function followCaveat(kind: DriveKind | undefined): string | null {
  if (kind !== "115") return null;
  return "115 的分享建好之后内容不会再变，新集在新的分享链接里。订了以后，新链接贴到追更页（或发给机器人）只转存没存过的集；配了资源搜索的还会定时按片名找新链接。";
}

/** 新链接和订阅的关系：说法、要不要提醒人多看一眼（别的来源）、能不能续（片名对不上的不行） */
export const RELATION_META: Record<FollowLinkRelation, { label: string; tone: "brand" | "warning" | "danger"; ok: boolean }> = {
  "same-folder": { label: "同一个文件夹的新快照", tone: "brand", ok: true },
  "same-files": { label: "同一批文件", tone: "brand", ok: true },
  "same-sharer": { label: "同一个分享者发的", tone: "brand", ok: true },
  "other-source": { label: "别的来源", tone: "warning", ok: true },
  unrelated: { label: "不是这部剧", tone: "danger", ok: false },
};

export const FIND_OPTIONS: ReadonlyArray<{ value: ShareFollowFind; label: string }> = [
  { value: "off", label: "不找，等我给新链接" },
  { value: "auto", label: "找到就续上" },
  { value: "ask", label: "找到先问我" },
];

export const VIA_LABEL: Record<FollowLinkVia, string> = {
  origin: "订阅时",
  manual: "换链接",
  share: "打开分享时续上",
  telegram: "Telegram",
  agent: "智能体",
  search: "按片名找到",
  subscribe: "订阅时补的集",
};

/**
 * 分享不会更新的订阅现在靠什么拿新集：searching 是会自己按片名找，label 是「检查」那一栏写的一句，hint 是悬停说明。
 * 会自己更新的订阅（夸克）回 null，照旧显示检查间隔
 */
export function linkModeOf(
  f: Pick<ShareFollowSummary, "frozen" | "find">,
  searchConfigured: boolean,
): { searching: boolean; label: string; hint: string; /** 没有悬停的地方（手机卡片）直接写出来的一句：等新链接时该怎么办 */ note?: string } | null {
  if (!f.frozen) return null;
  const why = "这个网盘的分享建好后不会更新，新集在新的分享链接里。";
  if (f.find !== "off" && searchConfigured) {
    return {
      searching: true,
      label: f.find === "ask" ? "按片名找新链接，找到先问" : "按片名找新链接",
      hint: `${why}定时按片名搜新的分享链接，是这部剧的就只转存没存过的集；也可以点「换链接」直接贴一条。`,
    };
  }
  const note = "这个分享不会更新，新集在新链接里：点「换链接」贴进来";
  if (f.find !== "off") {
    return { searching: false, label: "等新链接", note, hint: `${why}找新链接开着，但还没配资源搜索：到设置页「资源搜索」填上地址才会自己找。现在可以点「换链接」把新链接贴进来。` };
  }
  return {
    searching: false,
    label: "等新链接",
    note,
    hint: `${why}点「换链接」贴进来，只转存没存过的集${searchConfigured ? "；也可以在「编辑」里打开找新链接，让它自己按片名找" : ""}。`,
  };
}

/** 换链接的预览里「跳过了什么」说成几句；没有跳过的是空数组 */
export function relinkSkippedNotes(skipped: FollowRelinkPreview["skipped"]): string[] {
  return [
    skipped.versions > 0 ? `${skipped.versions} 个存过的集在这条链接里换了版本，不再存一份` : "",
    skipped.unknown.length > 0 ? `认不出是哪一集、没有转存：${skipped.unknown.slice(0, 5).join("、")}${skipped.unknown.length > 5 ? ` 等 ${skipped.unknown.length} 个` : ""}` : "",
    skipped.otherTitles > 0 ? `${skipped.otherTitles} 个文件写着别的片名，不转存` : "",
  ].filter(Boolean);
}

export interface RelinkItemGroup<T> {
  /** 相对订阅落点的目录；空串是落点目录本身 */
  dir: string;
  /** 这一组存到哪：完整的网盘路径 */
  target: string;
  items: Array<{ item: T; name: string }>;
}

/**
 * 换链接的预览按落点目录分组：目录单独一行（完整的网盘路径，顺带回答「存到哪」），下面只写文件名。
 * 整条路径写在一行里的话，窄弹框里会从词中间折行（2026-11-27 真机：`…星海飞驰39-th / umb.jpg`）。
 * 组的先后按清单里第一次出现的先后；base 是订阅的落点目录
 */
export function groupRelinkItems<T extends { path: string }>(items: readonly T[], base: string): RelinkItemGroup<T>[] {
  const groups = new Map<string, RelinkItemGroup<T>>();
  for (const item of items) {
    const cut = item.path.lastIndexOf("/");
    const dir = cut < 0 ? "" : item.path.slice(0, cut);
    let group = groups.get(dir);
    if (!group) {
      group = { dir, target: dir ? `${base}/${dir}` : base, items: [] };
      groups.set(dir, group);
    }
    group.items.push({ item, name: item.path.slice(cut + 1) });
  }
  return [...groups.values()];
}
