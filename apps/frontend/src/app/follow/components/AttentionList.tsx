"use client";

/**
 * 追更页最上面的「等你处理」：订阅和追更里要人点头、要人看一眼的都收在这一处，没有就整段不出现。
 * 收哪些、怎么合并、先后在 lib/subscribe.ts 的 attentionOf；方案见 .claude/plans/subscribe.md「订了几十部时的列表」
 */
import { useState } from "react";
import { Loader2 } from "lucide-react";
import type { ShareFollowSummary, SubscriptionSummary } from "@openstrm/shared";
import { Button } from "@/components/ui/button";
import { WorkPoster } from "@/components/work-poster";
import { RELATION_META } from "@/lib/follow";
import { airLabel, allAsk, candidateOrder, hasLeftoverPicks, laterText, subscriptionName, type Attention } from "@/lib/subscribe";
import type { Subscriptions } from "../use-subscriptions";
import { CandidateRow, candidateOf } from "./CandidateRow";

/** 整段先露几件，一部先露几条候选，一件出错里先列几部的名字 */
const ITEMS_SHOWN = 5;
const CANDIDATES_SHOWN = 2;
const NAMES_SHOWN = 6;
/** 一部最多攒几条候选，满了后端先不找新的（services/subscribe/service.ts 的 PENDING_KEEP） */
const CANDIDATES_FULL = 10;

type Props = {
  items: Attention[];
  subscriptions: Pick<Subscriptions, "busy" | "resolve" | "retry" | "clear">;
  followBusy: ReadonlySet<string>;
  onFollowPending: (f: ShareFollowSummary, code: string, action: "accept" | "reject") => Promise<void>;
  /** 点海报、片名：打开这条订阅的弹框（改日期、暂停、删除都在那里） */
  onOpen: (s: SubscriptionSummary) => void;
};

export function AttentionList({ items, ...rest }: Props) {
  const [all, setAll] = useState(false);
  if (items.length === 0) return null;
  const shown = all ? items : items.slice(0, ITEMS_SHOWN);
  const more = items.length - ITEMS_SHOWN;
  return (
    <section aria-labelledby="attention-title" className="@container space-y-3">
      <h2 id="attention-title" className="text-base font-medium">
        等你处理
        <span className="ml-2 text-sm font-normal text-muted-foreground tabular-nums">{items.length}</span>
      </h2>
      <div className="divide-y overflow-hidden rounded-xl border bg-card">
        {shown.map((item) => (
          <AttentionRow key={item.key} item={item} {...rest} />
        ))}
        {more > 0 && <MoreButton className="w-full py-2.5" open={all} label={`再看 ${more} 件`} onClick={() => setAll(!all)} />}
      </div>
    </section>
  );
}

function MoreButton({ open, label, onClick, className }: { open: boolean; label: string; onClick: () => void; className?: string }) {
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onClick}
      className={`rounded-md text-sm text-brand outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50 ${className ?? "w-fit"}`}
    >
      {open ? "收起" : label}
    </button>
  );
}

/** 一件事：左边是哪一部，右边是要处理的 */
function Row({ work, children }: { work: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-1 gap-x-6 gap-y-3 px-3.5 py-3 @2xl:grid-cols-[11rem_minmax(0,1fr)] @5xl:grid-cols-[14.5rem_minmax(0,1fr)]">
      {work}
      <div className="flex min-w-0 flex-col justify-center gap-4 @2xl:gap-2.5">{children}</div>
    </div>
  );
}

function Work({ posterUrl = "", mediaType, name, notes, onOpen }: { posterUrl?: string; mediaType: "movie" | "tv"; name: string; notes: string[]; onOpen?: () => void }) {
  const body = (
    <>
      <WorkPoster url={posterUrl} mediaType={mediaType} className="w-9 shrink-0 @2xl:w-11" sizes="44px" />
      <div className="min-w-0">
        <div className="text-sm font-medium [overflow-wrap:anywhere] group-hover:text-brand">{name}</div>
        {notes.filter(Boolean).map((n) => (
          <div key={n} className="text-xs text-muted-foreground">
            {n}
          </div>
        ))}
      </div>
    </>
  );
  const layout = "flex min-w-0 items-start gap-3 text-left";
  if (!onOpen) return <div className={layout}>{body}</div>;
  return (
    <button type="button" onClick={onOpen} title="看这条订阅：改日期、暂停、删除" className={`group self-start rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 ${layout}`}>
      {body}
    </button>
  );
}

function AttentionRow({ item, subscriptions, followBusy, onFollowPending, onOpen }: { item: Attention } & Omit<Props, "items">) {
  switch (item.kind) {
    case "pick": {
      const s = item.sub;
      const n = s.pending.length;
      // 首选那家的在前（优先级），同一家里证据强的在前：一律先问的订阅里，最可能要的那条在最上面
      const pending = [...s.pending].sort(candidateOrder);
      return (
        <Row
          work={
            <Work
              posterUrl={s.posterUrl}
              mediaType={s.mediaType}
              name={subscriptionName(s)}
              notes={
                hasLeftoverPicks(s)
                  ? [s.result?.followName ? `入库了，在追「${s.result.followName}」` : "入库了", `这 ${n} 条里还有没存过的集`]
                  : [airLabel(s), n >= CANDIDATES_FULL ? `攒满 ${n} 条，处理几条再找` : allAsk(s) ? `找到 ${n} 条，等你确认` : `找到 ${n} 条拿不准的`]
              }
              onOpen={() => onOpen(s)}
            />
          }
        >
          <Candidates
            rows={pending.map((c) => ({
              key: c.code,
              node: <CandidateRow candidate={candidateOf(c)} disabled={subscriptions.busy.has(s.id)} onResolve={(action) => subscriptions.resolve(s, c, action)} />,
            }))}
          />
        </Row>
      );
    }
    case "link": {
      const f = item.follow;
      return (
        <Row work={<Work mediaType="tv" name={f.name} notes={["在追的剧", `找到 ${f.pending.length} 条像是新一期的链接`]} />}>
          <Candidates
            rows={f.pending.map((p) => ({
              key: p.code,
              node: (
                <CandidateRow
                  candidate={{ title: p.title || p.code, why: RELATION_META[p.relation].label, files: p.files, total: p.total, source: p.source }}
                  disabled={followBusy.has(f.id)}
                  onResolve={(action) => onFollowPending(f, p.code, action)}
                />
              ),
            }))}
          />
        </Row>
      );
    }
    case "leftover":
      return <LeftoverRow sub={item.sub} onClear={() => subscriptions.clear([item.sub])} onOpen={() => onOpen(item.sub)} />;
    case "failing":
      return <FailingRow message={item.message} subs={item.subs} onRetry={subscriptions.retry} onOpen={onOpen} />;
  }
}

