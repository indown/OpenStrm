"use client";

/**
 * 点海报、片名打开的订阅详情：现在什么状况、最近几次为什么没找到、会存到哪，和这条订阅的全部操作。
 * 没处理的候选在这里也能点：停着的订阅不进「等你处理」，只有这里看得到。改上线时间、存到哪走 SubscribeDialog
 */
import { useEffect, useState } from "react";
import { Loader2, Pause, Pencil, Play, Telescope, Trash2 } from "lucide-react";
import type { SubscriptionCandidate, SubscriptionSummary } from "@openstrm/shared";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { StatusBadge } from "@/components/status-badge";
import { WorkPoster } from "@/components/work-poster";
import { fmtTime, fmtWhen } from "@/lib/format";
import { airLabel, candidateOrder, driveName, fallbackOffText, fallbackWhen, isFailing, landingText, laterText, phaseView, subscriptionName } from "@/lib/subscribe";
import { cn } from "@/lib/utils";
import { CandidateRow, candidateOf } from "./CandidateRow";

/** 这么久以内找的算「刚刚」 */
const FRESH_MS = 60_000;
/** 手机上四个按钮要摆在一行：次要的几个不带图标 */
const MINOR = "[&>svg]:hidden sm:[&>svg]:block";

type Props = {
  sub: SubscriptionSummary | null;
  busy: boolean;
  /** 任务的网盘目录；undefined 是任务列表还没拿到，null 是任务已经删了 */
  originPath: string | null | undefined;
  /** 选了上线后续到哪条追更 */
  followName?: string;
  onOpenChange: (open: boolean) => void;
  /** 关掉以后把焦点还给打开它的那张海报、那个片名 */
  onReturnFocus: () => void;
  onCheck: (s: SubscriptionSummary) => void;
  onToggle: (s: SubscriptionSummary) => void;
  onEdit: (s: SubscriptionSummary) => void;
  onDelete: (s: SubscriptionSummary) => void;
  onResolve: (s: SubscriptionSummary, c: SubscriptionCandidate, action: "accept" | "reject") => Promise<void>;
};

export function SubscriptionDialog({ sub, onOpenChange, onReturnFocus, ...rest }: Props) {
  // 关的时候 sub 先变成 null：留着上一条，淡出时别闪空
  const [last, setLast] = useState(sub);
  useEffect(() => {
    if (sub) setLast(sub);
  }, [sub]);
  const s = sub ?? last;
  return (
    <Dialog open={sub !== null} onOpenChange={onOpenChange}>
      <DialogContent
        className="flex max-h-[85vh] flex-col gap-4"
        onCloseAutoFocus={(e) => {
          // Radix 只会把焦点还给 DialogTrigger，这个弹框是受控打开的、没有：不管的话焦点掉回页面开头，几十张海报要从头 Tab
          e.preventDefault();
          onReturnFocus();
        }}
      >
        {s && <Detail s={s} {...rest} />}
      </DialogContent>
    </Dialog>
  );
}

