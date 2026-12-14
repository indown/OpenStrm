import { toast } from "sonner";
import { api, type StartTaskResult } from "@/lib/api";
import { apiErrorBody } from "@/lib/axios";

/** 后端 startTask 的 message 是固定的英文句式，界面上说成人话；个数用结构化的 total */
export function describeStart(res: StartTaskResult): string {
  // 双向同步排了上传的：同步结束后在后台传，说一句，不然「没有需要处理的文件」会让人以为什么都没做
  const uploads = res.metaUploads ? `，${res.metaUploads} 个元数据在后台往网盘传` : "";
  if (typeof res.total === "number") return `开始处理 ${res.total} 个文件${uploads}`;
  if (res.message === "no files to download") return uploads ? `本地已是最新${uploads}` : "本地已是最新，没有需要处理的文件";
  return res.message;
}

/**
 * 启动一个任务，成败都用 toast 说。
 *
 * 返回它是不是真的起来了：任务页据此把那一行乐观标成执行中，命令面板不关心。
 * 超时单独说一句 —— 115 导出大目录要几分钟，这时候任务多半已经在后台跑了，
 * 让人去历史页看，而不是以为失败了再点一次。
 */
export async function startTaskWithToast(id: string): Promise<boolean> {
  try {
    const res = await api.tasks.start(id);
    toast.success(describeStart(res));
    if (res.warning) toast.warning(res.warning);
    return true;
  } catch (error: unknown) {
    if (error && typeof error === "object" && "code" in error && error.code === "ECONNABORTED") {
      toast.error("启动超时：读取网盘目录太久，请稍后到历史页看结果");
    } else if (error && typeof error === "object" && "response" in error) {
      const { message, details } = apiErrorBody(error);
      const text = message || "任务启动失败";
      toast.error(details ? `${text}：${details}` : text);
    } else {
      toast.error("任务启动失败");
    }
    return false;
  }
}
