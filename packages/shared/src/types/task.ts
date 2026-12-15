import type { TaskOrganizeSettings } from "./organize.js";

export interface TaskDefinition {
  id: string;
  account: string;
  accountType?: string;
  originPath: string;
  targetPath: string;
  strmPrefix?: string;
  /** 老字段：只认它的老版本靠它。新代码一律读 extraFilesMode（后端 lib/extra-files-mode.ts 的 extraFilesModeOf） */
  removeExtraFiles?: boolean;
  /** 本地多余文件怎么办：sync 双向同步（白名单内的元数据两边对齐）/ delete 删掉 / ignore 不管。没有就按 removeExtraFiles 算 */
  extraFilesMode?: ExtraFilesMode;
  enablePathEncoding?: boolean;
  enable302?: boolean;
  cronExpression?: string;
  /** 表单里的 strm 类型（local / …），引擎不读它 */
  strmType?: string;
  /** 整理：库类型先验 + 自动整理策略 */
  organize?: TaskOrganizeSettings;
  /** 复制到 OpenList：这个任务落下新文件时要不要复制走 */
  copyToOpenlist?: TaskCopySettings;
}

/**
 * 任务的「本地多余文件」三档（.claude/plans/meta-sync.md）：
 *   sync    双向同步：下载扩展名名单里的元数据（nfo、图片、字幕）两边对齐，本地有网盘没有的传上去；名单外的同「删除」
 *   delete  网盘上没有的本地文件删掉
 *   ignore  本地不删
 */
export type ExtraFilesMode = "sync" | "delete" | "ignore";

/** 双向同步这一轮跳过的原因：都是「下一轮再说」，计数写进执行记录，一直跳过也看得出来 */
export type MetaSkipReason =
  /** 导出里有、115 搜索还没收录 */
  | "not-indexed"
  /** 搜索里有、路径还原不出来或者对不上导出 */
  | "path-mismatch"
  /** 本地刚改过（Emby 可能还在写） */
  | "recent"
  /** 本地是 0 字节 */
  | "empty"
  /** 本地有两个只差大小写的文件，配到网盘上同一个 */
  | "case-conflict"
  /** 本地文件读不了（算 sha1 时出错） */
  | "unreadable"
  /** 一轮要删的本地元数据太多，像是导出不全，这一轮不删 */
  | "mass-delete";

/** 后台上传的进度：在内存里跑，结果写回交来清单的那次同步的执行记录 */
export interface MetaUploadSummary {
  planned: number;
  uploaded: number;
  /** 其中替换掉网盘上旧版本的 */
  replaced: number;
  failed: number;
  /** 重查时发现不用传了（网盘上已经有同内容的、网盘那边变了交给下一轮） */
  skipped: number;
  /**
   * running 还在传 / done 传完 / stopped 停下了（账号问题、任务改了档，原因在 reason）/
   * handed-off 下一轮同步交来了新清单，剩下的归它 /
   * interrupted 没传完、会自己补跑一轮的：进程重启（启动后补跑）、任务上有整理在进行（整理结束后补跑）
   */
  state: "running" | "done" | "stopped" | "handed-off" | "interrupted";
  reason?: string;
}

/** 双向同步这一轮做了什么（执行记录的摘要里） */
export interface MetaSyncSummary {
  /** 网盘较新、下载覆盖了本地的 */
  overwritten: number;
  /** 父目录或者对应的视频在网盘上没了、本地删掉的 */
  deletedLocal: number;
  skipped?: Partial<Record<MetaSkipReason, number>>;
  /** 双向同步这一步没做成：这一轮白名单文件一个都没动（strm 照常） */
  error?: string;
  /** 跳过了一部分动作的提醒（比如一轮要删的太多） */
  warning?: string;
  upload?: MetaUploadSummary;
}

/**
 * 复制成功后网盘上那份怎么办：
 *   keep     不动（Emby 里会同时有云上的 strm 和本地那份）
 *   delete   删掉（115 / 夸克进回收站，过期清空，不可逆）
 *   archive  挪进任务目录下的「归档」目录，原来的层级留着；不进媒体库，本地 strm 跟着删，想恢复挪回去就行
 */
export type CopyAfterCopy = "keep" | "delete" | "archive";

/** 任务级「复制到 OpenList」设置 */
export interface TaskCopySettings {
  /** 开着才复制；默认关 */
  enabled?: boolean;
  /** 复制到哪（OpenList 完整路径）；不填用设置页的默认目标目录 */
  dstDir?: string;
  /** 复制成功后源文件的去向，默认 keep */
  afterCopy?: CopyAfterCopy;
  /** 旧字段，等于 afterCopy: "delete"。读出时归一成 afterCopy，新数据不再写它 */
  deleteSource?: boolean;
}

/** 列表接口给的是这个：不带 logs。每条记录最多几千行日志，列表里没人看，白传几十 MB */
export type TaskExecutionSummary = Omit<TaskExecutionHistory, "logs">;

/**
 * 单个文件失败的类别（后端 services/download/failure.ts 分类）：决定重不重试、整不整轮停、给用户什么建议。
 *   name-too-long / invalid-name / name-conflict  单个文件，重试没用，要改名（「整理」能做）
 *   no-space / permission / read-only             本地写不进去，整轮停
 *   fs-transient / io-error                       本地临时错误
 *   gone                                          网盘上已经没有这个文件，不用管
 *   auth / blocked                                账号问题，整轮停
 *   network                                       网络抖动，已自动重试
 */
export type FileFailureKind =
  | "name-too-long"
  | "invalid-name"
  | "name-conflict"
  | "no-space"
  | "permission"
  | "read-only"
  | "fs-transient"
  | "io-error"
  | "gone"
  | "auth"
  | "blocked"
  | "network"
  | "unknown";

/** 失败项旁边的按钮：去整理这个目录 / 看账号 / 开设置 */
export type FileFailureAction = { type: "organize"; subPath: string } | { type: "account" } | { type: "settings" };

/** 整轮停：磁盘满、没权限、只读、登录失效、风控这类第一次出现就停；remaining 是没轮到的文件数 */
export interface TaskStopInfo {
  reason: FileFailureKind;
  message: string;
  advice: string;
  remaining: number;
}

/** 一个失败的文件：路径（相对任务目录）、人话说明、处理建议 */
export interface FailedFileBrief {
  file: string;
  message: string;
  advice?: string;
}

export interface TaskExecutionHistory {
  id: string;
  taskId: string;
  startTime: number;
  endTime?: number;
  status: "running" | "completed" | "failed" | "cancelled";
  logs: string[];
  summary: {
    totalFiles: number;
    downloadedFiles: number;
    deletedFiles: number;
    /** 单个文件失败的个数；按类别的摘要在 errorMessage 里 */
    failedFiles?: number;
    errorMessage?: string;
    /** 失败按类别计数（新记录才有） */
    failures?: Partial<Record<FileFailureKind, number>>;
    /** 数量最多那一类的处理建议 */
    advice?: string;
    stopped?: TaskStopInfo;
    /** 最后失败的那几个文件（新记录才有）：看详情不用把整份日志翻一遍 */
    recentFailures?: FailedFileBrief[];
    /** 双向同步档才有 */
    meta?: MetaSyncSummary;
  };
  taskInfo: {
    account: string;
    originPath: string;
    targetPath: string;
    removeExtraFiles: boolean;
    /** 新记录才有；老记录按 removeExtraFiles 看 */
    extraFilesMode?: ExtraFilesMode;
  };
}
