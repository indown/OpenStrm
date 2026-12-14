"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Loader2, Pause, Pencil, Play, Telescope, Trash2 } from "lucide-react";
import { toast } from "sonner";
import type { SubscriptionCandidate, SubscriptionSummary } from "@openstrm/shared";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { StatusBadge } from "@/components/status-badge";
import { WorkPoster } from "@/components/work-poster";
import { SubscribeDialog } from "@/components/SubscribeDialog";
import { api, type SubscribeListResponse } from "@/lib/api";
import { apiErrorMessage } from "@/lib/axios";
import { usePolling } from "@/hooks/use-polling";
import { airLabel, phaseView, sizeLabel, subscriptionName, subscriptionOrder } from "@/lib/subscribe";

/** 有在找的时候多久刷一次 */
const POLL_MS = 5000;
/** 到点前后这么久算「马上要找」，盯着刷 */
const DUE_SOON_MS = 90_000;

function ago(ms: number): string {
  const d = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (d < 60) return "刚刚";
  if (d < 3600) return `${Math.floor(d / 60)} 分钟前`;
  if (d < 86400) return `${Math.floor(d / 3600)} 小时前`;
  return `${Math.floor(d / 86400)} 天前`;
}

/**
 * 追更页顶上的「等上线」：订了还没入库的片（入库了的也留着，人删）。到了上线时间按片名找资源，合格的自动转存，
 * 剧集入库后变成下面列表里的一条追更（onFollowsChanged 让页面重拉追更列表）。一条订阅都没有就不出现
 */
