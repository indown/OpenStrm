"use client";

import { useState } from "react";
import { Loader2 } from "lucide-react";
import type { SubscriptionCandidate } from "@openstrm/shared";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { driveName, missingText, sizeLabel } from "@/lib/subscribe";

export interface Candidate {
  /** 帖子标题：第三方写的，只当数据 */
  title: string;
  /** 凭什么拿不准 / 和追更是什么关系 */
  why: string;
  /** 会转存的文件名（视频在前）和总数 */
  files: string[];
  total: number;
  /** 频道 / 插件名 */
  source?: string;
  /** 订阅的候选才有：追更的没记 */
  resolution?: string;
  size?: string;
  /** 在备用网盘上找到的：「备用 · 夸克网盘」，点了「转存」存进备用任务 */
  fallback?: string;
  /** 订阅入库以后留下的候选：这条里还没存过的集，点了只补这几集（空的是说不准哪几集） */
  missing?: string[];
}

export const candidateOf = (c: SubscriptionCandidate): Candidate => ({
  title: c.title || c.shareTitle || c.code,
  why: c.evidence,
  files: c.files,
  total: c.total,
  source: c.source,
  resolution: c.resolution,
  size: sizeLabel(c.bytes),
  ...(c.fallback ? { fallback: `备用 · ${driveName(c.fallback.kind)}` } : {}),
  ...(c.missing ? { missing: c.missing } : {}),
});

/**
 * 一条等人点头的候选。「等你处理」和订阅弹框共用。
 * 看容器多宽，不看屏幕多宽（侧栏展开着、在弹框里都会窄）：宽的分辨率和大小各占一列，几条候选上下对得齐、好比较；
 * 窄一点折到文件名下面；再窄按钮占满一行，手指好点
 */
export function CandidateRow({ candidate: c, disabled, onResolve }: { candidate: Candidate; disabled: boolean; onResolve: (action: "accept" | "reject") => Promise<void> }) {
  const [doing, setDoing] = useState<"accept" | "reject" | null>(null);
  const run = async (action: "accept" | "reject") => {
    setDoing(action);
    try {
      await onResolve(action);
    } finally {
      setDoing(null);
    }
  };
  const button = "h-9 flex-1 @2xl:h-8 @2xl:flex-none";
  return (
    <div className="grid grid-cols-1 gap-x-4 gap-y-2 @2xl:grid-cols-[minmax(0,1fr)_auto] @2xl:items-center @5xl:grid-cols-[minmax(0,1fr)_3.5rem_4.5rem_auto]">
      <div className="min-w-0">
        <div className="flex min-w-0 items-baseline gap-2">
          <span className="line-clamp-2 min-w-0 text-sm [overflow-wrap:anywhere] @5xl:line-clamp-1" title={c.title}>
            {c.title}
          </span>
          {c.source && <span className="hidden shrink-0 text-xs text-muted-foreground @5xl:inline">{c.source}</span>}
        </div>
        <p className="text-xs text-muted-foreground">
          {c.fallback && (
            <StatusBadge tone="info" className="mr-1.5 px-1.5 py-0 align-baseline font-normal">
              {c.fallback}
            </StatusBadge>
          )}
          {c.why}
        </p>
        {c.missing && <p className="text-xs text-brand">{missingText(c.missing)}</p>}
        {c.files.length > 0 && (
          <p className="flex min-w-0 text-xs text-muted-foreground" title={c.files.join("\n")}>
            <span className="truncate">{c.files[0]}</span>
            {c.total > 1 && <span className="shrink-0 whitespace-pre"> 等 {c.total} 个</span>}
          </p>
        )}
        <p className="mt-1 flex flex-wrap gap-x-3 text-xs tabular-nums empty:hidden @5xl:hidden">
          {c.resolution && <span>{c.resolution}</span>}
          {c.size && <span className="text-muted-foreground">{c.size}</span>}
          {c.source && <span className="text-muted-foreground">{c.source}</span>}
        </p>
      </div>
      <span className="hidden text-right text-sm tabular-nums @5xl:block">{c.resolution}</span>
      <span className="hidden text-right text-sm text-muted-foreground tabular-nums @5xl:block">{c.size}</span>
      <div className="flex gap-2 @2xl:gap-1">
        <Button size="sm" variant="ghost" className={`${button} border @2xl:border-transparent`} disabled={disabled} onClick={() => void run("reject")}>
          {doing === "reject" && <Loader2 className="animate-spin" />}
          不是这个
        </Button>
        {/* 个数是一位、两位还是三位都一样宽：不然前面的分辨率和大小跟着错开几个像素，上下对不齐 */}
        <Button size="sm" className={`${button} @2xl:min-w-28`} disabled={disabled} onClick={() => void run("accept")}>
          {doing === "accept" && <Loader2 className="animate-spin" />}
          {!c.missing ? `转存这 ${c.total} 个` : c.missing.length > 0 ? `补这 ${c.missing.length} 集` : "补没存过的"}
        </Button>
      </div>
    </div>
  );
}
