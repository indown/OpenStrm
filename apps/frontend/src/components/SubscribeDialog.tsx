"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import * as z from "zod";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import type { SubscribePrepare, SubscriptionSummary } from "@openstrm/shared";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Form, FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { WorkPoster } from "@/components/work-poster";
import { api, type TaskRow } from "@/lib/api";
import { apiErrorMessage } from "@/lib/axios";
import { accountLabel } from "@/lib/drive";
import {
  airInput,
  dateModeOf,
  defaultTaskId,
  driveName,
  fallbackChoice,
  ownedNote,
  phaseView,
  subscriptionName,
  suggestedAir,
  tmdbStatusLabel,
  waitText,
  type DateMode,
} from "@/lib/subscribe";

/** 从哪一部订：资源搜索页的 TMDB 候选 */
export interface SubscribeTarget {
  mediaType: "movie" | "tv";
  tmdbId: number;
  title: string;
  year: string;
  posterUrl?: string;
}

const schema = z
  .object({
    season: z.string(),
    dateMode: z.enum(["exact", "window", "none"]),
    airFrom: z.string(),
    airTo: z.string(),
    taskId: z.string().min(1, "选一个存到哪的任务"),
    subPath: z.string().max(500),
    mode: z.enum(["auto", "ask"]),
    organize: z.enum(["task", "on", "off"]),
    followId: z.string(),
    /** 首选那家找不到时换到设置里配的备用网盘 */
    fallback: z.boolean(),
    keyword: z.string().max(100, "最多 100 个字"),
  })
  .superRefine((v, ctx) => {
    const r = airInput(v.dateMode, v.airFrom, v.airTo);
    if ("error" in r) ctx.addIssue({ code: "custom", message: r.error, path: [/结束/.test(r.error) ? "airTo" : "airFrom"] });
  });

type Values = z.infer<typeof schema>;

const EMPTY: Values = { season: "", dateMode: "none", airFrom: "", airTo: "", taskId: "", subPath: "", mode: "auto", organize: "task", followId: "", fallback: true, keyword: "" };

/** 上次订的时候选的任务（电影、剧集各记一个）：下次默认还是它 */
const lastTaskKey = (mediaType: "movie" | "tv") => `openstrm.subscribe.task.${mediaType}`;

function rememberedTask(mediaType: "movie" | "tv"): string {
  try {
    return localStorage.getItem(lastTaskKey(mediaType)) ?? "";
  } catch {
    return "";
  }
}

const organizeOf = (v: boolean | null): Values["organize"] => (v === null ? "task" : v ? "on" : "off");

/**
 * 订阅弹框：建（从 TMDB 候选来）或改（追更页「等上线」那一组里的一条）。
 * 打开时问一次后端要 TMDB 上的日期、各季、本地已有、同一部已有的追更和订阅；日期按 TMDB 预填，以人填的为准
 */
