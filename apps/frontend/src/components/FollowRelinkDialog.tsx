"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { File, Folder, FolderOpen, Loader2 } from "lucide-react";
import { toast } from "sonner";
import type { FollowRelinkPreview, ShareFollowSummary } from "@openstrm/shared";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { StatusBadge } from "@/components/status-badge";
import { api } from "@/lib/api";
import { apiErrorMessage } from "@/lib/axios";
import { groupRelinkItems, RELATION_META, relinkSkippedNotes } from "@/lib/follow";
import { formatSize } from "@/lib/format";

interface FollowRelinkDialogProps {
  /** 要续的订阅；null 时弹框关着 */
  follow: { id: string; name: string } | null;
  onOpenChange: (open: boolean) => void;
  /** 已经知道是哪条链接（从分享弹框点过来）：打开就直接出预览，不用再贴 */
  initialLink?: string;
  /** 从新链接里的哪个目录看起（分享弹框里已经进到某个目录时） */
  dirId?: string;
  /** 这条链接从哪个入口来的，记在订阅的链接历史里 */
  via: "manual" | "share";
  onDone?: (follow: ShareFollowSummary) => void;
}

/**
 * 换链接：给一条新的分享链接，先看它和订阅是什么关系、会转存哪些、存到哪，确认后才转存。
 * 115 的分享建好后不会更新，新集都在新链接里；这里只转存订阅没见过的集，存到订阅原来的位置。
 */
