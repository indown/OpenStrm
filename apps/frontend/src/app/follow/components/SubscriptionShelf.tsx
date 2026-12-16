"use client";

/**
 * 追更页的「等上线」：订了的片按日子挂在一条时间轴上，横着一排海报。
 *
 * 这一段的高度是固定的，订几十部也一样：平时只看得到最近的一截，远的往右滚；「展开」是同一条轴折行铺开，
 * 同时给一个按片名找的输入框。在「等你处理」里的不在这里重复放。点海报开弹框，和收藏夹一个习惯。
 * 怎么分段、海报下写什么在 lib/subscribe.ts（shelfGroups / tileLine），方案见 .claude/plans/subscribe.md「订了几十部时的列表」
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, Loader2, Search } from "lucide-react";
import Link from "next/link";
import type { SubscriptionSummary } from "@openstrm/shared";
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
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { FieldHint } from "@/components/field-hint";
import { ViewChip } from "@/components/view-chip";
import { WorkPoster } from "@/components/work-poster";
import { hasLeftover, matchesTitle, shelfGroups, shelfViews, subscriptionName, type ShelfGroup, type ShelfTile, type ShelfView } from "@/lib/subscribe";
import { cn } from "@/lib/utils";
import type { Subscriptions } from "../use-subscriptions";

const VIEWS: Array<{ key: ShelfView; label: string }> = [
  { key: "live", label: "在等" },
  { key: "paused", label: "停了" },
  { key: "done", label: "已入库" },
];
/** 展开后多于这么多部才给按片名找的输入框：少的一眼就看完了 */
const SEARCH_FROM = 12;

