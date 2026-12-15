/**
 * 订一部时的默认值：哪天上线、存到哪个任务。智能体工具和 Telegram 共用；网页弹框在前端 lib/subscribe.ts，同一个算法。
 */
import type { SubscribePrepare, SubscriptionMediaType, SubscriptionSummary, TaskDefinition } from "@openstrm/shared";

export interface AirSuggestion {
  airFrom: string;
  airTo: string;
  /** 日期从哪来，或者为什么没有：给人看的半句 */
  from: string;
}

/** 按 TMDB 的上线时间：电影取数字版（流媒体）日期，只有院线日期的不猜；剧集取那一季的首播日 */
export function suggestAir(p: Pick<SubscribePrepare, "mediaType" | "digital" | "theatrical" | "seasons">, season: number): AirSuggestion {
  if (p.mediaType === "movie") {
    if (p.digital) return { airFrom: p.digital, airTo: p.digital, from: "TMDB 上的数字版（流媒体）日期" };
    return { airFrom: "", airTo: "", from: p.theatrical ? `TMDB 上只有院线日期（${p.theatrical}），流媒体哪天上还没有` : "TMDB 上还没有上线日期" };
  }
  const airDate = p.seasons.find((x) => x.season === season)?.airDate ?? "";
  return { airFrom: airDate, airTo: airDate, from: airDate ? `TMDB 上第 ${season} 季的首播日` : `TMDB 上第 ${season} 季还没定日子` };
}

const MOVIE_DIR = /movie|film|电影/i;
const TV_DIR = /(?<![a-z])tv(?![a-z])|show|series|剧|番|动漫|动画/i;

/**
 * 默认存到哪：上一次订同一类时的任务和子目录 → 整理设置里库类型对得上的任务 → 目录名像电影 / 剧集目录的 → 第一个。
 * tasks 只给能存的（账号能转存分享的）；一个都没有是 null
 */
export function suggestTarget(
  tasks: readonly TaskDefinition[],
  mediaType: SubscriptionMediaType,
  subscriptions: ReadonlyArray<Pick<SubscriptionSummary, "mediaType" | "taskId" | "subPath" | "createdAt">>,
): { taskId: string; subPath: string } | null {
  const last = subscriptions
    .filter((s) => s.mediaType === mediaType && tasks.some((t) => t.id === s.taskId))
    .sort((a, b) => b.createdAt - a.createdAt)[0];
  if (last) return { taskId: last.taskId, subPath: last.subPath };
  const [looks, other] = mediaType === "movie" ? [MOVIE_DIR, TV_DIR] : [TV_DIR, MOVIE_DIR];
  const named = (t: TaskDefinition): boolean => {
    const text = `${t.originPath} ${t.targetPath}`;
    return looks.test(text) && !other.test(text);
  };
  const task = tasks.find((t) => t.organize?.libraryType === mediaType) ?? tasks.find(named) ?? tasks[0];
  return task ? { taskId: task.id, subPath: "" } : null;
}
