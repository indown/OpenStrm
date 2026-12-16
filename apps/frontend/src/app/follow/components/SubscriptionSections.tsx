"use client";

/** 追更页上订阅的两段（等你处理、等上线）和它们共用的弹框。追更按片名找到的候选也收在「等你处理」里 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import type { ShareFollowSummary, SubscriptionSummary } from "@openstrm/shared";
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
import { SubscribeDialog } from "@/components/SubscribeDialog";
import { attentionOf, subscriptionName } from "@/lib/subscribe";
import type { Subscriptions } from "../use-subscriptions";
import { AttentionList } from "./AttentionList";
import { SubscriptionDialog } from "./SubscriptionDialog";
import { SubscriptionShelf } from "./SubscriptionShelf";

export function SubscriptionSections({
  subscriptions,
  follows,
  followBusy,
  taskPaths,
  onFollowPending,
  onUnknownTask,
}: {
  subscriptions: Subscriptions;
  follows: ShareFollowSummary[];
  followBusy: ReadonlySet<string>;
  /** 任务 id → 网盘目录；null 是还没拿到 */
  taskPaths: Record<string, string> | null;
  onFollowPending: (f: ShareFollowSummary, code: string, action: "accept" | "reject") => Promise<void>;
  /** 换到了一个名单里没有的任务（打开这一页以后才建的）：重新拿一次，不然会写成「任务已删除」 */
  onUnknownTask: () => void;
}) {
  const { items, busy } = subscriptions;
  const [openId, setOpenId] = useState<string | null>(null);
  const [editing, setEditing] = useState<SubscriptionSummary | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<SubscriptionSummary | null>(null);
  const [deleting, setDeleting] = useState(false);
  // 找一次要一两分钟，回来的时候看的是那一刻开着哪一条，不是点下去的时候
  const openNow = useRef(openId);
  openNow.current = openId;
  // 弹框开着就去了别的页：结果没地方看了，照样要弹提示
  useEffect(
    () => () => {
      openNow.current = null;
    },
    [],
  );

  const attention = useMemo(() => attentionOf(items, follows), [items, follows]);
  const opened = items.find((s) => s.id === openId) ?? null;
  const opener = useRef<Element | null>(null);
  const open = (s: SubscriptionSummary) => {
    opener.current = document.activeElement;
    setOpenId(s.id);
  };

  const saved = (s: SubscriptionSummary) => {
    subscriptions.merge(s);
    if (taskPaths && !(s.taskId in taskPaths)) onUnknownTask();
  };

  const doDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    if (await subscriptions.remove(deleteTarget)) {
      setDeleteTarget(null);
      setOpenId(null);
    }
    setDeleting(false);
  };

  return (
    <>
      <AttentionList items={attention} subscriptions={subscriptions} followBusy={followBusy} onFollowPending={onFollowPending} onOpen={open} />
      <SubscriptionShelf subscriptions={subscriptions} attention={attention.length > 0} onOpen={open} />

      <SubscriptionDialog
        sub={opened}
        busy={opened !== null && busy.has(opened.id)}
        originPath={taskPaths && opened ? (taskPaths[opened.taskId] ?? null) : undefined}
        followName={opened?.followId ? follows.find((f) => f.id === opened.followId)?.name : undefined}
        onOpenChange={(o) => !o && setOpenId(null)}
        onReturnFocus={() => {
          if (opener.current instanceof HTMLElement && opener.current.isConnected) opener.current.focus();
        }}
        onCheck={(s) => void subscriptions.check(s, () => openNow.current === s.id)}
        onToggle={(s) => void subscriptions.toggle(s)}
        onEdit={setEditing}
        onDelete={setDeleteTarget}
        onResolve={subscriptions.resolve}
      />
      <SubscribeDialog target={null} existing={editing} onOpenChange={(o) => !o && setEditing(null)} onSaved={saved} />

      <AlertDialog open={deleteTarget !== null} onOpenChange={(o) => !o && setDeleteTarget(null)}>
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
    </>
  );
}