export function FollowRelinkDialog({ follow, onOpenChange, initialLink, dirId, via, onDone }: FollowRelinkDialogProps) {
  const [link, setLink] = useState("");
  const [preview, setPreview] = useState<FollowRelinkPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  // 连着看两条链接时只认后一次：慢的旧预览不能盖掉新的
  const seqRef = useRef(0);
  const followId = follow?.id ?? null;

  const look = useCallback(
    async (url: string) => {
      const trimmed = url.trim();
      if (!followId || !trimmed) return;
      const seq = ++seqRef.current;
      setLoading(true);
      setError(null);
      setPreview(null);
      try {
        const p = await api.follow.previewRelink(followId, trimmed, dirId);
        if (seq === seqRef.current) setPreview(p);
      } catch (err) {
        if (seq === seqRef.current) setError(apiErrorMessage(err, "读取这条链接失败"));
      } finally {
        if (seq === seqRef.current) setLoading(false);
      }
    },
    [followId, dirId],
  );

  // 打开时清干净；带着链接来的直接看
  useEffect(() => {
    seqRef.current++;
    setPreview(null);
    setError(null);
    setLoading(false);
    setApplying(false);
    setLink(initialLink ?? "");
    if (followId && initialLink) void look(initialLink);
  }, [followId, initialLink, look]);

  const apply = async () => {
    if (!follow || !preview) return;
    setApplying(true);
    try {
      const r = await api.follow.applyRelink(follow.id, preview.url, { dirId, via });
      const run = r.preview.run;
      if (run?.error) toast.error(`「${follow.name}」有条目没转存成：${run.error}`);
      else if (run?.added.length) toast.success(`「${follow.name}」续上 ${run.added.length} 个，生成 ${run.generated} 个 strm`);
      else toast.info(`「${follow.name}」这条链接里没有没存过的集`);
      onDone?.(r.follow);
      onOpenChange(false);
    } catch (err) {
      toast.error(apiErrorMessage(err, "转存失败"));
    } finally {
      setApplying(false);
    }
  };

  const meta = preview ? RELATION_META[preview.relation] : null;
  const notes = preview ? relinkSkippedNotes(preview.skipped) : [];
  const groups = preview ? groupRelinkItems(preview.items, preview.base) : [];
  // 清单被截断时每组的个数不全，不写
  const complete = preview != null && preview.items.length === preview.total;
  const canApply = Boolean(preview && meta?.ok && !preview.used && preview.total > 0);

  return (
    <Dialog open={follow != null} onOpenChange={(o) => !applying && onOpenChange(o)}>
      <DialogContent size="md" className="flex max-h-[85vh] flex-col">
        <DialogHeader>
          <DialogTitle className="break-all">换链接：{follow?.name}</DialogTitle>
          <DialogDescription>
            这个网盘的分享建好后不会更新，新集在新的分享链接里。贴一条新链接：只转存这条订阅没存过的集，存到原来的位置。
          </DialogDescription>
        </DialogHeader>

        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void look(link);
          }}
        >
          <Input
            value={link}
            onChange={(e) => setLink(e.target.value)}
            placeholder="新的分享链接（带提取码）"
            // 看的时候只锁住不禁用：禁用会把焦点从输入框赶到弹框上（回车提交后整个弹框套一圈焦点框，想再贴一条还得先点一下）
            readOnly={loading}
            disabled={applying}
            autoFocus={!initialLink}
            aria-label="新的分享链接"
          />
          <Button type="submit" variant="outline" disabled={loading || applying || !link.trim()}>
            {loading ? <Loader2 className="size-4 animate-spin" /> : "看看有什么"}
          </Button>
        </form>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto">
          {loading && <p className="text-sm text-muted-foreground">在看这条链接里有什么…</p>}
          {error && <p className="break-all text-sm text-destructive">{error}</p>}
          {preview && meta && (
            <>
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <StatusBadge tone={meta.tone}>{meta.label}</StatusBadge>
                  {preview.title && <span className="break-all text-sm">{preview.title}</span>}
                </div>
                <p className="text-xs text-muted-foreground">{preview.evidence}</p>
                {preview.relation === "other-source" && (
                  <p className="text-xs text-warning">不是上一条链接的分享者发的，编号和版本可能不一样：看看下面的文件是不是你要的再转存。</p>
                )}
                {preview.used && <p className="text-xs text-warning">这条链接已经续过这条订阅了。</p>}
              </div>

              {preview.total > 0 ? (
                <div className="space-y-1">
                  <div className="text-sm font-medium">
                    会转存 {preview.total} 个{preview.items.length < preview.total ? `（只列了前 ${preview.items.length} 个）` : ""}
                  </div>
                  {/* 按落点目录分组：目录一行（存到哪），下面只写文件名。整条路径挤在一行里窄弹框会从词中间折行 */}
                  <div className="max-h-56 space-y-2 overflow-y-auto rounded-md border p-2 text-xs">
                    {groups.map((group) => (
                      <div key={group.dir} className="space-y-0.5">
                        <div className="flex items-start gap-1.5 text-muted-foreground">
                          <FolderOpen className="mt-0.5 size-3 shrink-0" />
                          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">存到 {group.target}</span>
                          {complete && <span className="shrink-0 tabular-nums">{group.items.length} 个</span>}
                        </div>
                        <ul className="space-y-0.5 pl-[1.125rem]">
                          {group.items.map(({ item, name }) => (
                            <li key={item.path} className="flex items-start gap-1.5">
                              {item.isDir ? <Folder className="mt-0.5 size-3 shrink-0 text-muted-foreground" /> : <File className="mt-0.5 size-3 shrink-0 text-muted-foreground" />}
                              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{name}</span>
                              {item.episode && <span className="shrink-0 tabular-nums text-muted-foreground">{item.episode}</span>}
                              {item.size != null && item.size > 0 && <span className="shrink-0 tabular-nums text-muted-foreground">{formatSize(item.size)}</span>}
                            </li>
                          ))}
                        </ul>
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                meta.ok && !preview.used && <p className="text-sm text-muted-foreground">这条链接里没有这条订阅没存过的集。</p>
              )}

              {notes.length > 0 && (
                <ul className="space-y-0.5 text-xs text-muted-foreground">
                  {notes.map((n) => (
                    <li key={n} className="break-all">
                      {n}
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={applying}>
            取消
          </Button>
          <Button onClick={() => void apply()} disabled={!canApply || applying}>
            {applying ? <Loader2 className="size-4 animate-spin" /> : preview && preview.total > 0 ? `转存这 ${preview.total} 个` : "转存"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
