"use client";

import { useEffect, useRef, useState } from "react";
import type { SubscribeFallbackSettings, SubscribeFallbackTarget, SubscribeSettings } from "@openstrm/shared";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { TagInput } from "@/components/ui/tag-input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { api, type TaskRow } from "@/lib/api";
import { accountLabel } from "@/lib/drive";
import { gbLimit, gbLimitOk, waitText } from "@/lib/subscribe";

/** 不要的词落一个标签：去空白，太长的截到 30 个字（后端同样的上限） */
function normalizeWord(raw: string): string | null {
  const v = raw.trim().slice(0, 30);
  return v || null;
}

/** 不分大小写去重（后端也这么存） */
function dedupe(list: string[]): string[] {
  return list.filter((w, i) => list.findIndex((x) => x.toLowerCase() === w.toLowerCase()) === i);
}

/** 大小上限的输入框：打字时原样留着；空着是不限，填得不对的写回 NaN，保存时表单校验会拦住（settings/page.tsx 的 schema） */
function GbInput({ id, value, onChange }: { id: string; value: number | undefined; onChange: (v: number | undefined) => void }) {
  const [text, setText] = useState(value === undefined ? "" : String(value));
  /** 上一次自己写回去的。表单转一圈回来的还是它，就不用它改输入框：打到一半的「5.」「5000」会被改掉，提示也没机会看到 */
  const reported = useRef(value);
  useEffect(() => {
    if (Object.is(value, reported.current)) return;
    reported.current = value;
    setText(value === undefined || Number.isNaN(value) ? "" : String(value));
  }, [value]);
  const bad = !gbLimitOk(gbLimit(text));
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-2">
        <Input
          id={id}
          inputMode="decimal"
          className="w-32"
          placeholder="不限"
          aria-invalid={bad}
          value={text}
          onChange={(e) => {
            const next = gbLimit(e.target.value);
            setText(e.target.value);
            reported.current = next;
            onChange(next);
          }}
        />
        <span className="text-sm text-muted-foreground">GB</span>
      </div>
      {bad && <p className="text-xs text-destructive">填 0～1000 之间的数；空着是不限</p>}
    </div>
  );
}

/**
 * 设置页「订阅」一节：订阅到了上线时间挑资源时先要什么、不要什么，所有订阅共用一份。
 * 分辨率、杜比视界 / HDR 只影响先后（合格的都收，只是排后面）；大小上限和不要的词是硬条件
 */
export function SubscribeSection({ value, onChange }: { value: SubscribeSettings; onChange: (next: SubscribeSettings) => void }) {
  const set = <K extends keyof SubscribeSettings>(key: K, v: SubscribeSettings[K]) => {
    const next = { ...value };
    if (v === undefined) delete next[key];
    else next[key] = v;
    onChange(next);
  };
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <div className="grid content-start gap-2">
          <Label>分辨率先要哪一档</Label>
          <Select value={value.prefer ?? "2160p"} onValueChange={(v) => v && set("prefer", v === "1080p" ? "1080p" : undefined)}>
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="2160p">先要 4K，没有再要 1080p</SelectItem>
              <SelectItem value="1080p">先要 1080p，没有再要 4K</SelectItem>
            </SelectContent>
          </Select>
          <p className="text-xs text-muted-foreground">只排先后：另一档也会存，只是同时有两档时挑偏好的那档</p>
        </div>
        <div className="grid content-start gap-2">
          <Label>杜比视界 / HDR</Label>
          <Select value={value.hdr ?? "any"} onValueChange={(v) => v && set("hdr", v === "prefer" || v === "avoid" ? v : undefined)}>
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="any">不管</SelectItem>
              <SelectItem value="prefer">有的话优先</SelectItem>
              <SelectItem value="avoid">尽量不要（设备放不了的）</SelectItem>
            </SelectContent>
          </Select>
          <p className="text-xs text-muted-foreground">同样只排先后，只有这一种版本时照样会存</p>
        </div>
      </div>
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <div className="grid content-start gap-2">
          <Label htmlFor="subscribe-max-movie">电影单个视频的大小上限</Label>
          <GbInput id="subscribe-max-movie" value={value.maxMovieGb} onChange={(v) => set("maxMovieGb", v)} />
        </div>
        <div className="grid content-start gap-2">
          <Label htmlFor="subscribe-max-episode">剧集一集的大小上限</Label>
          <GbInput id="subscribe-max-episode" value={value.maxEpisodeGb} onChange={(v) => set("maxEpisodeGb", v)} />
        </div>
      </div>
      <div className="grid content-start gap-2">
        <Label>不要的词</Label>
        <TagInput
          value={value.excludeWords ?? []}
          onChange={(next) => set("excludeWords", next.length > 0 ? dedupe(next) : undefined)}
          normalize={normalizeWord}
          placeholder="例如：韩版，回车落一个"
        />
        <p className="text-xs text-muted-foreground">
          帖子标题、分享里的文件名或目录名带这些词（不分大小写）就不要。枪版（CAM / TS / 抢先版）、预告、花絮本来就不要，不用填；资源搜索的屏蔽词也照样生效
        </p>
      </div>
      <FallbackBlock value={value.fallback} onChange={(next) => set("fallback", next)} />
    </div>
  );
}

/** Radix Select 的选项不能是空串：「不换」用它 */
const NONE = "none";
/** 等多久的几档（小时） */
const WAITS = [0, 6, 24, 72];
const DEFAULT_WAIT = 24;