function Detail({ s, busy, originPath, followName, onCheck, onToggle, onEdit, onDelete, onResolve }: Omit<Props, "sub" | "onOpenChange" | "onReturnFocus"> & { s: SubscriptionSummary }) {
  const view = phaseView(s);
  const done = s.status === "done";
  const checking = s.status === "checking";
  const waiting = s.phase === "waiting";
  /** 下次什么时候自己去找：等上线的、停了的上面那句已经说了 */
  const later = laterText(s.nextCheckAt);
  const next = done || checking || !s.enabled || waiting ? "" : isFailing(s) ? `${later}会自己再试` : later === "马上" ? "马上会再找一次" : `下次${later}`;
  // 入库了也可能留着候选：一季的几集分在几条分享里，这几条里还有没存过的集，点了只补那几集
  const pending = [...s.pending].sort(candidateOrder);
  /** 首选那家找不到时：换到哪、几时起；不换的说原因（设置里没配的不说） */
  const fallback = done ? "" : s.fallbackPlan ? `${fallbackWhen(s.fallbackPlan)}，存进 ${s.fallbackPlan.path}` : fallbackOffText(s.fallbackOff);
  return (
    <>
      <DialogHeader>
        <div className="flex gap-4">
          <WorkPoster url={s.posterUrl} mediaType={s.mediaType} className="w-20 shrink-0 self-start sm:w-24" sizes="96px" />
          <div className="min-w-0 flex-1 space-y-3 text-left">
            <div className="space-y-1 pr-6">
              <DialogTitle className="leading-snug [overflow-wrap:anywhere]">{subscriptionName(s)}</DialogTitle>
              <DialogDescription>
                {s.mediaType === "tv" ? "剧集" : "电影"}，{airLabel(s)}
              </DialogDescription>
            </div>
            <div className="space-y-1 text-sm">
              <StatusBadge tone={view.tone}>
                {checking && <Loader2 className="animate-spin" />}
                {view.label}
              </StatusBadge>
              {view.detail && <p className={cn("[overflow-wrap:anywhere]", s.status === "error" && "text-destructive")}>{view.detail}</p>}
              {next && <p className="text-xs text-muted-foreground">{next}</p>}
              {/* 状态正常、但后端留了一句：没配资源搜索、候选攒满了先不找，或者出错以后后端重启过 */}
              {!done && !checking && s.status !== "error" && s.lastError && <p className="text-xs text-warning [overflow-wrap:anywhere]">{s.lastError}</p>}
              {done && s.result?.code && s.result.note && <p className="text-xs text-warning [overflow-wrap:anywhere]">{s.result.note}</p>}
            </div>
          </div>
        </div>
      </DialogHeader>

      <div className="-mx-1 min-h-0 flex-1 space-y-4 overflow-y-auto border-t px-1 pt-4">
        {pending.length > 0 && (
          <div className="@container space-y-4">
            <h3 className="text-sm font-medium">{done ? `这 ${pending.length} 条里还有没存过的集` : `等你确认的 ${pending.length} 条`}</h3>
            {pending.map((c) => (
              <CandidateRow key={c.code} candidate={candidateOf(c)} disabled={busy} onResolve={(action) => onResolve(s, c, action)} />
            ))}
          </div>
        )}
        <dl className="grid grid-cols-[4rem_minmax(0,1fr)] gap-x-3 gap-y-3 text-sm">
          {(s.recent.length > 0 || (!done && !waiting)) && (
            <Field name="最近几次">
              {s.recent.length === 0 ? (
                <span className="text-muted-foreground">还没找过</span>
              ) : (
                <ul className="space-y-2">
                  {s.recent.map((r) => {
                    // 点了「立即找一次」，结果常常和上回一模一样（后端只更新时间，不加一条）：标出来，不然看不出找过了。
                    // 正在找的时候不标：那还是上一回的
                    const fresh = !checking && Date.now() - r.at < FRESH_MS;
                    return (
                      <li key={r.at}>
                        <div className={cn("text-xs tabular-nums", fresh ? "font-medium text-brand" : "text-muted-foreground")} title={fmtTime(r.at)}>
                          {fresh ? "刚刚" : fmtWhen(r.at)}
                        </div>
                        <div className={cn("[overflow-wrap:anywhere]", r.error && "text-destructive")}>{r.text}</div>
                      </li>
                    );
                  })}
                </ul>
              )}
              {!done && s.examinedCount > 0 && <p className="mt-2 text-xs text-muted-foreground">看过、没用上的分享有 {s.examinedCount} 条。</p>}
            </Field>
          )}
          <Field name="存到">
            <span className="[overflow-wrap:anywhere]">
              {done && s.result?.target ? s.result.target : followName ? `追更「${followName}」存的地方，上线后续到它上面` : originPath === undefined ? "…" : landingText(s, originPath)}
              {done && s.result?.fallback && <span className="text-muted-foreground">（存进了备用的{driveName(s.result.fallback.kind)}）</span>}
            </span>
          </Field>
          {fallback && (
            <Field name="找不到时">
              <span className={cn("[overflow-wrap:anywhere]", !s.fallbackPlan && "text-muted-foreground")}>{fallback}</span>
            </Field>
          )}
          {done && s.result?.code && s.result.total > 0 && (
            <Field name="存了什么">
              <span title={s.result.files.join("\n")}>
                {s.result.total} 个文件，生成 {s.result.generated} 个 strm
              </span>
            </Field>
          )}
          {!done && (
            <Field name="找到以后">{s.mode === "ask" ? "一律先问你" : "把握大的自动存，拿不准的先问你"}</Field>
          )}
          {!done && s.keyword && <Field name="搜的词">{s.keyword}</Field>}
        </dl>
      </div>

      <DialogFooter className="flex-row flex-wrap items-center justify-end gap-2">
        <Button variant="ghost" size="sm" className={cn("mr-auto text-destructive hover:text-destructive", MINOR)} disabled={busy || checking} onClick={() => onDelete(s)}>
          <Trash2 />
          删除
        </Button>
        {!done && (
          <>
            <Button variant="outline" size="sm" className={MINOR} disabled={busy} onClick={() => onEdit(s)}>
              <Pencil />
              编辑
            </Button>
            {s.enabled && (
              <Button variant="outline" size="sm" className={MINOR} disabled={busy || checking} onClick={() => onToggle(s)}>
                <Pause />
                暂停
              </Button>
            )}
            <Button size="sm" variant={s.enabled ? "default" : "outline"} disabled={busy || checking} onClick={() => onCheck(s)} title="不等下一次，马上按片名找一次">
              {checking ? <Loader2 className="animate-spin" /> : <Telescope />}
              {checking ? "在找" : "立即找一次"}
            </Button>
            {!s.enabled && (
              <Button size="sm" disabled={busy || checking} onClick={() => onToggle(s)}>
                <Play />
                继续
              </Button>
            )}
          </>
        )}
      </DialogFooter>
    </>
  );
}

function Field({ name, children }: { name: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{name}</dt>
      <dd className="min-w-0">{children}</dd>
    </>
  );
}
