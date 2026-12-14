/**
 * 任务的「本地多余文件」三档（双向同步 / 删除 / 忽略）：仓库层（写任务时对齐两个字段）和服务层（同步、监控、智能体）共用。
 * 老数据只有 `removeExtraFiles` 一个布尔：真算「删除」，否则算「忽略」，和以前 runner 的判断（`task.removeExtraFiles &&`）一致。
 * 放在 lib 里是因为仓库层也要用，服务层的模块不该被仓库层反向依赖（同 after-copy.ts）。
 */
import type { ExtraFilesMode, TaskDefinition } from "@openstrm/shared";

export const EXTRA_FILES_MODES = ["sync", "delete", "ignore"] as const satisfies readonly ExtraFilesMode[];

/** 界面和说明里的叫法 */
export const EXTRA_FILES_MODE_LABEL: Record<ExtraFilesMode, string> = { sync: "双向同步", delete: "删除", ignore: "忽略" };

type ModeFields = Pick<TaskDefinition, "extraFilesMode" | "removeExtraFiles">;

const isMode = (v: unknown): v is ExtraFilesMode => typeof v === "string" && (EXTRA_FILES_MODES as readonly string[]).includes(v);

/** 任务现在是哪一档：新字段优先（认不得的值不算，手改过的库里可能有），老数据按 removeExtraFiles 算 */
export function extraFilesModeOf(task: ModeFields | null | undefined): ExtraFilesMode {
  const value = task?.extraFilesMode;
  if (isMode(value)) return value;
  return task?.removeExtraFiles === true ? "delete" : "ignore";
}

/**
 * 写任务时把档位和老字段对齐，返回要合进去的两个字段；两个都没给就回空对象，不硬写。
 *   - 给了档位：老字段跟着写成 `mode !== "ignore"`，退回只认老字段的版本时行为不变。
 *   - 只给了老字段（老页面、手写的请求）：它和现在的档位对得上就不动档位——true 对「删除」「双向同步」都算对得上。
 *     不这样的话，一个只认老字段的旧页面保存一下别的设置，就会把双向同步悄悄改成删除。
 */
export function extraFilesPatch(current: ModeFields | null, patch: ModeFields): ModeFields {
  if (patch.extraFilesMode !== undefined) {
    const mode = extraFilesModeOf({ extraFilesMode: patch.extraFilesMode, removeExtraFiles: current?.removeExtraFiles });
    return { extraFilesMode: mode, removeExtraFiles: mode !== "ignore" };
  }
  if (patch.removeExtraFiles !== undefined) {
    const now = extraFilesModeOf(current);
    const mode: ExtraFilesMode = patch.removeExtraFiles === true ? (now === "ignore" ? "delete" : now) : "ignore";
    return { extraFilesMode: mode, removeExtraFiles: mode !== "ignore" };
  }
  return {};
}