/**
 * 「首选网盘找不到时」：电影、剧集各选一个备用任务（另一家网盘的）和子目录，等多久。
 * 订阅选的任务那家是首选；和它同一家的、续追更的不换，后端按每条订阅自己判断（.claude/plans/subscribe.md 末节）
 */
function FallbackBlock({ value, onChange }: { value: SubscribeFallbackSettings | undefined; onChange: (next: SubscribeFallbackSettings | undefined) => void }) {
  const [tasks, setTasks] = useState<TaskRow[] | null>(null);
  useEffect(() => {
    let cancelled = false;
    api.tasks
      .list()
      // 换过去也是转存分享：只有 115 / 夸克的任务能当备用（老任务没存账号类型的也留着，后端会再看）
      .then((rows) => !cancelled && setTasks(rows.filter((t) => !t.accountType || t.accountType === "115" || t.accountType === "quark")))
      .catch(() => !cancelled && setTasks([]));
    return () => {
      cancelled = true;
    };
  }, []);
  const fb = value ?? {};
  /** 电影、剧集都不换了就整个拿掉：只剩等多久没有意义 */
  const put = (next: SubscribeFallbackSettings) => onChange(next.movie || next.tv ? next : undefined);
  const setTarget = (kind: "movie" | "tv", target: SubscribeFallbackTarget | undefined) => {
    const next = { ...fb };
    if (target) next[kind] = target;
    else delete next[kind];
    put(next);
  };
  const configured = Boolean(fb.movie || fb.tv);
  const wait = fb.afterHours ?? DEFAULT_WAIT;
  const waits = WAITS.includes(wait) ? WAITS : [...WAITS, wait].sort((a, b) => a - b);
  return (
    <div className="space-y-4 border-t pt-4">
      <div className="space-y-1">
        <h3 className="text-sm font-medium">首选网盘找不到时</h3>
        <p className="text-xs text-muted-foreground">
          订阅选的任务那家网盘是首选。过了下面等的时间还没找到能存的，再连这里选的任务那家一起找，首选那家有了仍然先要它。分享只能转存进同一家网盘，所以换一家就是换一个任务存：片子存进备用任务的目录，strm 也生成在那个任务的本地目录，Emby 要能看到它。和订阅选的任务在同一家的不换，剧集续到已有追更的不换；每条订阅能在自己的弹框里关掉。
        </p>
      </div>
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {(["movie", "tv"] as const).map((kind) => (
          <FallbackTargetField key={kind} kind={kind} tasks={tasks} value={fb[kind]} onChange={(t) => setTarget(kind, t)} />
        ))}
      </div>
      <div className="grid content-start gap-2 md:w-1/2 md:pr-2">
        <Label>首选单独找多久</Label>
        <Select value={String(wait)} onValueChange={(v) => v && put({ ...fb, afterHours: Number(v) })} disabled={!configured}>
          <SelectTrigger className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {waits.map((h) => (
              <SelectItem key={h} value={String(h)}>
                {h === 0 ? "不等，两家一起找" : `${waitText(h)}${h === DEFAULT_WAIT ? "（默认）" : ""}`}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <p className="text-xs text-muted-foreground">从上线那天算；没填上线日期、订的时候早就上线了的，从订阅那一刻算</p>
      </div>
    </div>
  );
}

function FallbackTargetField({
  kind,
  tasks,
  value,
  onChange,
}: {
  kind: "movie" | "tv";
  tasks: TaskRow[] | null;
  value: SubscribeFallbackTarget | undefined;
  onChange: (next: SubscribeFallbackTarget | undefined) => void;
}) {
  const label = kind === "movie" ? "电影改存到" : "剧集改存到";
  const taskId = value?.taskId ?? "";
  const task = tasks?.find((t) => t.id === taskId);
  // 配着的任务不在列表里（删了、换成了不能转存的账号）：照样显示出来，好看清是哪个、换掉它
  const missing = Boolean(taskId && tasks && !task);
  return (
    <div className="grid content-start gap-2">
      <Label>{label}</Label>
      <Select value={taskId || NONE} onValueChange={(v) => v && onChange(v === NONE ? undefined : { taskId: v, ...(value?.subPath ? { subPath: value.subPath } : {}) })}>
        <SelectTrigger className="w-full">
          <SelectValue placeholder={tasks === null ? "读取任务…" : "不换"} />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={NONE}>不换</SelectItem>
          {(tasks ?? []).map((t) => (
            <SelectItem key={t.id} value={t.id}>
              {accountLabel(t.account, t.accountType)} · {t.originPath}
            </SelectItem>
          ))}
          {missing && <SelectItem value={taskId}>（任务不在了：{taskId}）</SelectItem>}
        </SelectContent>
      </Select>
      {missing && <p className="text-xs text-destructive">这个任务不在了、或者账号不能转存分享：换一个，或者选「不换」</p>}
      {taskId && (
        <Input
          aria-label={`${label}的子目录`}
          placeholder="任务目录下的子目录（可不填）"
          value={value?.subPath ?? ""}
          maxLength={500}
          onChange={(e) => onChange({ taskId, ...(e.target.value ? { subPath: e.target.value } : {}) })}
        />
      )}
      {task && <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">存进 {[task.originPath, (value?.subPath ?? "").trim().replace(/^\/+|\/+$/g, ""), kind === "movie" ? "片名 (年份)" : "片名 (年份)/Season N"].filter(Boolean).join("/")}</p>}
    </div>
  );
}
