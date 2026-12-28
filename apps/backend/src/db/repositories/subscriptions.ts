import { and, asc, eq, lte, ne, notInArray, sql } from "drizzle-orm";
import type {
  Subscription,
  SubscriptionCandidate,
  SubscriptionExamined,
  SubscriptionMediaType,
  SubscriptionMode,
  SubscriptionResult,
  SubscriptionRun,
  SubscriptionStatus,
} from "@openstrm/shared";
import { db } from "../client.js";
import { subscriptions } from "../schema.js";

type Row = typeof subscriptions.$inferSelect;

function parseJson<T>(raw: string | null, fallback: T): T {
  if (raw == null) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function parseList<T>(raw: string): T[] {
  const v = parseJson<unknown>(raw, []);
  return Array.isArray(v) ? (v as T[]) : [];
}

const strings = (raw: string): string[] => parseList<unknown>(raw).filter((s): s is string => typeof s === "string");

const STATUSES: SubscriptionStatus[] = ["idle", "checking", "error", "done"];
const coerceStatus = (v: string): SubscriptionStatus => ((STATUSES as string[]).includes(v) ? (v as SubscriptionStatus) : "idle");
const coerceMode = (v: string): SubscriptionMode => (v === "ask" ? "ask" : "auto");
const coerceType = (v: string): SubscriptionMediaType => (v === "tv" ? "tv" : "movie");

function deserialize(row: Row): Subscription {
  const result = parseJson<SubscriptionResult | null>(row.result, null);
  return {
    id: row.id,
    mediaType: coerceType(row.mediaType),
    tmdbId: row.tmdbId,
    season: row.season,
    title: row.title,
    originalTitle: row.originalTitle,
    year: row.year,
    posterUrl: row.posterUrl,
    titles: strings(row.titles),
    years: strings(row.years),
    keyword: row.keyword,
    airFrom: row.airFrom,
    airTo: row.airTo,
    taskId: row.taskId,
    subPath: row.subPath,
    mode: coerceMode(row.mode),
    organize: row.organize ?? null,
    followId: row.followId,
    fallback: row.fallback,
    enabled: row.enabled,
    status: coerceStatus(row.status),
    lastError: row.lastError,
    errorStreak: row.errorStreak,
    lastCheckedAt: row.lastCheckedAt ?? null,
    nextCheckAt: row.nextCheckAt,
    resumedAt: row.resumedAt ?? null,
    missingNotified: row.missingNotified,
    examined: parseList<SubscriptionExamined>(row.examined),
    pending: parseList<SubscriptionCandidate>(row.pending),
    result: result && typeof result === "object" ? result : null,
    recent: parseList<SubscriptionRun>(row.recent),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** 落库的列；id / createdAt 不在这里，插入和更新各自决定 */
function columns(s: Subscription) {
  return {
    mediaType: s.mediaType,
    tmdbId: s.tmdbId,
    season: s.season,
    title: s.title,
    originalTitle: s.originalTitle,
    year: s.year,
    posterUrl: s.posterUrl,
    titles: JSON.stringify(s.titles),
    years: JSON.stringify(s.years),
    keyword: s.keyword,
    airFrom: s.airFrom,
    airTo: s.airTo,
    taskId: s.taskId,
    subPath: s.subPath,
    mode: s.mode,
    organize: s.organize,
    followId: s.followId,
    fallback: s.fallback,
    enabled: s.enabled,
    status: s.status,
    lastError: s.lastError,
    errorStreak: s.errorStreak,
    lastCheckedAt: s.lastCheckedAt,
    nextCheckAt: s.nextCheckAt,
    resumedAt: s.resumedAt,
    missingNotified: s.missingNotified,
    examined: JSON.stringify(s.examined),
    pending: JSON.stringify(s.pending),
    result: s.result ? JSON.stringify(s.result) : null,
    recent: JSON.stringify(s.recent),
  };
}

export function listSubscriptions(): Subscription[] {
  return db.select().from(subscriptions).orderBy(asc(subscriptions.createdAt)).all().map(deserialize);
}

export function getSubscription(id: string): Subscription | null {
  const row = db.select().from(subscriptions).where(eq(subscriptions.id, id)).get();
  return row ? deserialize(row) : null;
}

/** 同一部同一季的那一条（唯一索引的三列） */
export function findSubscription(mediaType: SubscriptionMediaType, tmdbId: number, season: number): Subscription | null {
  const row = db
    .select()
    .from(subscriptions)
    .where(and(eq(subscriptions.mediaType, mediaType), eq(subscriptions.tmdbId, tmdbId), eq(subscriptions.season, season)))
    .get();
  return row ? deserialize(row) : null;
}

/** 同一部的各条（剧集的各季） */
export function listSubscriptionsOfWork(mediaType: SubscriptionMediaType, tmdbId: number): Subscription[] {
  return db
    .select()
    .from(subscriptions)
    .where(and(eq(subscriptions.mediaType, mediaType), eq(subscriptions.tmdbId, tmdbId)))
    .orderBy(asc(subscriptions.season))
    .all()
    .map(deserialize);
}

/** 到期待找的：开着、没入库、next_check_at 已过；先到期的先来 */
/**
 * 转成 / 续到这条追更的订阅里，入库以后还留着等人确认的候选（里面有没存过的集）的分享码。
 * 追更按片名找新链接时用：它也是「找到先问」的话，这几条订阅那边已经在问了，不再问第二遍
 */
export function listLeftoverCodes(followId: string): string[] {
  if (!followId) return [];
  return db
    .select({ pending: subscriptions.pending })
    .from(subscriptions)
    .where(and(eq(subscriptions.followId, followId), eq(subscriptions.status, "done")))
    .all()
    .flatMap((row) => parseList<SubscriptionCandidate>(row.pending).map((c) => c.code));
}

export function listDueSubscriptions(now: number): Subscription[] {
  return db
    .select()
    .from(subscriptions)
    .where(and(eq(subscriptions.enabled, true), lte(subscriptions.nextCheckAt, now)))
    .orderBy(asc(subscriptions.nextCheckAt))
    .all()
    .map(deserialize)
    .filter((s) => s.status !== "done");
}

/** 还在找的（开着、没入库）有几条：一条都没有时循环收工 */
export function countActiveSubscriptions(): number {
  const row = db
    .select({ n: sql<number>`count(*)` })
    .from(subscriptions)
    .where(and(eq(subscriptions.enabled, true), ne(subscriptions.status, "done")))
    .get();
  return Number(row?.n ?? 0);
}

/**
 * 三列唯一，调用方先用 findSubscription 查。
 * created_at / updated_at 用调用方给的：service 有自己的时钟（测试会注入），不能和库的 unixepoch() 混用
 */
export function insertSubscription(s: Subscription): void {
  db.insert(subscriptions).values({ id: s.id, ...columns(s), createdAt: s.createdAt, updatedAt: s.updatedAt }).run();
}

/** 合并给出的字段；id / createdAt 不可改。不存在返回 null */
export function updateSubscription(id: string, patch: Partial<Subscription>): Subscription | null {
  // 读改写放进事务：检查循环写状态和界面改设置可能同时到
  return db.transaction((tx) => {
    const row = tx.select().from(subscriptions).where(eq(subscriptions.id, id)).get();
    if (!row) return null;
    const current = deserialize(row);
    const updatedAt = Math.floor(Date.now() / 1000);
    const merged: Subscription = { ...current, ...patch, id, createdAt: current.createdAt, updatedAt };
    tx.update(subscriptions)
      .set({ ...columns(merged), updatedAt })
      .where(eq(subscriptions.id, id))
      .run();
    return merged;
  });
}

export function deleteSubscription(id: string): boolean {
  return db.delete(subscriptions).where(eq(subscriptions.id, id)).run().changes > 0;
}

/** 整体替换，只给测试恢复快照用 */
export function replaceSubscriptions(list: Subscription[]): void {
  db.transaction((tx) => {
    const ids = list.map((s) => s.id);
    if (ids.length === 0) tx.delete(subscriptions).run();
    else tx.delete(subscriptions).where(notInArray(subscriptions.id, ids)).run();
    for (const s of list) {
      tx.insert(subscriptions)
        .values({ id: s.id, ...columns(s), createdAt: s.createdAt, updatedAt: s.updatedAt })
        .onConflictDoUpdate({ target: subscriptions.id, set: { ...columns(s), updatedAt: s.updatedAt } })
        .run();
    }
  });
}
