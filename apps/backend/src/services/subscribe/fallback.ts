/**
 * 首选网盘找不到时换一家（纯函数，不碰库和网络）。方案见 .claude/plans/subscribe.md 末节「首选网盘找不到时换一家」。
 *
 * 分享只能转存进同一家网盘，所以换一家找就是换一个任务存：订阅选的任务那家是首选，设置里给这一类（电影 / 剧集）配的任务是备用。
 * 什么时候开始连备用一起找在 schedule.ts（fallbackOpensAt）；一轮里先看首选、再看备用在 service.ts。
 */
import type { SubscriptionCandidate, SubscriptionFallbackOff } from "@openstrm/shared";
import { KIND_LABEL } from "../drive/registry.js";

export interface FallbackFacts {
  /** 这条订阅自己的开关 */
  enabled: boolean;
  /** 剧集续到已有的追更（追更还在）：一部剧留在一家，不换 */
  continuesFollow: boolean;
  /** 设置里这一类配了备用任务 */
  configured: boolean;
  /** 配的任务在、账号能转存分享、strm 那两项也填了 */
  usable: boolean;
  /** 配的任务和首选在同一家网盘：换了也是看同一批分享 */
  sameKind: boolean;
}

/**
 * 这一条换不换：换是 null，不换的给原因。先后是 off → follow → unset → gone → same：
 * 人自己关的、续追更的，设置里配没配都不换；配了才谈得上能不能用、是不是同一家
 */
export function fallbackOffOf(f: FallbackFacts): SubscriptionFallbackOff | null {
  if (!f.enabled) return "off";
  if (f.continuesFollow) return "follow";
  if (!f.configured) return "unset";
  if (!f.usable) return "gone";
  if (f.sameKind) return "same";
  return null;
}

/**
 * 等人点头的候选存的先后：首选那家的在前（优先级），同一家的保持原来的先后（新找到的在前）。
 * Telegram 卡片、智能体只列前几条，按存的先后来；网页上同一家里再把证据强的提前
 */
export function fallbackLast(a: Pick<SubscriptionCandidate, "fallback">, b: Pick<SubscriptionCandidate, "fallback">): number {
  return Number(Boolean(a.fallback)) - Number(Boolean(b.fallback));
}

/** 这部剧在备用那家已经有追更：再从备用存会怎样。候选的理由、订之前的预览都用这一句 */
export function fallbackFollowedText(names: readonly string[], kind: string): string {
  return `这部剧在备用的${KIND_LABEL[kind as keyof typeof KIND_LABEL] ?? kind}已经在追（「${names.join("」「")}」），再存会另建一条追更，同样的集可能存两份`;
}

/** 等多久说成人话：24 → 1 天，6 → 6 小时 */
export function hoursText(hours: number): string {
  return hours > 0 && hours % 24 === 0 ? `${hours / 24} 天` : `${hours} 小时`;
}
