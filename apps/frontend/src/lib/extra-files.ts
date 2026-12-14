/**
 * 任务的「本地多余文件」三档（双向同步 / 删除 / 忽略），.claude/plans/meta-sync.md。
 * 档位换算和后端 lib/extra-files-mode.ts 是同一套规则：老任务只有 removeExtraFiles，真算「删除」，否则算「忽略」。
 */
import type { ExtraFilesMode, TaskDefinition } from "@openstrm/shared";

export const EXTRA_FILES_MODES: readonly ExtraFilesMode[] = ["sync", "delete", "ignore"];

export const EXTRA_FILES_MODE_LABEL: Record<ExtraFilesMode, string> = { sync: "双向同步", delete: "删除", ignore: "忽略" };

/** 每一档一句话说明（任务弹框的下拉里） */
export const EXTRA_FILES_MODE_HINT: Record<ExtraFilesMode, string> = {
  sync: "字幕、nfo、海报这类元数据两边对齐：本地有、网盘没有的传上网盘，网盘有的下到本地；别的文件同「删除」。",
  delete: "同步时删掉本地有、网盘已经没有的文件，保持两边一致。网盘目录读出来是空的时候会跳过，防止误删。",
  ignore: "本地多出来的文件不管。Emby 写在本地的 nfo、海报不会被删，但网盘上删掉的片子本地也一直留着。",
};

export function extraFilesModeOf(task?: Pick<TaskDefinition, "extraFilesMode" | "removeExtraFiles"> | null): ExtraFilesMode {
  const v = task?.extraFilesMode;
  if (v && (EXTRA_FILES_MODES as readonly string[]).includes(v)) return v;
  return task?.removeExtraFiles === true ? "delete" : "ignore";
}

/** 元数据常见的扩展名（issue #13 列的那 10 种）：双向同步只认设置里的下载扩展名，缺了的不会同步 */
export const META_EXTS: readonly string[] = [".nfo", ".jpg", ".jpeg", ".png", ".webp", ".srt", ".ass", ".ssa", ".sub", ".sup"];

/** 下载扩展名里缺了 META_EXTS 里的哪几种（不分大小写） */
export function missingMetaExts(downloadExtensions: readonly string[] | undefined): string[] {
  const have = new Set((downloadExtensions ?? []).map((e) => e.trim().toLowerCase()));
  return META_EXTS.filter((e) => !have.has(e));
}