export function SubscribeDialog({
  target,
  existing,
  onOpenChange,
  onSaved,
}: {
  target: SubscribeTarget | null;
  /** 给了就是改这一条 */
  existing?: SubscriptionSummary | null;
  onOpenChange: (open: boolean) => void;
  onSaved?: (s: SubscriptionSummary) => void;
}) {
  const editing = existing ?? null;
  const work = editing
    ? { mediaType: editing.mediaType, tmdbId: editing.tmdbId, title: editing.title, year: editing.year, posterUrl: editing.posterUrl }
    : target;
  const open = work != null;
  const [prep, setPrep] = useState<SubscribePrepare | null>(null);
  const [prepError, setPrepError] = useState<string | null>(null);
  const [tasks, setTasks] = useState<TaskRow[] | null>(null);
  const form = useForm<Values>({ resolver: zodResolver(schema), defaultValues: EMPTY });
  const saving = form.formState.isSubmitting;
  const workKey = work ? `${work.mediaType}-${work.tmdbId}-${editing?.id ?? ""}` : "";

  // 打开（换了一部）时：拉 TMDB 那份和任务列表，填默认值
  useEffect(() => {
    if (!work) return;
    let cancelled = false;
    setPrep(null);
    setPrepError(null);
    setTasks(null);
    form.reset(EMPTY);
    Promise.all([
      api.subscribe.prepare(work.mediaType, work.tmdbId).catch((err: unknown) => {
        if (!cancelled) setPrepError(apiErrorMessage(err, "读取 TMDB 上的信息失败"));
        return null;
      }),
      api.tasks.list().catch(() => [] as TaskRow[]),
    ]).then(([p, rows]) => {
      if (cancelled) return;
      // 订阅存进去靠分享转存：只要 115 / 夸克账号的任务（老任务没存账号类型的也留着，后端会再校验）
      const usable = rows.filter((t) => !t.accountType || t.accountType === "115" || t.accountType === "quark");
      setPrep(p);
      setTasks(usable);
      if (editing) {
        form.reset({
          season: String(editing.season),
          dateMode: dateModeOf(editing),
          airFrom: editing.airFrom,
          airTo: editing.airTo,
          taskId: editing.taskId,
          subPath: editing.subPath,
          mode: editing.mode,
          organize: organizeOf(editing.organize),
          // 原来要续的那条追更已经被删了（不在 TMDB 那份给的同一部的追更里）：当没选，不然每次保存都带着一个不存在的 id
          followId: !p || p.follows.some((f) => f.id === editing.followId) ? editing.followId : "",
          fallback: editing.fallback,
          keyword: editing.keyword,
        });
        return;
      }
      const season = p?.mediaType === "tv" ? p.defaultSeason : 0;
      const air = p ? suggestedAir(p, season) : { mode: "none" as const, from: "", to: "" };
      const taskId = defaultTaskId(usable, work.mediaType, rememberedTask(work.mediaType));
      const follow = p?.follows.find((f) => f.frozen && f.taskId === taskId);
      form.reset({ ...EMPTY, season: String(season), dateMode: air.mode, airFrom: air.from, airTo: air.to, taskId, followId: follow?.id ?? "" });
    });
    return () => {
      cancelled = true;
    };
    // 只在换了一部 / 换了一条时重来：work、editing 每次渲染都是新对象
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workKey]);

  const [season, dateMode, taskId, followId, mode] = useWatch({ control: form.control, name: ["season", "dateMode", "taskId", "followId", "mode"] });
  const tv = work?.mediaType === "tv";
  const seasonNo = Number(season) || 0;
  const suggestion = useMemo(() => (prep ? suggestedAir(prep, seasonNo) : null), [prep, seasonNo]);
  const taken = !editing && prep ? prep.existing.find((x) => x.season === (tv ? seasonNo : 0)) : undefined;
  const ownedHere = prep ? (tv ? prep.owned.filter((o) => o.seasons.includes(seasonNo)) : prep.owned) : [];
  const followsHere = prep?.follows.filter((f) => f.taskId === taskId) ?? [];
  const frozenFollows = followsHere.filter((f) => f.frozen);
  const otherFollows = followsHere.filter((f) => !f.frozen);
  const task = tasks?.find((t) => t.id === taskId);
  /** 首选那家（选的任务那家）找不到时换不换：设置里这一类配的备用；同一家、续追更的不换 */
  const fallback = fallbackChoice(prep?.fallback, task?.accountType, tv && followId !== "");
  /** 这部剧在备用任务里已有的追更：再从备用存会另建一条 */
  const fallbackFollows = fallback.kind === "on" ? (prep?.follows.filter((f) => f.taskId === fallback.fb.taskId) ?? []) : [];

  /** 换了季：日期换成那一季的（TMDB 有的话） */
  const pickSeason = (v: string) => {
    form.setValue("season", v);
    if (!prep) return;
    const s = suggestedAir(prep, Number(v));
    form.setValue("dateMode", s.mode);
    form.setValue("airFrom", s.from);
    form.setValue("airTo", s.to);
    form.clearErrors(["airFrom", "airTo"]);
  };

  /** 换了任务：要续的追更不在新任务里就不续了；新任务里有 115 的追更就默认续它 */
  const pickTask = (v: string) => {
    form.setValue("taskId", v, { shouldValidate: true });
    const keep = prep?.follows.some((f) => f.id === followId && f.taskId === v && f.frozen);
    if (!keep) form.setValue("followId", prep?.follows.find((f) => f.frozen && f.taskId === v)?.id ?? "");
  };

  const submit = async (v: Values) => {
    if (!work) return;
    const air = airInput(v.dateMode, v.airFrom, v.airTo);
    if ("error" in air) return;
    const common = {
      ...air,
      taskId: v.taskId,
      subPath: v.subPath.trim(),
      mode: v.mode,
      organize: v.organize === "task" ? null : v.organize === "on",
      keyword: v.keyword.trim(),
      fallback: v.fallback,
      ...(tv ? { followId: v.followId } : {}),
    };
    try {
      const saved = editing
        ? await api.subscribe.update(editing.id, common)
        : await api.subscribe.create({ mediaType: work.mediaType, tmdbId: work.tmdbId, ...(tv ? { season: Number(v.season) } : {}), ...common });
      try {
        localStorage.setItem(lastTaskKey(work.mediaType), v.taskId);
      } catch {
        /* 记不住就算了 */
      }
      const view = phaseView(saved);
      toast.success(editing ? "已保存" : `已订阅「${subscriptionName(saved)}」：${view.detail}`);
      onSaved?.(saved);
      onOpenChange(false);
    } catch (err) {
      toast.error(apiErrorMessage(err, editing ? "保存失败" : "订阅失败"));
    }
  };

  const loading = open && tasks === null;

  return (
    <Dialog open={open} onOpenChange={(o) => !saving && onOpenChange(o)}>
      <DialogContent size="md" className="flex max-h-[90vh] flex-col">
        <DialogHeader>
          <DialogTitle>{editing ? "编辑订阅" : "订阅：上线后自动入库"}</DialogTitle>
          <DialogDescription>到了上线时间按片名找资源，挑合格的转存进任务目录；剧集入库后转成追更接着追新集。</DialogDescription>
        </DialogHeader>

        {work && (
          <div className="flex items-start gap-3 rounded-lg border bg-muted/30 p-3">
            <WorkPoster url={prep?.posterUrl || work.posterUrl || ""} mediaType={work.mediaType} className="w-12 shrink-0" sizes="48px" />
            <div className="min-w-0 space-y-0.5">
              <div className="font-medium leading-snug">
                {work.title}
                {work.year && <span className="ml-1.5 text-sm font-normal text-muted-foreground">({work.year})</span>}
              </div>
              <div className="text-xs text-muted-foreground">
                {tv ? "剧集" : "电影"}
                {prep?.status ? ` · TMDB：${tmdbStatusLabel(prep.status)}` : ""}
                {prep?.originalTitle && prep.originalTitle !== work.title ? ` · ${prep.originalTitle}` : ""}
              </div>
            </div>
          </div>
        )}

        {loading ? (
          <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            正在读 TMDB 上的信息…
          </div>
        ) : prepError && !editing ? (
          <p className="py-4 text-sm text-destructive">{prepError}</p>
        ) : (
          <Form {...form}>
            <form onSubmit={form.handleSubmit(submit)} className="flex min-h-0 flex-1 flex-col">
              <div className="min-h-0 flex-1 space-y-4 overflow-y-auto py-2 pr-1">
                {tv &&
                  (editing ? (
                    <p className="text-sm">订的是第 {editing.season} 季</p>
                  ) : (
                    <FormField
                      control={form.control}
                      name="season"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>订哪一季</FormLabel>
                          <Select value={field.value} onValueChange={(v) => v && pickSeason(v)}>
                            <FormControl>
                              <SelectTrigger className="w-full">
                                <SelectValue placeholder="选一季" />
                              </SelectTrigger>
                            </FormControl>
                            <SelectContent>
                              {(prep?.seasons ?? []).map((s) => (
                                <SelectItem key={s.season} value={String(s.season)}>
                                  第 {s.season} 季{s.airDate ? `（${s.airDate} 首播）` : "（还没定日子）"}
                                  {prep?.existing.some((x) => x.season === s.season) ? " · 已订" : ""}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  ))}

                <FormField
                  control={form.control}
                  name="dateMode"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>上线时间</FormLabel>
                      <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-sm">
                        {(
                          [
                            ["exact", "确切日期"],
                            ["window", "一段时间"],
                            ["none", "已经上线 / 不知道"],
                          ] as Array<[DateMode, string]>
                        ).map(([value, label]) => (
                          <label key={value} className="flex cursor-pointer items-center gap-1.5">
                            <input type="radio" name={field.name} value={value} checked={field.value === value} onChange={() => field.onChange(value)} />
                            {label}
                          </label>
                        ))}
                      </div>
                    </FormItem>
                  )}
                />
                {dateMode !== "none" && (
                  <div className="grid grid-cols-2 gap-3">
                    <FormField
                      control={form.control}
                      name="airFrom"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel className="text-xs text-muted-foreground">{dateMode === "window" ? "最早" : "哪天"}</FormLabel>
                          <FormControl>
                            <Input type="date" {...field} />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    {dateMode === "window" && (
                      <FormField
                        control={form.control}
                        name="airTo"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel className="text-xs text-muted-foreground">最晚</FormLabel>
                            <FormControl>
                              <Input type="date" {...field} />
                            </FormControl>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                    )}
                  </div>
                )}
                <p className="text-xs text-muted-foreground">
                  {dateMode === "none"
                    ? "订了就开始找：头两周 6 小时一次，之后每天一次。"
                    : dateMode === "window"
                      ? "到了最早那天开始找，这段时间里 12 小时一次；过了最晚那天还没找到就越找越稀。"
                      : "上线前不找；当天起头三天每小时找一次，之后越找越稀。上线前两天以前发的帖子（多半是枪版、预告）不看。"}
                  {suggestion && <span className="mt-0.5 block">{suggestion.note}</span>}
                </p>

                <FormField
                  control={form.control}
                  name="taskId"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>存到哪</FormLabel>
                      {tasks && tasks.length === 0 ? (
                        <p className="text-sm text-muted-foreground">没有 115 / 夸克账号的任务：先到首页建一个指向保存目录的任务。</p>
                      ) : (
                        <Select value={field.value} onValueChange={(v) => v && pickTask(v)}>
                          <FormControl>
                            <SelectTrigger className="w-full">
                              <SelectValue placeholder="选择任务" />
                            </SelectTrigger>
                          </FormControl>
                          <SelectContent>
                            {(tasks ?? []).map((t) => (
                              <SelectItem key={t.id} value={t.id}>
                                {accountLabel(t.account, t.accountType)} · {t.originPath} → {t.targetPath || "(未配置)"}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="subPath"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel className="text-xs text-muted-foreground">任务目录下的子目录（可不填）</FormLabel>
                      <FormControl>
                        <Input placeholder="例如：2026" {...field} />
                      </FormControl>
                      <FormDescription className="text-xs break-all">
                        存进 {task ? `${task.originPath}/` : ""}
                        {field.value.trim() ? `${field.value.trim().replace(/^\/+|\/+$/g, "")}/` : ""}
                        {work ? `${work.title}${work.year ? ` (${work.year})` : ""}` : ""}
                        {tv ? `/Season ${season || "N"}` : ""}
                      </FormDescription>
                    </FormItem>
                  )}
                />

                {tv && frozenFollows.length > 0 && (
                  <FormField
                    control={form.control}
                    name="followId"
                    render={({ field }) => (
                      <label className="flex cursor-pointer items-start gap-2 rounded-md border p-3">
                        <Checkbox
                          className="mt-0.5"
                          checked={field.value !== ""}
                          onCheckedChange={(c) => field.onChange(c === true ? (frozenFollows[0]?.id ?? "") : "")}
                        />
                        <span className="min-w-0 space-y-0.5">
                          <span className="block text-sm font-medium">上线后续到追更「{frozenFollows.find((f) => f.id === field.value)?.name ?? frozenFollows[0].name}」</span>
                          <span className="block text-xs text-muted-foreground">
                            这部剧已经在追（115）：新的一季续到它上面，只存它没见过的、跟着它的位置走，不另建一条（另建的话两条都会去找，容易存两份）。
                          </span>
                        </span>
                      </label>
                    )}
                  />
                )}
                {tv && otherFollows.length > 0 && (
                  <p className="text-xs text-muted-foreground">
                    已有追更「{otherFollows.map((f) => f.name).join("」「")}」：夸克的分享会自己更新，新的一季放进同一个分享时它自己会存；这里找到别的链接会另建一条追更。
                  </p>
                )}

                {fallback.kind === "on" && (
                  <FormField
                    control={form.control}
                    name="fallback"
                    render={({ field }) => (
                      <label className="flex cursor-pointer items-start gap-2 rounded-md border p-3">
                        <Checkbox className="mt-0.5" checked={field.value} onCheckedChange={(c) => field.onChange(c === true)} />
                        <span className="min-w-0 space-y-0.5">
                          <span className="block text-sm font-medium">
                            {driveName(task?.accountType) ? `${driveName(task?.accountType)}上` : ""}找不到时换{driveName(fallback.fb.kind)}
                          </span>
                          <span className="block text-xs text-muted-foreground [overflow-wrap:anywhere]">
                            {fallback.fb.afterHours > 0 ? `${dateMode === "none" ? "订了" : "上线"} ${waitText(fallback.fb.afterHours)}后还没有能存的，` : ""}
                            也去{driveName(fallback.fb.kind)}找，存进 {[fallback.fb.originPath, fallback.fb.subPath, work ? `${work.title}${work.year ? ` (${work.year})` : ""}` : "", tv ? `Season ${season || "N"}` : ""].filter(Boolean).join("/")}
                            ；{driveName(task?.accountType) || "这一家"}有了仍然先要它。strm 生成在那个任务的本地目录，Emby 要能看到它。
                          </span>
                          {fallbackFollows.length > 0 && (
                            <span className="block text-xs text-warning [overflow-wrap:anywhere]">
                              这部剧在{driveName(fallback.fb.kind)}已经在追（「{fallbackFollows.map((f) => f.name).join("」「")}」）：那边找到的会先问你，再存会另建一条追更，同样的集可能存两份。
                            </span>
                          )}
                        </span>
                      </label>
                    )}
                  />
                )}
                {fallback.kind === "off" && <p className="text-xs text-muted-foreground">{fallback.reason}</p>}

                <FormField
                  control={form.control}
                  name="mode"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>找到以后</FormLabel>
                      <div className="space-y-1.5 text-sm">
                        <label className="flex cursor-pointer items-start gap-2">
                          <input type="radio" className="mt-1" name={field.name} checked={field.value === "auto"} onChange={() => field.onChange("auto")} />
                          <span>
                            自动入库，拿不准的先问我
                            <span className="block text-xs text-muted-foreground">文件名里写着 tmdbid、或片名和年份都对得上的直接存；只有帖子标题对得上、没有年份可对的先发给你看</span>
                          </span>
                        </label>
                        <label className="flex cursor-pointer items-start gap-2">
                          <input type="radio" className="mt-1" name={field.name} checked={field.value === "ask"} onChange={() => field.onChange("ask")} />
                          <span>
                            一律先问我
                            <span className="block text-xs text-muted-foreground">在追更页和 Telegram 里点「转存」才存</span>
                          </span>
                        </label>
                      </div>
                    </FormItem>
                  )}
                />

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <FormField
                    control={form.control}
                    name="organize"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel className="text-xs text-muted-foreground">转存后整理</FormLabel>
                        <Select value={field.value} onValueChange={(v) => v && field.onChange(v)}>
                          <FormControl>
                            <SelectTrigger className="w-full">
                              <SelectValue />
                            </SelectTrigger>
                          </FormControl>
                          <SelectContent>
                            <SelectItem value="task">跟任务的设置</SelectItem>
                            <SelectItem value="on">整理（按 TMDB 命名）</SelectItem>
                            <SelectItem value="off">不整理</SelectItem>
                          </SelectContent>
                        </Select>
                        {tv && <p className="text-xs text-muted-foreground">之后追更来的新集也照这个来</p>}
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={form.control}
                    name="keyword"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel className="text-xs text-muted-foreground">搜索关键词</FormLabel>
                        <FormControl>
                          <Input placeholder={work?.title ?? ""} {...field} />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                </div>

                {ownedHere.length > 0 && (
                  <p className="text-xs text-warning">
                    {tv ? "本地已经有这一季（可能不全）" : "本地已经有了"}：{ownedHere.map((o) => `${o.taskLabel} · ${o.path}`).join("、")}。{ownedNote(tv, mode, tv && followId !== "")}
                  </p>
                )}
                {prepError && editing && <p className="text-xs text-muted-foreground">{prepError}（不影响改这条订阅）</p>}
                {taken && (
                  <p className="text-sm text-warning">
                    {tv ? `第 ${seasonNo} 季` : "这部"}已经订了，到
                    <Link href="/follow" className="mx-1 text-brand hover:underline" onClick={() => onOpenChange(false)}>
                      追更页
                    </Link>
                    看。
                  </p>
                )}
              </div>

              <DialogFooter className="pt-3">
                <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
                  取消
                </Button>
                <Button type="submit" disabled={saving || Boolean(taken) || (tasks?.length ?? 0) === 0}>
                  {saving ? <Loader2 className="size-4 animate-spin" /> : editing ? "保存" : "订阅"}
                </Button>
              </DialogFooter>
            </form>
          </Form>
        )}
      </DialogContent>
    </Dialog>
  );
}
