/**
 * 一条订阅的现状怎么说、按什么先后排：智能体工具和 Telegram 共用（网页在前端 lib/subscribe.ts，有自己的排版）。
 */
import type { SubscribePrepare, SubscriptionFallbackOff, SubscriptionFallbackPlan, SubscriptionMode, SubscriptionSummary } from "@openstrm/shared";
import { KIND_LABEL } from "../drive/registry.js";
import { fallbackFollowedText, hoursText } from "./fallback.js";
import { SCHEDULE } from "./schedule.js";

/** 本机时区的 2026-12-17 18:00 */
function minuteText(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function everyText(minutes: number | null): string {
  if (!minutes) return "这一轮之后会停下";
  if (minutes % (24 * 60) === 0) return "每天找一次";
  return minutes === 60 ? "每小时找一次" : `每 ${minutes / 60} 小时找一次`;
}

/** 上线时间 */
export function airText(s: { airFrom: string; airTo: string }): string {
  if (!s.airFrom) return "没填，从订阅起就找";
  return s.airTo && s.airTo !== s.airFrom ? `${s.airFrom} ~ ${s.airTo} 之间` : s.airFrom;
}

/** 到了时间是哪一刻开始找 */
export const startText = (startAt: number): string => `${minuteText(startAt)} 开始找`;

export type SubscriptionState = "done" | "checking" | "paused" | "error" | "pending" | "waiting" | "searching";

/** 现在是什么状况：state 给程序看，stateText 给人看。who 是等谁确认：对着本人说是「你」，说给模型听是「用户」 */
export function stateOf(s: SubscriptionSummary, who: "你" | "用户"): { state: SubscriptionState; stateText: string } {
  if (s.status === "done") {
    const r = s.result;
    if (r && !r.code) return { state: "done", stateText: r.note ?? "已经有了，没有再转存" };
    const follow = r?.followName ? (r.followMode === "continued" ? `，续到了追更「${r.followName}」` : `，转成追更「${r.followName}」接着追`) : "";
    // 剧集入库以后留着的候选：一季的几集分在几条分享里，这几条里还有追更没存过的集
    const left = s.pending.length > 0 ? `；还有 ${s.pending.length} 条候选里有没存过的集，等${who}确认` : "";
    return { state: "done", stateText: `入库了${follow}${left}` };
  }
  if (s.status === "checking") return { state: "checking", stateText: "正在找" };
  if (!s.enabled) return { state: "paused", stateText: s.phase === "timeout" ? `过了 ${SCHEDULE.TIMEOUT_DAYS} 天还没找到，自动停了` : "暂停着" };
  if (s.status === "error") return { state: "error", stateText: "出错了，隔一阵会再试" };
  if (s.pending.length > 0) return { state: "pending", stateText: `找到 ${s.pending.length} 条，等${who}确认` };
  if (s.phase === "waiting") return { state: "waiting", stateText: `等上线，${startText(s.startAt)}` };
  return { state: "searching", stateText: `在找，${everyText(s.intervalMinutes)}` };
}

const RANK: Record<SubscriptionState, number> = { pending: 0, error: 0, checking: 1, searching: 1, waiting: 2, paused: 3, done: 4 };

/** 入库了、还留着候选等人点的（里面有没存过的集）：和没入库、等确认的一样要人管 */
export const hasLeftoverPicks = (s: Pick<SubscriptionSummary, "status" | "pending">): boolean => s.status === "done" && s.pending.length > 0;

const rankOf = (s: SubscriptionSummary): number => (hasLeftoverPicks(s) ? RANK.pending : RANK[stateOf(s, "你").state]);

/** 要人管的在前：等确认、出错的 → 在找的 → 等上线的（近的在前）→ 停了的 → 入库了的 */
export const byUrgency = (a: SubscriptionSummary, b: SubscriptionSummary): number => rankOf(a) - rankOf(b) || a.startAt - b.startAt;

/** 本地已经有了的，到时候会怎样：照入库那一步真会做的说（自动存之前才看本地有没有，人点头的、续到追更的不看） */
export function ownedNote(tv: boolean, mode: SubscriptionMode, continues: boolean): string {
  const have = tv ? "本地已经有这一季（可能不全）" : "本地已经有了";
  if (continues) return `${have}。续到追更时不看本地，只看追更见过没有，没见过的会存`;
  if (mode === "ask") return `${have}。找到了照样会先问，点头就会再存一份`;
  return tv ? `${have}，自动模式也会先问` : `${have}，把握大的到时候不会再存`;
}

const labelOf = (kind: string): string => KIND_LABEL[kind as keyof typeof KIND_LABEL] ?? kind;

/** 已有的订阅，首选那家找不到时怎么办：「2026-12-22 00:00 起也找夸克网盘，存进 qm/沙丘2 (2024)」 */
export function fallbackStatusText(plan: SubscriptionFallbackPlan, now = Date.now()): string {
  const when = plan.opensAt <= now ? "也在找" : `${minuteText(plan.opensAt)} 起也找`;
  return `${when}${labelOf(plan.kind)}，存进 ${plan.path}`;
}

/** 不换网盘的原因，说给人 / 模型听 */
export const FALLBACK_OFF_TEXT: Record<SubscriptionFallbackOff, string> = {
  off: "这一条设成了不换网盘",
  follow: "续到已有的追更，一部剧留在一家网盘，不换",
  unset: "设置里没配备用网盘",
  gone: "设置里配的备用任务用不了（不在了、账号不能转存分享，或者缺 strm 配置）",
  same: "设置里配的备用任务和这一条在同一家网盘，换了也是同一批分享",
};

/**
 * 订之前说「找不到时」：fb 是设置里这一类配的备用，primaryKind 是选的任务那家，path 是备用的完整落点。
 * 和选的任务同一家、续追更的不换，不用说；配的任务用不了的说一句；没配是空串。followed 是这部剧在备用任务里已有的追更
 */
export function fallbackPreviewText(fb: SubscribePrepare["fallback"], primaryKind: string | undefined, continuesFollow: boolean, path: string, followed: readonly string[] = []): string {
  if (!fb) return "";
  if (fb.problem) return `设置里配的备用任务用不了：${fb.problem}`;
  if (continuesFollow || !fb.kind || fb.kind === primaryKind) return "";
  const head = primaryKind ? `${labelOf(primaryKind)}上找不到时` : "找不到时";
  const wait = fb.afterHours > 0 ? `上线 ${hoursText(fb.afterHours)}后还没有能存的，` : "";
  const twice = followed.length > 0 ? `。${fallbackFollowedText(followed, fb.kind)}，找到了会先问` : "";
  return `${head}：${wait}也去${labelOf(fb.kind)}找，存进 ${path}${twice}`;
}