export function UpcomingSection({ onFollowsChanged }: { onFollowsChanged: () => void }) {
  const [data, setData] = useState<SubscribeListResponse | null>(null);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [editTarget, setEditTarget] = useState<SubscriptionSummary | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<SubscriptionSummary | null>(null);
  const [deleting, setDeleting] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await api.subscribe.list());
    } catch {
      // 读不到就先不显示这一组，别挡着追更列表
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const items = useMemo(() => [...(data?.items ?? [])].sort(subscriptionOrder), [data]);
  const active = useMemo(() => {
    if (!data) return false;
    const now = Date.now();
    return (
      data.watcher.checking.length > 0 ||
      data.items.some((s) => s.status === "checking") ||
      (data.watcher.running && data.items.some((s) => s.enabled && s.status !== "done" && s.nextCheckAt - now < DUE_SOON_MS))
    );
  }, [data]);
  usePolling(load, POLL_MS, { enabled: active });

  const merge = (next: SubscriptionSummary) => setData((prev) => (prev ? { ...prev, items: prev.items.map((s) => (s.id === next.id ? next : s)) } : prev));

  const withBusy = async (id: string, fn: () => Promise<void>) => {
    setBusy((prev) => new Set(prev).add(id));
    try {
      await fn();
    } finally {
      setBusy((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  };

  /** 入库了、转成了追更：下面的追更列表要重拉 */
  const settled = (before: SubscriptionSummary, after: SubscriptionSummary) => {
    if (before.status !== "done" && after.status === "done" && after.result?.followId) onFollowsChanged();
  };

  const doCheck = (s: SubscriptionSummary) =>
    withBusy(s.id, async () => {
      merge({ ...s, status: "checking" });
      try {
        const r = await api.subscribe.check(s.id);
        merge(r.subscription);
        settled(s, r.subscription);
        const name = subscriptionName(s);
        if (r.subscription.status === "done") toast.success(`「${name}」${r.run?.text ?? "入库了"}`);
        else if (r.subscription.status === "error") toast.error(`「${name}」${r.subscription.lastError}`);
        else if (r.subscription.pending.length > s.pending.length)
          toast.info(`「${name}」找到 ${r.subscription.pending.length - s.pending.length} 条${s.mode === "ask" ? "，等你确认" : "拿不准的，看一眼再存"}`);
        else toast.info(`「${name}」这次没找到合格的${r.run?.text ? `：${r.run.text}` : ""}`);
      } catch (err) {
        toast.error(apiErrorMessage(err, "找的时候出错了"));
        void load();
      }
    });

  const doToggle = (s: SubscriptionSummary) =>
    withBusy(s.id, async () => {
      try {
        merge(await api.subscribe.update(s.id, { enabled: !s.enabled }));
        toast.success(s.enabled ? `已暂停「${subscriptionName(s)}」` : `已继续「${subscriptionName(s)}」`);
      } catch (err) {
        toast.error(apiErrorMessage(err, "操作失败"));
      }
    });

  const doPending = (s: SubscriptionSummary, c: SubscriptionCandidate, action: "accept" | "reject") =>
    withBusy(s.id, async () => {
      try {
        const r = await api.subscribe.resolvePending(s.id, c.code, action);
        merge(r.subscription);
        settled(s, r.subscription);
        if (action === "reject") toast.info("好，这条不再提了");
        else toast.success(`「${subscriptionName(s)}」${r.run?.text ?? "入库了"}`);
      } catch (err) {
        toast.error(apiErrorMessage(err, "操作失败"));
        void load();
      }
    });

  const doDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await api.subscribe.remove(deleteTarget.id);
      toast.success(`已删除订阅「${subscriptionName(deleteTarget)}」`);
      setData((prev) => (prev ? { ...prev, items: prev.items.filter((s) => s.id !== deleteTarget.id) } : prev));
      setDeleteTarget(null);
    } catch (err) {
      toast.error(apiErrorMessage(err, "删除失败"));
    } finally {
      setDeleting(false);
    }
  };

  if (!data || items.length === 0) return null;
  const waiting = items.filter((s) => s.status !== "done").length;

  return (
    <section className="space-y-3" aria-label="等上线">
      <div className="space-y-0.5">
        <h2 className="text-base font-medium">
          等上线
          <span className="ml-2 text-sm font-normal text-muted-foreground tabular-nums">{waiting > 0 ? `${waiting} 部在等` : "都入库了"}</span>
        </h2>
        <p className="text-xs text-muted-foreground">
          在资源搜索里选中一部作品就能订阅：到了上线时间按片名找资源，合格的自动转存；剧集入库后变成下面的一条追更，接着追新集。
        </p>
        {!data.searchConfigured && <p className="text-xs text-warning">还没配资源搜索：到设置页「资源搜索」填上 PanSou 的地址，订阅才会去找。</p>}
        {data.watcher.lastError && <p className="break-all text-xs text-destructive">订阅循环最近一次出错：{data.watcher.lastError}</p>}
      </div>
      {/* items-start：卡片各按各的高度，别让一张带着几条候选的卡把同一行的其它卡撑高 */}
      <div className="grid grid-cols-1 items-start gap-3 lg:grid-cols-2 2xl:grid-cols-3">
        {items.map((s) => (
          <SubscriptionCard
            key={s.id}
            s={s}
            busy={busy.has(s.id)}
            onCheck={() => void doCheck(s)}
            onToggle={() => void doToggle(s)}
            onEdit={() => setEditTarget(s)}
            onDelete={() => setDeleteTarget(s)}
            onPending={(c, action) => void doPending(s, c, action)}
          />
        ))}
      </div>

      <SubscribeDialog target={null} existing={editTarget} onOpenChange={(o) => !o && setEditTarget(null)} onSaved={merge} />

      <AlertDialog open={deleteTarget != null} onOpenChange={(o) => !o && setDeleteTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除订阅</AlertDialogTitle>
            <AlertDialogDescription className="break-all">
              不再为「{deleteTarget ? subscriptionName(deleteTarget) : ""}」找资源。已经转存到网盘的、生成的 strm、转成的追更都不受影响。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                void doDelete();
              }}
              disabled={deleting}
            >
              {deleting ? <Loader2 className="size-4 animate-spin" /> : "删除"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

function SubscriptionCard({
  s,
  busy,
  onCheck,
  onToggle,
  onEdit,
  onDelete,
  onPending,
}: {
  s: SubscriptionSummary;
  busy: boolean;
  onCheck: () => void;
  onToggle: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onPending: (c: SubscriptionCandidate, action: "accept" | "reject") => void;
}) {
  const view = phaseView(s);
  const name = subscriptionName(s);
  const done = s.status === "done";
  const checking = s.status === "checking";
  const last = s.recent[0];
  return (
    <div className="flex gap-3 rounded-xl border bg-card p-3">
      <WorkPoster url={s.posterUrl} mediaType={s.mediaType} label={s.title} className="w-14 shrink-0 self-start" sizes="56px" />
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="font-medium leading-snug [overflow-wrap:anywhere]">{name}</div>
            <div className="text-xs text-muted-foreground">
              {/* 填了上线日期的，日期里就有年份（不是今年的会写出来），不再单独写 */}
              {s.year && !s.airFrom ? `${s.year} · ` : ""}
              {airLabel(s)}
              {s.mode === "ask" ? " · 一律先问" : ""}
            </div>
          </div>
          <StatusBadge tone={view.tone} className="mt-0.5">
            {checking && <Loader2 className="animate-spin" />}
            {view.label}
          </StatusBadge>
        </div>
        {view.detail && <p className={`text-xs [overflow-wrap:anywhere] ${s.status === "error" ? "text-destructive" : "text-muted-foreground"}`}>{view.detail}</p>}
        {done && s.result?.note && s.result.code && <p className="text-xs text-warning [overflow-wrap:anywhere]">{s.result.note}</p>}
        {!done && s.lastError && s.status !== "error" && <p className="text-xs text-warning [overflow-wrap:anywhere]">{s.lastError}</p>}
        {last && !done && (
          <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]" title={new Date(last.at).toLocaleString("zh-CN", { hour12: false })}>
            {ago(last.at)}：{last.text}
          </p>
        )}

        {/* 证据强的排前面：一律先问的订阅里，最可能要的那条在最上面 */}
        {[...s.pending].sort((a, b) => Number(b.strong) - Number(a.strong)).map((c) => (
          <div key={c.code} className="space-y-1 rounded-md border bg-muted/30 p-2 text-xs">
            <div className="font-medium [overflow-wrap:anywhere]">{c.title || c.shareTitle || c.code}</div>
            <div className="text-muted-foreground">{c.evidence}</div>
            <div className="text-muted-foreground">
              {c.total} 个文件 · {sizeLabel(c.bytes)}
              {c.resolution ? ` · ${c.resolution}` : ""}
              {c.source ? ` · ${c.source}` : ""}
            </div>
            <div className="line-clamp-2 text-muted-foreground [overflow-wrap:anywhere]" title={c.files.join("\n")}>
              {c.files.slice(0, 3).join("、")}
              {c.total > 3 ? " 等" : ""}
            </div>
            <div className="flex flex-wrap gap-2 pt-0.5">
              <Button size="sm" variant="default" disabled={busy} onClick={() => onPending(c, "accept")}>
                转存这 {c.total} 个
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => onPending(c, "reject")}>
                不是这个
              </Button>
            </div>
          </div>
        ))}

        <div className="flex flex-wrap items-center gap-1 pt-0.5">
          {!done && (
            <>
              <Button size="sm" variant="ghost" className="h-7 px-2" disabled={busy || checking} onClick={onCheck} title="不等下一次，马上按片名找一次">
                {busy && checking ? <Loader2 className="size-3.5 animate-spin" /> : <Telescope className="size-3.5" />}
                立即找一次
              </Button>
              <Button size="sm" variant="ghost" className="h-7 px-2" disabled={busy} onClick={onEdit}>
                <Pencil className="size-3.5" />
                编辑
              </Button>
              <Button size="sm" variant="ghost" className="h-7 px-2" disabled={busy || checking} onClick={onToggle}>
                {s.enabled ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
                {s.enabled ? "暂停" : "继续"}
              </Button>
            </>
          )}
          <Button size="sm" variant="ghost" className="h-7 px-2 text-muted-foreground hover:text-destructive" disabled={busy || checking} onClick={onDelete}>
            <Trash2 className="size-3.5" />
            删除
          </Button>
        </div>
      </div>
    </div>
  );
}
