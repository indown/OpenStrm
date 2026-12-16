"use client";

import { useEffect, useRef, useState } from "react";
import type { SubscribeSettings } from "@openstrm/shared";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { TagInput } from "@/components/ui/tag-input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { gbLimit, gbLimitOk } from "@/lib/subscribe";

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
    </div>
  );
}
