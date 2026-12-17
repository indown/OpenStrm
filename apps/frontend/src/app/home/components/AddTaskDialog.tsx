"use client";

import * as React from "react";
import Link from "next/link";
import { zodResolver } from "@hookform/resolvers/zod";
import * as z from "zod";
import { useForm, useWatch, type Control, type UseFormSetValue } from "react-hook-form";
import { toast } from "sonner";
import { FolderOpen } from "lucide-react";
import type { Cd2Settings, OpenlistCopySettings, OrganizeIdTagStyle, OrganizeSettings, OrganizeTemplatePreview, TaskDefinition } from "@openstrm/shared";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { api, type DriveKind } from "@/lib/api";
import { DRIVE_FULL_LABEL, effective302, isMountLayerKind, prefixHasAccount, supportsMetaSync, taskAccountType } from "@/lib/drive";
import { EXTRA_FILES_MODE_HINT, extraFilesModeOf, missingMetaExts } from "@/lib/extra-files";
import { TemplateEditor, previewFor } from "@/components/template-editor";
import { DEFAULT_TEMPLATES, serverFromIdTag, type MediaKind } from "@/lib/organize-presets";
import { apiErrorMessage } from "@/lib/axios";
import { fmtWhen } from "@/lib/format";
import { COPY_ENGINE_LABEL, copyGapInDialog, copyLayer, isOpenlistRootInput, normTargetDir, OPENLIST_ROOT_TARGET } from "@/lib/openlist-copy";
import { layerAccountStatus } from "@/lib/mount-layer";
import { TreeSelectDialog } from "@/components/TreeSelectDialog";
import { DirectoryTreeDialog } from "./DirectoryTreeDialog";
import { LocalDirectoryTreeDialog } from "./LocalDirectoryTreeDialog";

/** 5 段（或带秒的 6 段）就放行，字段是否合法由后端的 cron 库校验，失败会以 400 回来 */
const CRON_SHAPE = /^\S+(?:\s+\S+){4,5}$/;

/** 和后端 services/strm/naming.ts 的 normalizeStrmPrefix 同一条规则：去首尾空白和尾斜杠，只剩一个 `/` 的保留 */
const normalizePrefix = (v: string): string => v.trim().replace(/(.)\/+$/, "$1");
const isHttpPrefix = (v: string): boolean => /^https?:\/\//i.test(v.trim());

export const taskFormSchema = z.object({
  account: z.string().min(1, "请选择账户"),
  originPath: z.string().trim().min(1, "远程路径不能为空"),
  targetPath: z.string().trim().min(1, "本地路径不能为空"),
  strmPrefix: z.string().trim().min(1, "Strm 前缀不能为空"),
  strmType: z.string().optional(),
  /** 本地多余文件：双向同步 / 删除 / 忽略（老任务的 removeExtraFiles 由后端对齐） */
  extraFilesMode: z.enum(["sync", "delete", "ignore"]),
  enable302: z.boolean().optional(),
  enablePathEncoding: z.boolean().optional(),
  cronExpression: z
    .string()
    .trim()
    .refine((v) => v === "" || CRON_SHAPE.test(v), "cron 表达式应为 5 段，例如 0 3 * * *"),
  /** 复制到 OpenList：这个任务落下新文件时复制走 */
  copyEnabled: z.boolean().optional(),
  copyDstDir: z.string().optional(),
  /** 复制成功后源文件的去向 */
  copyAfterCopy: z.enum(["keep", "delete", "archive"]).optional(),
  /** 整理：库类型先验；自动整理策略（空串 = 跟随全局设置） */
  libraryType: z.enum(["mixed", "movie", "tv"]).optional(),
  organizeMode: z.enum(["", "off", "review", "auto"]).optional(),
  /** 这个任务自己的命名模板 / id 标签 / 集标题：留空 / 空串 = 沿用全局设置（模板合不合法后端校验，错了会回在表单上） */
  orgMovieTemplate: z.string().optional(),
  orgTvTemplate: z.string().optional(),
  orgIdTag: z.enum(["", "emby", "jellyfin", "plex", "none"]).optional(),
  orgEpisodeTitle: z.enum(["", "on", "off"]).optional(),
})
  // 「复制到哪」不收 OpenList 根（开关关着时这一栏也在、也保存：手动复制 / 一次性勾的复制落在这里）
  .refine((v) => !isOpenlistRootInput(v.copyDstDir), { message: OPENLIST_ROOT_TARGET, path: ["copyDstDir"] });

export type TaskFormValues = z.infer<typeof taskFormSchema>;

/** 编辑时传进来的任务：定义 + 表单存的 strmType */
export type TaskEditable = Partial<Omit<TaskDefinition, "id">> & { id?: string; strmType?: string };

/** Select 的选项值不能是空串，用两个占位值表示"不定时"和"自定义" */
const NONE = "__none__";
const CUSTOM = "__custom__";
const CRON_PRESETS = [
  { value: "0 * * * *", label: "每小时" },
  { value: "0 */6 * * *", label: "每 6 小时" },
  { value: "0 3 * * *", label: "每天 03:00" },
  { value: "0 4 * * 1", label: "每周一 04:00" },
];