function Candidates({ rows }: { rows: Array<{ key: string; node: React.ReactNode }> }) {
  const [all, setAll] = useState(false);
  const more = rows.length - CANDIDATES_SHOWN;
  return (
    <>
      {(all ? rows : rows.slice(0, CANDIDATES_SHOWN)).map((r) => (
        <div key={r.key}>{r.node}</div>
      ))}
      {more > 0 && <MoreButton open={all} label={`还有 ${more} 条`} onClick={() => setAll(!all)} />}
    </>
  );
}

const ACTION = "h-9 w-full @2xl:h-8 @2xl:w-auto";
const ACTION_ROW = "grid grid-cols-1 gap-x-4 gap-y-2 @2xl:grid-cols-[minmax(0,1fr)_auto] @2xl:items-center";

function LeftoverRow({ sub: s, onClear, onOpen }: { sub: SubscriptionSummary; onClear: () => Promise<void>; onOpen: () => void }) {
  const [clearing, setClearing] = useState(false);
  return (
    <Row work={<Work posterUrl={s.posterUrl} mediaType={s.mediaType} name={subscriptionName(s)} notes={["入库了，有一步没成"]} onOpen={onOpen} />}>
      <div className={ACTION_ROW}>
        <div className="min-w-0">
          <p className="text-sm text-warning [overflow-wrap:anywhere]">{s.result?.note}</p>
          {s.result?.target && (
            <p className="truncate text-xs text-muted-foreground" title={s.result.target}>
              存到 {s.result.target}
            </p>
          )}
        </div>
        <Button
          size="sm"
          variant="outline"
          className={ACTION}
          disabled={clearing}
          title="只删这条订阅记录，网盘里的文件、strm、追更都不动"
          onClick={() => {
            setClearing(true);
            void onClear().finally(() => setClearing(false));
          }}
        >
          {clearing && <Loader2 className="animate-spin" />}
          清掉这条记录
        </Button>
      </div>
    </Row>
  );
}

function FailingRow({ message, subs, onRetry, onOpen }: { message: string; subs: SubscriptionSummary[]; onRetry: Subscriptions["retry"]; onOpen: (s: SubscriptionSummary) => void }) {
  /** 重找到第几部；没在重找是 0 */
  const [at, setAt] = useState(0);
  const [allNames, setAllNames] = useState(false);
  const first = subs[0];
  const many = subs.length > 1;
  // 一串是一部部找的：找着的过程里有的已经好了、从这一行走掉了，总数按点下去那一刻的说
  const [total, setTotal] = useState(0);
  const running = at > 0 || subs.some((s) => s.status === "checking");
  const retry = async () => {
    setTotal(subs.length);
    setAt(1);
    try {
      await onRetry(subs, setAt);
    } finally {
      setAt(0);
    }
  };
  const names = allNames ? subs : subs.slice(0, NAMES_SHOWN);
  return (
    <Row
      work={
        <Work
          posterUrl={first.posterUrl}
          mediaType={first.mediaType}
          name={many ? `${subscriptionName(first)} 等 ${subs.length} 部` : subscriptionName(first)}
          notes={many ? ["这次都没找成"] : [airLabel(first), "这次没找成"]}
          onOpen={many ? undefined : () => onOpen(first)}
        />
      }
    >
      <div className={ACTION_ROW}>
        <div className="min-w-0 space-y-0.5">
          <p className="text-sm text-destructive [overflow-wrap:anywhere]">{message}</p>
          {many && (
            <p className="text-xs text-muted-foreground">
              {names.map((s, i) => (
                <span key={s.id}>
                  {i > 0 && "、"}
                  <button type="button" className="rounded-sm outline-none hover:text-brand hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50" onClick={() => onOpen(s)}>
                    {subscriptionName(s)}
                  </button>
                </span>
              ))}
              {subs.length > NAMES_SHOWN && (
                <>
                  {" "}
                  <button type="button" className="text-brand hover:underline" aria-expanded={allNames} onClick={() => setAllNames(!allNames)}>
                    {allNames ? "收起" : `还有 ${subs.length - NAMES_SHOWN} 部`}
                  </button>
                </>
              )}
            </p>
          )}
          <p className="text-xs text-muted-foreground">{laterText(Math.min(...subs.map((s) => s.nextCheckAt)))}会自己再试</p>
        </div>
        <Button size="sm" variant="outline" className={ACTION} disabled={running} onClick={() => void retry()}>
          {running && <Loader2 className="animate-spin" />}
          {at > 0 && total > 1 ? `在找第 ${at} / ${total} 部` : running ? "在找" : many ? "都再找一次" : "再找一次"}
        </Button>
      </div>
    </Row>
  );
}
