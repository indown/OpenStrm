/**
 * 追更列分享目录的公共部分：翻页拼齐、递归、上限。定时检查（service.ts 的 listScope）和换链接（看一条新链接里有什么）共用。
 */
import { moduleLogger } from "../../lib/logger.js";
import type { ShareEntry, ShareProvider, ShareSession } from "../drive/types.js";
import type { ListedEntry } from "./diff.js";

const log = moduleLogger("follow");

/** 递归列目录的上限：整站合集级的分享不该拿追更来盯 */
export const LISTING = { MAX_DEPTH: 4, MAX_ENTRIES: 3000, MAX_REQUESTS: 30 } as const;

export class FollowTooLargeError extends Error {}

export interface Budget {
  requests: number;
}

/** 列目录时顺路拿到的分享信息（哪一页带了就记哪一页的）：标题、分享者、创建时间、还能不能存、什么时候到期 */
export interface ShareMeta {
  title?: string;
  ownerId?: string;
  createdAt?: number;
  /** 列得出来、但已经存不了了（过了有效期）：原因的原话 */
  forbidden?: string;
  expiresAt?: number;
}

export function toEntry(item: ShareEntry, prefix: string): ListedEntry {
  const entry: ListedEntry = {
    path: prefix ? `${prefix}/${item.name}` : item.name,
    isDir: item.isDir,
    id: String(item.id),
  };
  if (item.hash) entry.sha1 = item.hash;
  if (item.size != null) entry.size = item.size;
  if (item.token) entry.token = item.token;
  return entry;
}

/** 一个目录翻页拼齐 */
export async function listAll(share: ShareProvider, session: ShareSession, dirId: string, budget: Budget, meta?: ShareMeta): Promise<ShareEntry[]> {
  const out: ShareEntry[] = [];
  let cursor: string | undefined;
  for (;;) {
    if (++budget.requests > LISTING.MAX_REQUESTS) {
      throw new FollowTooLargeError(`分享目录太大（列了 ${LISTING.MAX_REQUESTS} 次还没列完），追更只适合剧集级的目录`);
    }
    const page = await share.list(session, dirId, cursor);
    if (meta) {
      if (page.title && !meta.title) meta.title = page.title;
      if (page.ownerId && !meta.ownerId) meta.ownerId = page.ownerId;
      if (page.createdAt && !meta.createdAt) meta.createdAt = page.createdAt;
      if (page.forbidden && !meta.forbidden) meta.forbidden = page.forbidden;
      if (page.expiresAt && !meta.expiresAt) meta.expiresAt = page.expiresAt;
    }
    out.push(...page.entries);
    if (!page.next || page.entries.length === 0) return out;
    cursor = page.next;
  }
}

/** 已经列出来的一层：记下每一项，目录接着往下列 */
export async function walkEntries(
  share: ShareProvider,
  session: ShareSession,
  items: ShareEntry[],
  prefix: string,
  depth: number,
  budget: Budget,
  out: ListedEntry[],
  meta?: ShareMeta,
): Promise<void> {
  for (const item of items) {
    // 名字带 / 的条目没法用路径表示（会被当成子目录去找落点，每轮都失败），网盘侧的遍历同样跳过它
    if (item.name.includes("/")) {
      log.warn(`追更：分享里「${prefix ? `${prefix}/` : ""}${item.name}」的名字带 /，跳过`);
      continue;
    }
    const entry = toEntry(item, prefix);
    out.push(entry);
    if (out.length > LISTING.MAX_ENTRIES) {
      throw new FollowTooLargeError(`分享目录太大（超过 ${LISTING.MAX_ENTRIES} 项），追更只适合剧集级的目录`);
    }
    if (item.isDir && depth < LISTING.MAX_DEPTH) await walk(share, session, item.id, entry.path, depth + 1, budget, out, meta);
  }
}

/** 从一个目录起整棵列出来，路径带上 prefix */
export async function walk(
  share: ShareProvider,
  session: ShareSession,
  dirId: string,
  prefix: string,
  depth: number,
  budget: Budget,
  out: ListedEntry[],
  meta?: ShareMeta,
): Promise<void> {
  await walkEntries(share, session, await listAll(share, session, dirId, budget, meta), prefix, depth, budget, out, meta);
}