interface AddTaskDialogProps {
  task?: TaskEditable;
  trigger?: React.ReactNode;
  onSuccess?: () => void;
  accounts?: Array<{ name: string; accountType: string }>;
  accountsLoading?: boolean;
  /** 受控模式：页面统一管一个编辑弹框时传入 open / onOpenChange；不传则自己管 open（"新建任务"按钮那种用法） */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

/**
 * 编辑时，开着 302、前缀后面拼过账号名的，去掉那一段（保存时会再拼回去）。拼没拼过和 withAccount 开关用同一个判断。
 * http(s) 前缀不拼账号名，也就不能剥：OpenList 存储正好叫账号名时会把最后一段吃掉。
 */
function stripAccountSuffix(task: TaskEditable): string {
  const { account, enable302, strmPrefix: prefix = "" } = task;
  return enable302 && account && !isHttpPrefix(prefix) && prefixHasAccount(task) ? prefix.slice(0, -(account.length + 1)) : prefix;
}

/** 当前应当显示的表单值：编辑时来自 task（去掉 302 拼上的账号后缀），新增时是空表单 */
function defaultsFor(task: TaskEditable | undefined): TaskFormValues {
  return {
    account: task?.account ?? "",
    originPath: task?.originPath ?? "",
    targetPath: task?.targetPath ?? "",
    strmPrefix: task ? stripAccountSuffix(task) : "",
    strmType: task?.strmType ?? "local",
    // 新任务默认「删除」：双向同步会往网盘写东西，要自己选
    extraFilesMode: task ? extraFilesModeOf(task) : "delete",
    // 新任务留空：选了哪种账号才知道默认开不开（effective302）
    enable302: task ? task.enable302 === true : undefined,
    enablePathEncoding: task?.enablePathEncoding ?? false,
    cronExpression: task?.cronExpression ?? "",
    copyEnabled: task?.copyToOpenlist?.enabled ?? false,
    copyDstDir: task?.copyToOpenlist?.dstDir ?? "",
    // 关着时留的旧值不算（保存时关着就整块记成关）
    copyAfterCopy: task?.copyToOpenlist?.enabled ? (task.copyToOpenlist.afterCopy ?? "keep") : "keep",
    libraryType: task?.organize?.libraryType ?? "mixed",
    organizeMode: task?.organize?.mode ?? "",
    orgMovieTemplate: task?.organize?.templates?.movie ?? "",
    orgTvTemplate: task?.organize?.templates?.tv ?? "",
    orgIdTag: task?.organize?.idTag ?? "",
    orgEpisodeTitle: task?.organize?.episodeTitle === undefined ? "" : task.organize.episodeTitle ? "on" : "off",
  };
}

/** 任务上有没有自己的命名设定：有就默认展开那一块 */
const hasOwnNaming = (task: Pick<TaskDefinition, "organize"> | null | undefined): boolean =>
  !!task?.organize?.templates?.movie?.trim() || !!task?.organize?.templates?.tv?.trim() || !!task?.organize?.idTag || task?.organize?.episodeTitle !== undefined;

/**
 * 任务自己的命名设定（可选，折叠着）：按库类型给电影 / 剧集面板（混合库两个 tab），每个面板「跟随全局 / 预设 / 自定义」；
 * id 标签写法两类共用，集标题在剧集面板里；跟随全局的沿用设置页的。和设置页一样实时试算，没填的那格按全局模板算
 */
function TaskNamingFields({ control, setValue, defaultOpen }: { control: Control<TaskFormValues>; setValue: UseFormSetValue<TaskFormValues>; defaultOpen: boolean }) {
  const [open, setOpen] = React.useState(defaultOpen);
  const movie = useWatch({ control, name: "orgMovieTemplate" }) ?? "";
  const tv = useWatch({ control, name: "orgTvTemplate" }) ?? "";
  const idTag = useWatch({ control, name: "orgIdTag" }) ?? "";
  const episodeTitle = useWatch({ control, name: "orgEpisodeTitle" }) ?? "";
  const libraryType = useWatch({ control, name: "libraryType" }) ?? "mixed";
  /** 全局的整理设置：跟随全局时面板灰显它的写法、预设按它的 id 标签生成文件名细节；展开时拉一次 */
  const [globalOrg, setGlobalOrg] = React.useState<OrganizeSettings | null>(null);
  React.useEffect(() => {
    if (!open || globalOrg) return;
    let alive = true;
    api.settings
      .get()
      .then((s) => {
        if (alive) setGlobalOrg(s.organize ?? {});
      })
      .catch(() => {
        if (alive) setGlobalOrg({});
      });
    return () => {
      alive = false;
    };
  }, [open, globalOrg]);
  const [tab, setTab] = React.useState<MediaKind>("movie");
  const [showOther, setShowOther] = React.useState(false);
  const [preview, setPreview] = React.useState<OrganizeTemplatePreview | null>(null);
  const timer = React.useRef<NodeJS.Timeout | null>(null);
  const key = JSON.stringify([open, movie, tv, idTag, episodeTitle]);
  React.useEffect(() => {
    if (!open) return;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      api.organize
        .previewName({
          templates: { movie, tv },
          ...(idTag ? { idTag: idTag as Exclude<typeof idTag, ""> } : {}),
          ...(episodeTitle ? { episodeTitle: episodeTitle === "on" } : {}),
        })
        .then(setPreview)
        .catch(() => setPreview(null));
    }, 400);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const own = !!movie.trim() || !!tv.trim() || !!idTag || !!episodeTitle;
  const server = serverFromIdTag((idTag || globalOrg?.idTag || "emby") as OrganizeIdTagStyle);
  const fallback: Record<MediaKind, string> = {
    movie: globalOrg?.templates?.movie?.trim() || DEFAULT_TEMPLATES.movie,
    tv: globalOrg?.templates?.tv?.trim() || DEFAULT_TEMPLATES.tv,
  };
  const clearAll = () => {
    setValue("orgMovieTemplate", "", { shouldDirty: true });
    setValue("orgTvTemplate", "", { shouldDirty: true });
    setValue("orgIdTag", "", { shouldDirty: true });
    setValue("orgEpisodeTitle", "", { shouldDirty: true });
  };
  const label = (k: MediaKind) => (k === "movie" ? "电影" : "剧集");
  const pane = (type: MediaKind) => (
    <TemplateEditor
      key={type}
      type={type}
      mode="task"
      value={type === "movie" ? movie : tv}
      fallback={fallback[type]}
      server={server}
      preview={previewFor(preview, type)}
      onChange={(v) => setValue(type === "movie" ? "orgMovieTemplate" : "orgTvTemplate", v, { shouldDirty: true })}
    >
      {type === "tv" && (
        <FormField
          control={control}
          name="orgEpisodeTitle"
          render={({ field }) => (
            <FormItem className="sm:w-72">
              <FormLabel>文件名里写集标题</FormLabel>
              <Select onValueChange={(v) => field.onChange(v === "__global__" ? "" : v)} value={field.value || "__global__"}>
                <FormControl>
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                </FormControl>
                <SelectContent className="z-[60]">
                  <SelectItem value="__global__">跟随全局设置</SelectItem>
                  <SelectItem value="on">写</SelectItem>
                  <SelectItem value="off">不写</SelectItem>
                </SelectContent>
              </Select>
            </FormItem>
          )}
        />
      )}
    </TemplateEditor>
  );
  // 库类型是电影 / 剧集：先给对应的面板，另一类收在一行链接后面（先验只管看不出类型的文件，剧集库里认出电影照样用电影模板）；
  // 另一类已经设了值就直接展开。混合库两个 tab
  const other: MediaKind | null = libraryType === "movie" ? "tv" : libraryType === "tv" ? "movie" : null;
  const otherOwn = other === "tv" ? !!tv.trim() : other === "movie" ? !!movie.trim() : false;
  return (
    <div className="space-y-3 rounded-md border p-3">
      <button type="button" className="flex w-full items-center justify-between gap-2 text-left text-sm" onClick={() => setOpen((v) => !v)}>
        <span className="font-medium">
          命名模板 <span className="text-xs font-normal text-muted-foreground">{own ? "这个任务单独设了" : "沿用全局设置"}</span>
        </span>
        <span className="text-xs text-muted-foreground">{open ? "收起" : "展开"}</span>
      </button>
      {open && (
        <div className="space-y-3">
          <p className="text-xs text-muted-foreground">只给这个任务用的写法（比如动画库文件名带绝对集数）；跟随全局的沿用设置页「整理与命名」里的。</p>
          {libraryType === "mixed" ? (
            <>
              <div role="tablist" aria-label="命名模板" className="flex gap-1 border-b">
                {(["movie", "tv"] as MediaKind[]).map((k) => (
                  <button
                    key={k}
                    type="button"
                    role="tab"
                    aria-selected={tab === k}
                    onClick={() => setTab(k)}
                    className={`-mb-px border-b-2 px-3 py-1.5 text-sm ${tab === k ? "border-brand font-medium" : "border-transparent text-muted-foreground hover:text-foreground"}`}
                  >
                    {label(k)}
                    <span className="ml-1 text-xs font-normal text-muted-foreground">· {(k === "movie" ? movie : tv).trim() ? "单独设了" : "跟随全局"}</span>
                  </button>
                ))}
              </div>
              {pane(tab)}
            </>
          ) : (
            <>
              {pane(libraryType)}
              {other &&
                (showOther || otherOwn ? (
                  <div className="space-y-2 border-t pt-3">
                    <p className="text-xs text-muted-foreground">
                      {label(other)}的写法：这个{label(libraryType)}库里认出{label(other)}时用
                    </p>
                    {pane(other)}
                  </div>
                ) : (
                  <button type="button" className="text-xs text-brand hover:underline" onClick={() => setShowOther(true)}>
                    也给{label(other)}设一套（这个库里认出{label(other)}时用）
                  </button>
                ))}
            </>
          )}
          <div className="flex flex-wrap items-end gap-3">
            <FormField
              control={control}
              name="orgIdTag"
              render={({ field }) => (
                <FormItem className="w-full sm:w-72">
                  <FormLabel>id 标签写法</FormLabel>
                  <Select onValueChange={(v) => field.onChange(v === "__global__" ? "" : v)} value={field.value || "__global__"}>
                    <FormControl>
                      <SelectTrigger className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                    </FormControl>
                    <SelectContent className="z-[60]">
                      <SelectItem value="__global__">跟随全局设置</SelectItem>
                      <SelectItem value="emby">Emby：[tmdbid=123]</SelectItem>
                      <SelectItem value="jellyfin">Jellyfin：[tmdbid-123]</SelectItem>
                      <SelectItem value="plex">Plex：{"{tmdb-123}"}</SelectItem>
                      <SelectItem value="none">不写</SelectItem>
                    </SelectContent>
                  </Select>
                </FormItem>
              )}
            />
            <Button type="button" variant="ghost" size="sm" className="h-9 text-xs" onClick={clearAll}>
              清空，沿用全局
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

/** 和全站共用的 <SwitchRow> 同一副长相，只是值从 react-hook-form 来 */
function SwitchRow({
  control,
  name,
  label,
  description,
  disabled = false,
  checked,
}: {
  control: Control<TaskFormValues>;
  name: "enable302" | "enablePathEncoding" | "copyEnabled";
  label: string;
  description: string;
  disabled?: boolean;
  /** 开关实际该显示成什么；不给就看表单里的值（没动过的 302 在表单里是空的） */
  checked?: boolean;
}) {
  return (
    <FormField
      control={control}
      name={name}
      render={({ field }) => (
        <FormItem
          className={`flex items-start justify-between gap-4 rounded-md border p-3 space-y-0 ${disabled ? "opacity-60" : ""}`}
        >
          <div className="min-w-0 space-y-1 leading-snug">
            <FormLabel className={`font-medium ${disabled ? "" : "cursor-pointer"}`}>{label}</FormLabel>
            <FormDescription className="text-xs">{description}</FormDescription>
          </div>
          <FormControl>
            <Switch
              checked={checked ?? field.value === true}
              onCheckedChange={field.onChange}
              disabled={disabled}
              className="mt-0.5"
            />
          </FormControl>
        </FormItem>
      )}
    />
  );
}

/**
 * 边打边试算 cron 接下来几次什么时候跑，节奏和整理页的模板试算一样（防抖 400ms）。
 *
 * 算在后端：调度用的是服务器的解析器和时区，浏览器自己算出来的时间可能根本不是它真会跑的时间。
 * 表达式还没打完时后端回 400，这里当"暂时没有结果"处理，不往上抛。
 */
function useCronPreview(expression: string): { next: string[]; error: string } {
  const [state, setState] = React.useState<{ next: string[]; error: string }>({ next: [], error: "" });
  React.useEffect(() => {
    const expr = expression.trim();
    if (!expr) {
      setState({ next: [], error: "" });
      return;
    }
    let alive = true;
    const timer = setTimeout(() => {
      api.tasks
        .cronPreview(expr)
        .then((res) => {
          // 响应里没有 next 就当没结果：渲染那头直接 .length 会把整个弹框掀掉
          if (alive) setState({ next: Array.isArray(res.next) ? res.next : [], error: "" });
        })
        .catch((err) => {
          if (alive) setState({ next: [], error: apiErrorMessage(err, "算不出下次执行时间") });
        });
    }, 400);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [expression]);
  return state;
}

/** 正在被网盘监控的账号（只拉一次，弹框打开时）。拿不到就当没有，提示不出来也不影响建任务 */
function useMonitoredAccounts(open: boolean): Set<string> {
  const [names, setNames] = React.useState<Set<string>>(() => new Set());
  React.useEffect(() => {
    if (!open) return;
    let alive = true;
    api.life
      .status()
      .then((s) => {
        if (alive) setNames(new Set(s.accounts.filter((a) => a.running).map((a) => a.name)));
      })
      .catch(() => {
        if (alive) setNames(new Set());
      });
    return () => {
      alive = false;
    };
  }, [open]);
  return names;
}

/**
 * 账号开着网盘监控时，定时执行那栏的提示：网盘上的变化监控会自动同步，定时全量同步只是兜底。
 * 定得比 6 小时还密就点明只会多跑几遍全量（夸克要逐个目录列，115 要导出整棵目录树）；next 是试算出来的接下来几次
 */
function monitorCronHint(cron: string, next: string[]): string {
  if (!cron.trim()) return "这个账号开着网盘监控，网盘上的变化会自动同步过来；建议再每天定时跑一次全量当兜底。";
  const gaps = next.slice(1).map((t, i) => Date.parse(t) - Date.parse(next[i]!));
  return gaps.length > 0 && Math.min(...gaps) < 6 * 3600_000
    ? "这个账号开着网盘监控，变化已经会自动同步；定时执行只是兜底，每天一次就够，定得太密只会多跑几遍全量。"
    : "这个账号开着网盘监控，变化会自动同步，定时执行当兜底正合适。";
}

/**
 * 路径编码只对 http(s) 前缀有意义：strm 内容是 URL 时空格、# 之类才是问题（开不开 302 都一样，代理那头会解码）。
 * 前缀是本地挂载路径时 strm 是文件路径，编码了反而对不上文件。
 */
function pathEncodingHint(prefixIsHttp: boolean, is302: boolean): { allowed: boolean; description: string } {
  if (prefixIsHttp) {
    return {
      allowed: true,
      description: "把网盘路径按段做 URL 编码（空格、#、?、中文）。文件名带空格时 ffmpeg 和 Apple 系播放器才打得开，建议开。",
    };
  }
  if (is302) return { allowed: false, description: "302 模式写的是本地挂载路径，不经过 URL，不需要编码。" };
  return { allowed: false, description: "前缀不是 http(s) 地址时 strm 里是本地路径，编码了反而对不上文件。" };
}

/**
 * 前缀那一栏的说明。115 开了 302 的不用 Emby 读得到：播放器从 8091 来，代理按前缀认出是哪个账号，直接给直链。
 * 以前一律写「Emby 要能读到」，没挂载网盘的人以为得先装 rclone / CloudDrive2
 */
function prefixHint({ isCd2, is115, is302, isHttp, withAccount }: { isCd2: boolean; is115: boolean; is302: boolean; isHttp: boolean; withAccount: boolean }): string {
  if (isCd2) return "写进 strm 文件的地址前缀：填 CloudDrive2 挂载到媒体服务器那台机器上的路径，后面接的是 CD2 里的路径，Emby 要能读到。";
  if (is302 && isHttp) return "写进 strm 文件的地址前缀。http(s) 地址后面不拼账号名。";
  if (is302 && !withAccount) return "写进 strm 文件的地址前缀：网盘挂在 Emby 那台机器上的路径，Emby 要能读到。播放照样走 302 直链。";
  if (is302) {
    return "写进 strm 文件的地址前缀，后面会自动拼上 /账号名。Emby 那台机器没挂载网盘的，随便起一个就行，播放走 302 直链；挂载了的，要让示例里的路径在那台机器上真的存在。";
  }
  const mounted = "写进 strm 文件的地址前缀：填 rclone 或 CloudDrive2 把网盘挂在 Emby 那台机器上的路径";
  if (is115) return `${mounted}，Emby 要能读到。没挂载网盘的，打开下面的「Emby 302 直链」也能播。`;
  return `${mounted}，Emby 要能读到。`;
}

/**
 * 302 的两种前缀：本地挂载路径会拼上 /账号名，代理靠它识别挂载点；
 * http(s) 地址（OpenList 的 /d/）不拼账号名，代理按任务反查账号，换不到直链时回给 Emby 按 strm 里的 URL 播。
 */
function redirectHint(prefixIsHttp: boolean): string {
  if (prefixIsHttp) {
    return "播放时代理换到 115 直链就 302，换不到时回给 Emby 按 strm 里的地址播放。http(s) 前缀不拼账号名，OpenList 上挂的要是同一个 115 账号。";
  }
  return "播放器连 OpenStrm 的 8091 端口时，直接 302 到 115 直链，不再中转流量。挂载了网盘、目录里没有 /账号名 这一层的，在前缀那一栏点「不拼账号名」。";
}

export function AddTaskDialog({
  task,
  trigger,
  onSuccess,
  accounts = [],
  accountsLoading = false,
  open: openProp,
  onOpenChange,
}: AddTaskDialogProps) {
  const [openState, setOpenState] = React.useState(false);
  const isControlled = openProp !== undefined;
  const open = isControlled ? openProp : openState;
  const [loading, setLoading] = React.useState(false);
  const [directoryDialogOpen, setDirectoryDialogOpen] = React.useState(false);
  const [localDirectoryDialogOpen, setLocalDirectoryDialogOpen] = React.useState(false);
  /**
   * 设置里的 openlistCopy（设置页「复制」的引擎和默认目标目录，「网盘挂载」里 OpenList 的账号和挂载根）：复制目标从哪个账号里选、缺什么都看它。
   * 开了复制才去读；undefined = 还没读到或读失败，这时不下「没配好」的结论
   */
  const [copySettings, setCopySettings] = React.useState<OpenlistCopySettings | undefined>(undefined);
  /** 设置里的 cd2（「网盘挂载」里 CloudDrive2 选的账号和各网盘的路径）：复制引擎选了 CD2 时，缺什么、从哪个账号里选目录都看它 */
  const [cd2Settings, setCd2Settings] = React.useState<Cd2Settings | undefined>(undefined);
  /** 设置里的下载扩展名：选双向同步时说缺了哪几种元数据扩展名 */
  const [downloadExts, setDownloadExts] = React.useState<string[] | undefined>(undefined);
  const [copyBrowseOpen, setCopyBrowseOpen] = React.useState(false);
  /** 开着 302 时前缀后面拼不拼 /账号名 */
  const [withAccount, setWithAccount] = React.useState(() => prefixHasAccount(task));
  /** 定时下拉选了"自定义"：表达式为空或不等于预设时也保持输入框可编辑 */
  const [customCron, setCustomCron] = React.useState(false);

  const form = useForm<TaskFormValues>({
    resolver: zodResolver(taskFormSchema),
    defaultValues: defaultsFor(task),
  });

  const account = useWatch({ control: form.control, name: "account" }) ?? "";
  const originPath = useWatch({ control: form.control, name: "originPath" }) ?? "";
  const strmPrefix = useWatch({ control: form.control, name: "strmPrefix" }) ?? "";
  const enable302 = useWatch({ control: form.control, name: "enable302" });
  const copyEnabled = useWatch({ control: form.control, name: "copyEnabled" }) ?? false;
  const copyDstDir = useWatch({ control: form.control, name: "copyDstDir" }) ?? "";
  const extraFilesMode = useWatch({ control: form.control, name: "extraFilesMode" }) ?? "delete";

  // 弹框一打开就读复制的设置：「复制到哪」一栏开关关着也显示，占位里的默认目标目录和「从 OpenList / CD2 里选」都靠它
  React.useEffect(() => {
    if (!open) return;
    let cancelled = false;
    api.settings
      .get()
      .then((s) => {
        if (!cancelled) {
          setCopySettings(s.openlistCopy ?? {});
          setCd2Settings(s.cd2 ?? {});
          setDownloadExts(s.downloadExtensions ?? []);
        }
      })
      .catch(() => {
        if (!cancelled) setCopySettings(undefined);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);
  /** 复制用的那一家（和设置页、后端 resolveCopyConfig 一个口径）：OpenList 引擎是 OpenList 账号，CD2 引擎是 CD2 账号 */
  const copyLayerCfg = copyLayer(copySettings, cd2Settings);
  const copyViaCd2 = copyLayerCfg.engine === "cd2";
  const copyLayerAccount = copyLayerCfg.account;
  const copyEngineName = COPY_ENGINE_LABEL[copyLayerCfg.engine];
  /** 「复制到哪」旁边的选目录：选了那一家的账号、而且它还在（账号列表还没读到时先当在） */
  const canBrowseCopy = layerAccountStatus(accounts.length > 0 ? accounts : null, copyLayerCfg.engine, copyLayerAccount).usable;
  // 设置页填成 / 的算没填，占位里就不提它
  const copyDefaultDst = normTargetDir(copySettings?.dstDir);
  const cronExpression = useWatch({ control: form.control, name: "cronExpression" }) ?? "";
  const cronPreview = useCronPreview(cronExpression);
  const monitoredAccounts = useMonitoredAccounts(open);

  const accountType = taskAccountType(accounts, account, task);
  const is115Account = accountType === "115";
  /** 每种账号都能列目录（/api/directory/remote/list 交给各自的 Provider），远程路径旁边给个浏览按钮 */
  const canBrowseRemote = account !== "";
  const isCd2Account = accountType === "cd2";
  const prefixIsHttp = isHttpPrefix(strmPrefix);
  const is302 = effective302(accountType, enable302, !task?.id);
  /** 只有本地挂载路径才拼 /账号名；http(s) 前缀靠任务反查账号 */
  const appendAccount = is302 && !prefixIsHttp && withAccount;
  const encoding = pathEncodingHint(prefixIsHttp, is302);
  /** 挂载层账号（OpenList / CloudDrive2）的任务没有新文件的来路（转存 / 追更 / 云下载 / 监控都只落到网盘账号上），复制开关没意义 */
  const isMountLayerTask = isMountLayerKind(accountType);
  /** 双向同步要能往网盘传：这一版只有 115（后端保存时再拦一道） */
  const canMetaSync = supportsMetaSync(accountType);
  const metaMissing = downloadExts ? missingMetaExts(downloadExts) : [];
  /** 开着复制、却因为设置没配齐（这个账号没填挂载根之类）实际不会复制：当场说出来，不然只会「开着，什么都没发生」 */
  const copyGap =
    copyEnabled && account && !isMountLayerTask && copySettings ? copyGapInDialog(copySettings, account, copyDstDir, accounts, cd2Settings) : null;

  // 编码没意义的场景下把它关掉，别让一个灰掉的勾继续生效
  React.useEffect(() => {
    if (!encoding.allowed && form.getValues("enablePathEncoding")) {
      form.setValue("enablePathEncoding", false);
    }
  }, [encoding.allowed, form]);

  // 复制开关同理：选了挂载层账号就关掉（带着 open：重新打开时表单被重置成任务上存的值，要再看一遍）。
  // 「复制到哪」也清掉：这一栏对挂载层账号的任务不显示，留着个填成 / 的值会让保存卡在一个看不见的校验上
  React.useEffect(() => {
    if (!open || !isMountLayerTask) return;
    if (form.getValues("copyEnabled")) form.setValue("copyEnabled", false);
    if (form.getValues("copyDstDir")) form.setValue("copyDstDir", "");
  }, [open, isMountLayerTask, form]);

  const setOpen = (next: boolean) => {
    if (!isControlled) setOpenState(next);
    onOpenChange?.(next);
  };

  // 每次打开都按当前的 task 重置：useForm 的 defaultValues 只在挂载时取一次，
  // 保存成功后再点"编辑"会显示改之前的值，再存一次就把新值盖回去了
  const handleOpenChange = (next: boolean) => {
    if (next) {
      form.reset(defaultsFor(task));
      setWithAccount(prefixHasAccount(task));
      setCustomCron(false);
    }
    setOpen(next);
  };

  // 受控打开不经过 handleOpenChange（是父组件改的 open），这里补上同样的重置
  React.useEffect(() => {
    if (isControlled && openProp) {
      form.reset(defaultsFor(task));
      setWithAccount(prefixHasAccount(task));
      setCustomCron(false);
    }
  }, [isControlled, openProp, task, form]);

  /** 115 + 302 时前缀后面会拼上 /账号名；示例路径让用户看到最终写进 strm 的样子 */
  const cleanPrefix = normalizePrefix(strmPrefix);
  const effectivePrefix = appendAccount && account ? `${cleanPrefix}/${account}` : cleanPrefix;
  // 远程路径还没填时不留空段，不然示例里会冒出两个斜杠
  const preview = strmPrefix || originPath ? [effectivePrefix, originPath.replace(/^\/+|\/+$/g, ""), "…/abc.mkv"].filter(Boolean).join("/") : "";

  const onSubmit = async (values: TaskFormValues) => {
    setLoading(true);
    try {
      // 前缀先去掉尾斜杠（后端也会归一化，这里先做是为了拼账号名时不出现 //）。
      // 115 + 302 且前缀是本地挂载路径时拼上账户名，代理按这个前缀识别挂载点；http(s) 前缀不拼，代理按任务反查账号
      const prefix = normalizePrefix(values.strmPrefix);
      const use302 = effective302(accountType, values.enable302, !task?.id);
      const appends = use302 && withAccount && !!values.account && !isHttpPrefix(prefix);
      const { libraryType, organizeMode, orgMovieTemplate, orgTvTemplate, orgIdTag, orgEpisodeTitle, copyEnabled, copyDstDir, copyAfterCopy, ...rest } = values;
      const movieTpl = orgMovieTemplate?.trim() ?? "";
      const tvTpl = orgTvTemplate?.trim() ?? "";
      const taskData = {
        ...rest,
        enable302: use302,
        strmPrefix: appends ? `${prefix}/${values.account}` : prefix,
        accountType,
        organize: {
          ...(organizeMode ? { mode: organizeMode } : {}),
          libraryType: libraryType ?? "mixed",
          // 留空的不存：沿用全局设置
          ...(movieTpl || tvTpl ? { templates: { ...(movieTpl ? { movie: movieTpl } : {}), ...(tvTpl ? { tv: tvTpl } : {}) } } : {}),
          ...(orgIdTag ? { idTag: orgIdTag } : {}),
          ...(orgEpisodeTitle ? { episodeTitle: orgEpisodeTitle === "on" } : {}),
        },
        // 「复制到哪」开关关着也保存：手动复制、转存 / 云下载时一次性勾的复制都落在这里（挂载层账号的任务用不着，不存）。
        // 去向只在开着时存：关着还留着「删除 / 归档」的话，以后一次性勾的复制会连带把网盘上的源文件删了或挪走
        copyToOpenlist: {
          enabled: copyEnabled === true,
          ...(copyDstDir?.trim() && !isMountLayerTask ? { dstDir: copyDstDir.trim() } : {}),
          ...(copyEnabled ? { afterCopy: copyAfterCopy ?? "keep" } : {}),
        },
      };

      if (task?.id) {
        await api.tasks.update(task.id, taskData);
      } else {
        await api.tasks.create(taskData);
      }
      toast.success(task?.id ? "任务已保存" : "任务已创建");
      onSuccess?.();
      setOpen(false);
    } catch (err) {
      // handleSubmit 会把这里抛出的错误再抛出去：不接住的话保存失败没有任何提示
      toast.error(apiErrorMessage(err, "保存失败"));
    } finally {
      setLoading(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      {(trigger !== undefined || !isControlled) && (
        <DialogTrigger asChild>{trigger ?? <Button variant="outline">{task ? "编辑" : "新增任务"}</Button>}</DialogTrigger>
      )}

      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{task ? "编辑任务" : "新建任务"}</DialogTitle>
          <DialogDescription>
            把网盘里的一个目录同步成本地的 strm 目录；媒体库扫本地目录即可播放。
          </DialogDescription>
        </DialogHeader>

        <Form {...form}>
          <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
            <FormField
              control={form.control}
              name="account"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>账户</FormLabel>
                  <Select onValueChange={field.onChange} value={field.value}>
                    <FormControl>
                      <SelectTrigger className="w-full">
                        <SelectValue placeholder="选择网盘账户" />
                      </SelectTrigger>
                    </FormControl>
                    <SelectContent className="z-[60]">
                      {accountsLoading ? (
                        <SelectItem value="loading" disabled>
                          加载中...
                        </SelectItem>
                      ) : accounts.length === 0 ? (
                        <SelectItem value="no-accounts" disabled>
                          还没有账号
                        </SelectItem>
                      ) : (
                        accounts.map((acc) => (
                          <SelectItem key={acc.name} value={acc.name}>
                            {acc.name}（{DRIVE_FULL_LABEL[acc.accountType as DriveKind] ?? acc.accountType}）
                          </SelectItem>
                        ))
                      )}
                    </SelectContent>
                  </Select>
                  {!accountsLoading && accounts.length === 0 && (
                    <p className="text-xs text-warning">
                      还没有账号，
                      <Link href="/account?new=1" className="text-brand hover:underline">
                        去添加一个
                      </Link>
                      再来建任务
                    </p>
                  )}
                  <FormMessage />
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="originPath"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>远程路径</FormLabel>
                  <InputGroup>
                    <FormControl>
                      <InputGroupInput {...field} placeholder="例如：tv 或 kuake/tv" />
                    </FormControl>
                    {canBrowseRemote && (
                      <InputGroupButton onClick={() => setDirectoryDialogOpen(true)} title="浏览远程目录">
                        <FolderOpen />
                      </InputGroupButton>
                    )}
                  </InputGroup>
                  <FormDescription className="text-xs">网盘（或 OpenList / CloudDrive2）里要同步的目录，从根目录算起，不用带开头的斜杠。</FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="targetPath"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>本地路径</FormLabel>
                  <InputGroup>
                    <FormControl>
                      <InputGroupInput {...field} placeholder="例如：tv" />
                    </FormControl>
                    <InputGroupButton onClick={() => setLocalDirectoryDialogOpen(true)} title="浏览本地目录">
                      <FolderOpen />
                    </InputGroupButton>
                  </InputGroup>
                  <FormDescription className="text-xs">
                    相对数据目录（DATA_DIR）的路径，strm 会按远程目录的结构生成到这里；媒体库扫这个目录。
                  </FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="strmPrefix"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Strm 前缀</FormLabel>
                  <InputGroup>
                    <FormControl>
                      <InputGroupInput
                        {...field}
                        placeholder={
                          isCd2Account
                            ? "例如：/CloudNAS（CloudDrive2 挂载到媒体服务器上的路径）"
                            : is302
                              ? "例如：/115（没挂载网盘的随便起一个）"
                              : "例如：/mnt/115 或 /CloudNAS/115（rclone、CloudDrive2 的挂载路径）"
                        }
                      />
                    </FormControl>
                    {appendAccount && account && (
                      <InputGroupAddon title="开启 302 后自动拼上账号名">/{account}</InputGroupAddon>
                    )}
                  </InputGroup>
                  <FormDescription className="text-xs">
                    {prefixHint({ isCd2: isCd2Account, is115: is115Account, is302, isHttp: prefixIsHttp, withAccount })}
                    {preview && (
                      <>
                        {" "}
                        示例：<code className="break-all">{preview}</code>
                      </>
                    )}
                    {is302 && !prefixIsHttp && account && (
                      <>
                        {" "}
                        <button type="button" className="cursor-pointer text-brand hover:underline" onClick={() => setWithAccount((v) => !v)}>
                          {withAccount ? "不拼账号名" : `拼上 /${account}`}
                        </button>
                      </>
                    )}
                  </FormDescription>
                  {prefixIsHttp && (
                    <p className="text-xs text-warning">
                      填的是 http(s) 地址：strm 里会写成 OpenList 的 /d/ 链接，对应存储必须关掉签名才能播放，关掉后知道路径的人都能直接下载。OpenList 只要 Emby 能访问到即可，不要暴露在公网。
                    </p>
                  )}
                  <FormMessage />
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="cronExpression"
              render={({ field }) => {
                const value = field.value ?? "";
                const matchesPreset = CRON_PRESETS.some((p) => p.value === value);
                const presetValue = customCron ? CUSTOM : value === "" ? NONE : matchesPreset ? value : CUSTOM;
                return (
                  <FormItem>
                    <FormLabel>定时执行</FormLabel>
                    <div className="flex items-center gap-2">
                      <Select
                        value={presetValue}
                        onValueChange={(v) => {
                          if (v === CUSTOM) {
                            setCustomCron(true);
                            return;
                          }
                          setCustomCron(false);
                          field.onChange(v === NONE ? "" : v);
                        }}
                      >
                        <SelectTrigger className="w-[150px] shrink-0">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent className="z-[60]">
                          <SelectItem value={NONE}>不定时</SelectItem>
                          {CRON_PRESETS.map((p) => (
                            <SelectItem key={p.value} value={p.value}>
                              {p.label}
                            </SelectItem>
                          ))}
                          <SelectItem value={CUSTOM}>自定义</SelectItem>
                        </SelectContent>
                      </Select>
                      <FormControl>
                        <Input
                          value={value}
                          onChange={field.onChange}
                          onBlur={field.onBlur}
                          placeholder="分 时 日 月 周，例如 0 3 * * *"
                          className="flex-1 font-mono"
                          disabled={presetValue === NONE}
                        />
                      </FormControl>
                    </div>
                    <FormDescription className="text-xs">
                      标准 cron 表达式，按服务器时区。不定时的任务只在手动点开始、或从分享转存时触发。
                    </FormDescription>
                    {/* 试算：填完立刻看到它真会在什么时候跑，不用存下来再去任务列表确认 */}
                    {cronPreview.next.length > 0 && (
                      <p className="text-xs text-muted-foreground">
                        接下来：{cronPreview.next.map((iso) => fmtWhen(new Date(iso).getTime())).join("、")}
                      </p>
                    )}
                    {/* 只在"看起来已经打完"时才报错，否则每敲一个字符都红一下 */}
                    {cronPreview.error && CRON_SHAPE.test(value.trim()) && (
                      <p className="text-xs text-destructive">{cronPreview.error}</p>
                    )}
                    {/* 开着网盘监控的账号，定时全量同步只是兜底：告诉用户多密合适 */}
                    {account && monitoredAccounts.has(account) && (
                      <p className="text-xs text-muted-foreground">{monitorCronHint(value, cronPreview.next)}</p>
                    )}
                    <FormMessage />
                  </FormItem>
                );
              }}
            />

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <FormField
                control={form.control}
                name="libraryType"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>库类型</FormLabel>
                    <Select onValueChange={field.onChange} value={field.value ?? "mixed"}>
                      <FormControl>
                        <SelectTrigger className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent className="z-[60]">
                        <SelectItem value="mixed">混合（按识别结果分流）</SelectItem>
                        <SelectItem value="movie">电影</SelectItem>
                        <SelectItem value="tv">剧集</SelectItem>
                      </SelectContent>
                    </Select>
                    <FormDescription className="text-xs">整理时的先验：看不出是电影还是剧的文件按它来。</FormDescription>
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="organizeMode"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>自动整理</FormLabel>
                    <Select onValueChange={(v) => field.onChange(v === "__global__" ? "" : v)} value={field.value || "__global__"}>
                      <FormControl>
                        <SelectTrigger className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent className="z-[60]">
                        <SelectItem value="__global__">跟随全局设置</SelectItem>
                        <SelectItem value="off">关</SelectItem>
                        <SelectItem value="review">生成待确认清单</SelectItem>
                        <SelectItem value="auto">把握大的直接执行</SelectItem>
                      </SelectContent>
                    </Select>
                    <FormDescription className="text-xs">转存 / 追更 / 云下载 / 监控到新文件时要不要自动整理。</FormDescription>
                  </FormItem>
                )}
              />
            </div>

            <TaskNamingFields control={form.control} setValue={form.setValue} defaultOpen={hasOwnNaming(task)} />

            <div className="space-y-2">
              {is115Account && (
                <SwitchRow
                  control={form.control}
                  name="enable302"
                  checked={is302}
                  label="Emby 302 直链"
                  description={redirectHint(prefixIsHttp)}
                />
              )}
              <FormField
                control={form.control}
                name="extraFilesMode"
                render={({ field }) => (
                  <FormItem className="space-y-2 rounded-md border p-3">
                    {/* 窄屏上下拉放到说明下面占满一行：并排的话说明只剩几个字宽 */}
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
                      <div className="min-w-0 space-y-1 leading-snug">
                        <FormLabel className="font-medium">本地多余文件</FormLabel>
                        <FormDescription className="text-xs">{EXTRA_FILES_MODE_HINT[extraFilesMode]}</FormDescription>
                      </div>
                      <Select value={field.value} onValueChange={(v) => v && field.onChange(v)}>
                        <FormControl>
                          <SelectTrigger size="sm" className="w-full sm:w-36 sm:shrink-0">
                            <SelectValue />
                          </SelectTrigger>
                        </FormControl>
                        <SelectContent>
                          <SelectItem value="delete">删除</SelectItem>
                          <SelectItem value="sync" disabled={!canMetaSync && field.value !== "sync"}>
                            {canMetaSync || !account ? "双向同步" : "双向同步（仅 115）"}
                          </SelectItem>
                          <SelectItem value="ignore">忽略</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    {extraFilesMode === "sync" && account && !canMetaSync && (
                      <p className="text-xs text-warning">这种网盘还不支持双向同步（目前只有 115），保存会失败，选「删除」或「忽略」。</p>
                    )}
                    {extraFilesMode === "sync" && canMetaSync && (
                      <ul className="list-disc space-y-1 pl-4 text-xs text-muted-foreground">
                        <li>第一次同步会把本地 Emby 写的元数据全部传上网盘，库大的话要十几个小时（同步结束后在后台慢慢传，不挡下一轮同步）。</li>
                        <li>本地改过的会替换网盘上原来那份，原来的进 115 回收站。</li>
                        <li>只在一边删掉的元数据会被补回来，要删得两边一起删。</li>
                        {metaMissing.length > 0 && (
                          <li className="text-warning">
                            下载扩展名里没有 {metaMissing.join("、")}：{metaMissing.length > 1 ? "这几种" : "这种"}不会同步，要的话去设置页「基础设置」的「下载文件扩展名」里加。
                          </li>
                        )}
                      </ul>
                    )}
                  </FormItem>
                )}
              />
              <SwitchRow
                control={form.control}
                name="enablePathEncoding"
                label="strm 路径 URL 编码"
                description={encoding.description}
                disabled={!encoding.allowed}
              />
              <SwitchRow
                control={form.control}
                name="copyEnabled"
                label="复制到 OpenList / CD2"
                description={
                  isMountLayerTask
                    ? "OpenList / CloudDrive2 账号的任务用不着复制：转存、追更、云下载、监控都不会往这里落新文件。"
                    : `转存 / 追更 / 云下载 / 监控往这个任务目录里落下新文件时，让 ${copyEngineName} 把它复制到另一个存储（比如挂载的本地磁盘）。先在设置页「网盘挂载」里配好${copyViaCd2 ? " CloudDrive2 账号和这个网盘在 CD2 里的路径" : " OpenList 账号和这个网盘的挂载根"}，在「复制」里填好目标目录。`
                }
                disabled={isMountLayerTask}
              />
              {!isMountLayerTask && (
                <div className="space-y-3 rounded-md border p-3">
                  {copyGap && <p className="text-xs text-warning">{copyGap}。</p>}
                  <FormField
                    control={form.control}
                    name="copyDstDir"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>复制到哪（可选）</FormLabel>
                        <InputGroup>
                          <FormControl>
                            <InputGroupInput
                              placeholder={copyDefaultDst ? `不填就用设置页的默认目标目录（${copyDefaultDst}）` : "不填就用设置页的默认目标目录"}
                              {...field}
                            />
                          </FormControl>
                          <InputGroupButton
                            type="button"
                            disabled={!canBrowseCopy}
                            title={canBrowseCopy ? `从 ${copyEngineName} 账号 ${copyLayerAccount} 里选` : `先在设置页「网盘挂载」里给 ${copyEngineName} 选好账号`}
                            onClick={() => setCopyBrowseOpen(true)}
                          >
                            <FolderOpen />
                          </InputGroupButton>
                        </InputGroup>
                        <FormDescription className="text-xs">
                          {copyEnabled
                            ? `${copyEngineName} 里的完整路径；任务目录里的层级会原样带到这个目录下面，还不存在的目录复制时会自动建。`
                            : "开关关着也用得上：手动复制、转存 / 云下载时一次性勾的复制都落在这里（目标目录按类型分了子目录的话，比如 tv 任务填 /hdd/tv）；任务目录里的层级会原样带到这个目录下面。"}
                        </FormDescription>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  {copyEnabled && (
                    <FormField
                      control={form.control}
                      name="copyAfterCopy"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>复制成功后，网盘上的源文件</FormLabel>
                          <Select onValueChange={field.onChange} value={field.value ?? "keep"}>
                            <FormControl>
                              <SelectTrigger className="w-full">
                                <SelectValue />
                              </SelectTrigger>
                            </FormControl>
                            <SelectContent className="z-[60]">
                              <SelectItem value="keep">不动</SelectItem>
                              <SelectItem value="archive">归档：挪进任务目录下的「归档」</SelectItem>
                              <SelectItem value="delete">删除（进回收站，不可逆）</SelectItem>
                            </SelectContent>
                          </Select>
                          <FormDescription className="text-xs">
                            都只在复制成功、目标目录里确认看得见之后才动。归档：原来的层级留着，不进媒体库，想恢复挪回去就行；删除等于搬运，备份类任务别选。
                            不动的话 Emby 里同一集会有云上的 strm 和本地那份两个。
                          </FormDescription>
                        </FormItem>
                      )}
                    />
                  )}
                </div>
              )}
            </div>

            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="outline" disabled={loading}>
                  取消
                </Button>
              </DialogClose>
              <Button type="submit" disabled={loading}>
                {loading ? "保存中..." : "保存"}
              </Button>
            </DialogFooter>
          </form>
        </Form>

        {canBrowseRemote && (
          <DirectoryTreeDialog
            open={directoryDialogOpen}
            onOpenChange={setDirectoryDialogOpen}
            account={account}
            onSelect={(path) => form.setValue("originPath", path, { shouldValidate: true })}
            onSelectWithTargetPath={(nextOrigin, nextTarget) => {
              form.setValue("originPath", nextOrigin, { shouldValidate: true });
              form.setValue("targetPath", nextTarget, { shouldValidate: true });
            }}
          />
        )}

        <LocalDirectoryTreeDialog
          open={localDirectoryDialogOpen}
          onOpenChange={setLocalDirectoryDialogOpen}
          onSelect={(path) => form.setValue("targetPath", path, { shouldValidate: true })}
        />

        {canBrowseCopy && (
          <TreeSelectDialog
            open={copyBrowseOpen}
            onOpenChange={setCopyBrowseOpen}
            title="选择复制目标目录"
            description={
              <>
                从 {copyEngineName} 账号 {copyLayerAccount} 的根目录里选
              </>
            }
            load={(path) => api.directory.remote(copyLayerAccount, path ? `/${path}` : "/")}
            onConfirm={(path) => {
              form.setValue("copyDstDir", `/${path}`, { shouldDirty: true });
              setCopyBrowseOpen(false);
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