export function SubscriptionShelf({ subscriptions, attention, onOpen }: { subscriptions: Pick<Subscriptions, "data" | "items" | "clear">; /** 「等你处理」里有没有东西 */ attention: boolean; onOpen: (s: SubscriptionSummary) => void }) {
  const { data, items, clear } = subscriptions;
  /** 人点过的那一类；没点过的看在等的，一部在等的都没有就先收着 */
  const [picked, setPicked] = useState<ShelfView | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [query, setQuery] = useState("");
  const [clearing, setClearing] = useState(false);
  const track = useTrack();
  const toggleExpanded = () => {
    setExpanded(!expanded);
    // 收起来就看不到输入框了，留着上回的字会让下次展开少一截
    setQuery("");
  };

  if (!data || items.length === 0) return null;
  const views = shelfViews(items);
  // 点过的那一类空了（清掉了、都继续了）就回到默认
  const view = picked && views[picked].length > 0 ? picked : views.live.length > 0 ? "live" : null;
  const chips = VIEWS.filter((v) => views[v.key].length > 0);
  const warning = !data.searchConfigured || data.watcher.lastError;
  // 订的几部全在「等你处理」里：光一个标题没有用
  if (chips.length === 0 && !warning) return null;

  const shown = view ? views[view] : [];
  const searchable = expanded && shown.length > SEARCH_FROM;
  const matched = searchable ? shown.filter((s) => matchesTitle(s, query)) : shown;
  const groups = view ? shelfGroups(view, matched) : [];
  const only = chips.length === 1 && chips[0].key === "live";
  // 有一步没成的还等着人处理（在「等你处理」里一条条清），别跟着一把清掉
  const clearable = views.done.filter((s) => !hasLeftover(s));
  const kept = views.done.length - clearable.length;

  return (
    <section aria-labelledby="shelf-title" className="space-y-3">
      <div className="flex min-h-8 flex-wrap items-center gap-x-2 gap-y-2 sm:gap-x-3">
        <h2 id="shelf-title" className="flex items-center gap-1.5 text-base font-medium">
          等上线
          <FieldHint label="订阅是怎么回事">
            在资源搜索里选中一部作品就能订阅：到了上线时间按片名找资源，合格的自动转存；剧集入库后变成下面的一条追更，接着追新集。
          </FieldHint>
        </h2>
        {only ? (
          <span className="text-sm text-muted-foreground tabular-nums">{views.live.length} 部在等</span>
        ) : (
          <div className="flex flex-wrap gap-1.5">
            {chips.map((v) => (
              <ViewChip
                key={v.key}
                active={view === v.key}
                label={v.label}
                count={views[v.key].length}
                // 一部在等的都没有时，再点一下收回去
                onClick={() => setPicked(view === v.key && views.live.length === 0 ? null : v.key)}
              />
            ))}
          </div>
        )}
        {view && (
          <div className="ml-auto flex items-center gap-1.5">
            {view === "done" && clearable.length > 0 && (
              <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={() => setClearing(true)}>
                清掉这些记录
              </Button>
            )}
            {searchable && (
              <div className="relative hidden sm:block">
                <SearchBox value={query} onChange={setQuery} />
              </div>
            )}
            {(expanded || track.left || track.right) && (
              <Button variant="ghost" size="sm" className="px-2 text-muted-foreground sm:px-3" aria-expanded={expanded} onClick={toggleExpanded}>
                {expanded ? "收起" : "展开"}
                {/* 手机上标题、三个筛选和它正好一行，图标放不下 */}
                <ChevronDown className={cn("hidden transition-transform motion-reduce:transition-none sm:block", expanded && "rotate-180")} />
              </Button>
            )}
            {!expanded && (track.left || track.right) && (
              // 触屏直接滑；鼠标没有横着滚的办法，要有按钮
              <div className="flex gap-1.5 pointer-coarse:hidden">
                <Button variant="outline" size="icon" className="size-8 rounded-full" aria-label="往前看" disabled={!track.left} onClick={() => track.move(-1)}>
                  <ChevronLeft />
                </Button>
                <Button variant="outline" size="icon" className="size-8 rounded-full" aria-label="往后看" disabled={!track.right} onClick={() => track.move(1)}>
                  <ChevronRight />
                </Button>
              </div>
            )}
          </div>
        )}
      </div>
      {!data.searchConfigured && (
        <p className="text-xs text-warning">
          还没配资源搜索，订阅不会去找：到
          <Link href="/settings#pansou" className="mx-0.5 underline">
            设置页「资源搜索」
          </Link>
          填上 PanSou 的地址。
        </p>
      )}
      {data.watcher.lastError && <p className="text-xs break-all text-destructive">订阅循环最近一次出错：{data.watcher.lastError}</p>}
      {searchable && (
        <div className="relative sm:hidden">
          <SearchBox value={query} onChange={setQuery} />
        </div>
      )}
      {!view && !attention && <p className="text-sm text-muted-foreground">没有在等的了。</p>}
      {view && groups.length === 0 && <p className="py-6 text-center text-sm text-muted-foreground">没有片名里带「{query.trim()}」的。</p>}
      {groups.length > 0 && (expanded ? <Wall groups={groups} onOpen={onOpen} /> : <Track key={view} track={track} groups={groups} onOpen={onOpen} />)}

      <AlertDialog open={clearing} onOpenChange={setClearing}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>清掉 {clearable.length} 条已入库的记录？</AlertDialogTitle>
            <AlertDialogDescription>
              只删订阅记录。已经转存到网盘的、生成的 strm、转成的追更都不受影响。
              {kept > 0 && `有一步没成的 ${kept} 条留着，在「等你处理」里看过再清。`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction onClick={() => void clear(clearable)}>清掉</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

function SearchBox({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <>
      <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
      <Input value={value} onChange={(e) => onChange(e.target.value)} placeholder="按片名找" aria-label="按片名找订阅" className="h-8 pl-8 sm:w-44" />
    </>
  );
}

/* ------------------------------- 收着的：横着一排 ------------------------------- */

/** 横着滚的那一排：两头还有没有、往哪边翻 */
function useTrack() {
  const el = useRef<HTMLDivElement | null>(null);
  const observer = useRef<ResizeObserver | null>(null);
  const [edge, setEdge] = useState({ left: false, right: false });
  const measure = useCallback(() => {
    const t = el.current;
    // 差一两像素的不算还有：缩放过的页面上宽度带小数
    const left = t !== null && t.scrollLeft > 2;
    const right = t !== null && t.scrollLeft + t.clientWidth < t.scrollWidth - 2;
    setEdge((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);
  const ref = useCallback(
    (node: HTMLDivElement | null) => {
      observer.current?.disconnect();
      observer.current = null;
      el.current = node;
      if (node && typeof ResizeObserver !== "undefined") {
        // 窗口、侧栏变宽窄看外框；订阅多了少了看里面那一条
        observer.current = new ResizeObserver(measure);
        observer.current.observe(node);
        if (node.firstElementChild) observer.current.observe(node.firstElementChild);
      }
      measure();
    },
    [measure],
  );
  useEffect(() => () => observer.current?.disconnect(), []);
  const move = (direction: 1 | -1) => {
    const t = el.current;
    if (!t) return;
    const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    // 留一格的重叠，看得出是从哪接过来的
    t.scrollBy({ left: direction * Math.max(t.clientWidth - 160, 160), behavior: still ? "instant" : "smooth" });
  };
  return { ref, measure, move, ...edge };
}

const DOT = "before:absolute before:-top-[3px] before:left-0 before:size-[7px] before:rounded-full before:content-['']";
const railClass = (active: boolean, first: boolean) =>
  cn(
    "relative mt-1.5 mb-3 h-px",
    active ? "bg-brand/50" : "bg-border",
    first && DOT,
    first && (active ? "before:bg-brand" : "before:border-[1.5px] before:border-muted-foreground/60 before:bg-background"),
  );

function Label({ group, className }: { group: ShelfGroup; className?: string }) {
  return (
    <div className={cn("text-xs font-medium whitespace-nowrap", group.active && "text-brand", className)}>
      {group.label}
      <span className="ml-1.5 font-normal text-muted-foreground tabular-nums">{group.tiles.length}</span>
    </div>
  );
}

function Track({ track, groups, onOpen }: { track: ReturnType<typeof useTrack>; groups: ShelfGroup[]; onOpen: (s: SubscriptionSummary) => void }) {
  return (
    <div
      ref={track.ref}
      onScroll={track.measure}
      onFocus={(e) => {
        // 键盘走到的那张只露着一条边时，浏览器当它看得见、不会自己滚过去。
        // 只管键盘：鼠标按下去也会给焦点，那一下把海报滚走了就点不中了
        if (e.target.matches(":focus-visible")) e.target.scrollIntoView({ block: "nearest", inline: "nearest" });
      }}
      className={cn(
        // 留一圈边给海报的描边和焦点环，不然被滚动容器裁掉
        "-m-1 overflow-x-auto p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
        // 右边渐隐：后面还有
        track.right && "[mask-image:linear-gradient(to_right,#000_calc(100%_-_3.5rem),transparent)]",
      )}
    >
      <div className="flex w-max min-w-full">
        {groups.map((g) => (
          <div key={g.key} className="shrink-0 pr-5 last:flex-1 last:pr-0 sm:pr-6">
            {/* 滚过去以后这一段的名字还贴在左边 */}
            <Label group={g} className="sticky left-0 w-max" />
            <div aria-hidden className={cn(railClass(g.active, true), "-mr-5 sm:-mr-6", g === groups[groups.length - 1] && "mr-0 sm:mr-0")} />
            <div className="flex gap-2.5 sm:gap-3">
              {g.tiles.map((t) => (
                <Tile key={t.sub.id} tile={t} onOpen={onOpen} className="w-24 shrink-0 scroll-mx-14 sm:w-28" />
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/* ------------------------------- 展开的：同一条轴折行 ------------------------------- */

function Wall({ groups, onOpen }: { groups: ShelfGroup[]; onOpen: (s: SubscriptionSummary) => void }) {
  return (
    <div className="-mx-1 grid grid-cols-3 gap-x-3 gap-y-5 overflow-x-clip px-1 sm:grid-cols-[repeat(auto-fill,minmax(7rem,1fr))]">
      {groups.flatMap((g) =>
        g.tiles.map((t, i) => (
          <div key={t.sub.id} className="min-w-0">
            {/* 每一格上面都有一截轴，接起来是一条；段名只写在这一段的第一格上 */}
            {i === 0 ? <Label group={g} /> : <div className="h-4" />}
            <div aria-hidden className={cn(railClass(g.active, i === 0), "-mr-3")} />
            <Tile tile={t} onOpen={onOpen} className="w-full" />
          </div>
        )),
      )}
    </div>
  );
}

/* ------------------------------- 一张海报 ------------------------------- */

function Tile({ tile: { sub: s, line, warn }, onOpen, className }: { tile: ShelfTile; onOpen: (s: SubscriptionSummary) => void; className?: string }) {
  const name = subscriptionName(s);
  return (
    <button
      type="button"
      onClick={() => onOpen(s)}
      title={name}
      aria-label={`${name}，${line}`}
      className={cn("group rounded-md text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50", className)}
    >
      <div className="relative">
        <WorkPoster url={s.posterUrl} mediaType={s.mediaType} className="ring-1 ring-border transition group-hover:ring-2 group-hover:ring-brand motion-reduce:transition-none" sizes="112px" />
        {s.mediaType === "tv" && (
          <span className="absolute top-1.5 left-1.5 rounded bg-background/85 px-1.5 font-mono text-[11px] leading-5 font-medium">S{String(s.season).padStart(2, "0")}</span>
        )}
        {s.status === "checking" && (
          <span className="absolute inset-0 flex items-center justify-center rounded-md bg-background/60">
            <Loader2 className="size-5 animate-spin text-brand" />
          </span>
        )}
      </div>
      <p className="mt-1.5 truncate text-sm font-medium">{s.title}</p>
      <p className={cn("truncate text-xs tabular-nums", warn ? "text-warning" : "text-muted-foreground")}>{line}</p>
    </button>
  );
}
