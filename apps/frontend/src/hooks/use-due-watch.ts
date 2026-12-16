"use client";

import { useEffect, useMemo, useState } from "react";
import { dueSoon, msUntilDue } from "@/lib/follow";

/** setTimeout 最长能定这么久（32 位有符号毫秒，约 24.8 天），再长会立刻响 */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * 有没有到点了、后台循环马上会查的（追更、订阅都用）：有就该盯着刷，不然查到的新增、找到的候选要手动刷新才看得到。
 *
 * 「到点」是时间走出来的，列表数据不会跟着变：给最近一条开着的到点的那一刻定个闹钟，响了再算一次。
 * 不定的话，打开时离到点还远的页面一直不知道后台已经查过了。循环没在跑就没人查，不盯。
 * items 要传稳定的引用（列表数据本身，或者 useMemo 过的），不然每次渲染都重定一遍闹钟
 */
export function useDueWatch(items: ReadonlyArray<{ enabled: boolean; nextCheckAt: number }> | undefined, running: boolean): boolean {
  /** 闹钟响的时刻，没响过是 0 */
  const [alarm, setAlarm] = useState(0);
  useEffect(() => {
    if (!running || !items) return;
    const wait = msUntilDue(items, Date.now());
    if (wait === null || wait === 0) return;
    const delay = Math.min(wait, MAX_TIMER_MS);
    const at = Date.now() + delay;
    const timer = setTimeout(() => setAlarm(at), delay);
    return () => clearTimeout(timer);
  }, [items, running, alarm]);

  return useMemo(() => {
    // 闹钟和 Date.now() 不是同一只钟，早响一两毫秒也算到点了
    const now = Math.max(Date.now(), alarm);
    return running && Boolean(items?.some((x) => dueSoon(x, now)));
  }, [items, running, alarm]);
}
