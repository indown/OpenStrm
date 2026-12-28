"use client";

/**
 * 追更页上的订阅：列表、盯着刷、每个操作。「等你处理」「等上线」和弹框用的是同一份，改了一处三处都跟着变。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type { SubscriptionCandidate, SubscriptionSummary } from "@openstrm/shared";
import { useDueWatch } from "@/hooks/use-due-watch";
import { usePolling } from "@/hooks/use-polling";
import { api, type SubscribeListResponse } from "@/lib/api";
import { mapLimit } from "@/lib/async";
import { apiErrorMessage, apiErrorStatus } from "@/lib/axios";
import { subscriptionName } from "@/lib/subscribe";
import { retryFailing, retryOutcome } from "@/lib/subscribe-retry";

/** 有在找的、有到点的时候多久刷一次 */
const POLL_MS = 5000;
/** 清记录时同时发几个删除 */
const CLEAR_CONCURRENCY = 4;

export type Subscriptions = ReturnType<typeof useSubscriptions>;

export function useSubscriptions({ onFollowsChanged }: { /** 剧集入库后转成了追更：下面的追更列表要重拉 */ onFollowsChanged: () => void }) {
  const [data, setData] = useState<SubscribeListResponse | null>(null);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  // 列表和单条操作的响应会交错：在飞的旧列表不能盖掉刚换上的那一条
  const seq = useRef(0);
  /** 重找一串的时候看最新的样子：后台循环可能已经替它找过了 */
  const latest = useRef<SubscribeListResponse | null>(null);
  latest.current = data;

  const reload = useCallback(async () => {
    const my = ++seq.current;
    try {
      const res = await api.subscribe.list();
      if (my === seq.current) setData(res);
    } catch {
      // 读不到就先不显示订阅，别挡着追更列表
    }
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);

  const open = useMemo(() => data?.items.filter((s) => s.status !== "done"), [data]);
  const due = useDueWatch(open, data?.watcher.running === true);
  const checking = (data?.watcher.checking.length ?? 0) > 0 || Boolean(data?.items.some((s) => s.status === "checking"));
  usePolling(reload, POLL_MS, { enabled: due || checking });

  const change = (fn: (items: SubscriptionSummary[]) => SubscriptionSummary[]) => {
    seq.current += 1;
    setData((prev) => (prev ? { ...prev, items: fn(prev.items) } : prev));
  };
  const merge = (next: SubscriptionSummary) => change((items) => items.map((s) => (s.id === next.id ? next : s)));
  const drop = (ids: ReadonlySet<string>) => change((items) => items.filter((s) => !ids.has(s.id)));

  const withBusy = async <T,>(id: string, fn: () => Promise<T>): Promise<T> => {
    setBusy((prev) => new Set(prev).add(id));
    try {
      return await fn();
    } finally {
      setBusy((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  };

  /** 入库转成了追更、或者入库以后又往追更里补了集：追更那边跟着变了 */
  const settled = (before: SubscriptionSummary, after: SubscriptionSummary) => {
    if (after.status !== "done" || !after.result?.followId) return;
    if (before.status !== "done" || after.result.total !== before.result?.total) onFollowsChanged();
  };

  /** 找一次，把结果换上；接口报错照抛 */
  const find = (s: SubscriptionSummary) =>
    withBusy(s.id, async () => {
      change((items) => items.map((x) => (x.id === s.id ? { ...x, status: "checking" } : x)));
      try {
        const r = await api.subscribe.check(s.id);
        merge(r.subscription);
        settled(s, r.subscription);
        return r;
      } catch (err) {
        void reload();
        throw err;
      }
    });

  /** 弹框里的「立即找一次」。要一两分钟，人可能早把弹框关了：seen 回 true（还开着这一条）就不再弹提示，结果弹框里写着 */
  const check = async (s: SubscriptionSummary, seen: () => boolean) => {
    const name = subscriptionName(s);
    try {
      const { subscription: after, run } = await find(s);
      if (seen()) return;
      if (after.status === "done") toast.success(`「${name}」${run?.text ?? "入库了"}`);
      // 看这一次的动静，不看订阅的状态：还没到上线时间的没找成，不算这条订阅出错
      else if (run?.error) toast.error(`「${name}」${run.text}`);
      else if (after.pending.length > s.pending.length)
        toast.info(`「${name}」找到 ${after.pending.length - s.pending.length} 条${s.mode === "ask" ? "，等你确认" : "拿不准的，看一眼再存"}`);
      else toast.info(`「${name}」这次没找到合格的${run?.text ? `：${run.text}` : ""}`);
    } catch (err) {
      toast.error(apiErrorMessage(err, "找的时候出错了"));
    }
  };

  /** 同一个原因没找成的几部重新找一遍。点了就找到底：离开这一页也接着找，找完照样弹提示 */
  const retry = async (subs: SubscriptionSummary[], onProgress: (at: number) => void) => {
    const result = await retryFailing(subs, {
      latest: (id) => latest.current?.items.find((x) => x.id === id),
      find: async (s) => {
        try {
          return (await find(s)).subscription;
        } catch (err) {
          // 409 是后台循环正好在找它
          if (apiErrorStatus(err) === 409) return null;
          throw err;
        }
      },
      describe: (err) => apiErrorMessage(err, "找的时候出错了"),
      onProgress,
    });
    if (result.tried === 0) return;
    const said = retryOutcome(result);
    toast[said.tone](said.text);
  };

  const toggle = (s: SubscriptionSummary) =>
    withBusy(s.id, async () => {
      try {
        merge(await api.subscribe.update(s.id, { enabled: !s.enabled }));
        toast.success(s.enabled ? `已暂停「${subscriptionName(s)}」` : `已继续「${subscriptionName(s)}」`);
      } catch (err) {
        toast.error(apiErrorMessage(err, "操作失败"));
      }
    });

  /** 等人点头的候选：转存，或者不是这个 */
  const resolve = (s: SubscriptionSummary, c: SubscriptionCandidate, action: "accept" | "reject") =>
    withBusy(s.id, async () => {
      try {
        const r = await api.subscribe.resolvePending(s.id, c.code, action);
        merge(r.subscription);
        settled(s, r.subscription);
        if (action === "reject") toast.info("好，这条不再提了");
        else toast.success(`「${subscriptionName(s)}」${r.run?.text ?? "入库了"}`);
      } catch (err) {
        toast.error(apiErrorMessage(err, "操作失败"));
        void reload();
      }
    });

  /** 删一条订阅；回删没删成 */
  const remove = async (s: SubscriptionSummary): Promise<boolean> => {
    try {
      await api.subscribe.remove(s.id);
      drop(new Set([s.id]));
      toast.success(`已删除订阅「${subscriptionName(s)}」`);
      return true;
    } catch (err) {
      toast.error(apiErrorMessage(err, "删除失败"));
      return false;
    }
  };

  /** 清掉入库了的记录。别处已经删掉的（404）也算清掉了 */
  const clear = async (subs: SubscriptionSummary[]) => {
    const errors = await mapLimit(subs, CLEAR_CONCURRENCY, (s) => api.subscribe.remove(s.id).then(() => null, (err: unknown) => (apiErrorStatus(err) === 404 ? null : { err })));
    const failed = errors.filter((x) => x !== null);
    drop(new Set(subs.filter((_, i) => errors[i] === null).map((s) => s.id)));
    if (failed.length > 0) toast.error(`有 ${failed.length} 条没清掉：${apiErrorMessage(failed[0].err, "删除失败")}`);
    else toast.success(subs.length === 1 ? `清掉了「${subscriptionName(subs[0])}」的记录` : `清掉了 ${subs.length} 条记录`);
  };

  return { data, items: data?.items ?? [], busy, reload, merge, check, retry, toggle, resolve, remove, clear };
}
