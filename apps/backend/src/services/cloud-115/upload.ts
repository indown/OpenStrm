/**
 * 115 网页端上传：元数据双向同步把本地的 nfo / 图片 / 字幕传上去用（.claude/plans/meta-sync.md）。两步：
 *   1. POST uplb.115.com/3.0/sampleinitupload.php，表单 filename / path（空）/ target=U_1_<目录 cid>，要一份上传凭证：
 *      回 host / object / accessid / policy / signature / callback / expire。
 *   2. 把这几项连文件 multipart POST 到 host（阿里云对象存储），不带 cookie；回的是 115 回调的结果，
 *      data 里有 file_id / file_name / file_size / sha1 / file_ptime。
 * 不能秒传，也不用先算 sha1。2026-12-11 真机（drive-notes「网页端上传、同名文件、递归搜索」）：App 端 cookie 认（支付宝小程序端验过）；
 * 扩展名会被改成小写；同名文件两份并存，所以要替换得调用方先删旧的。
 * 第一步是 115 的接口，走账号的 normal 通道、排在后台优先级；第二步不是接口，走 upload 通道，只限并发、不占接口节奏。
 */
import { openAsBlob } from "node:fs";
import { PRIORITY_BACKGROUND, scheduleForAccount } from "../throttle.js";
import { Cloud115ApiError, defaultUA, request115, type AccountInfo } from "./client.js";

/** 传上去之后网盘上的这一份 */
export interface Uploaded115 {
  fileId: string;
  /** 存下来的名字（扩展名已经是小写） */
  name: string;
  size: number;
  /** 大写十六进制 */
  sha1: string;
  /** 上传时间，unix 秒 */
  ptime: number;
}

/** 传到对象存储那一步失败了（凭证过期、签名不对、网络）：不是 115 接口回的话，不按账号问题算 */
export class Upload115Error extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "Upload115Error";
  }
}

/**
 * 文件已经交给对象存储、结果却没拿到的错误：连接断了、超时、回的认不出（2026-12-14 真机：回的不是 JSON，文件其实进了 115。
 * 阿里云对象存储收下文件、回调 115 没成功时回 HTTP 203 + XML CallbackFailed，115 那边可能照样登记了）。
 * 这时文件可能已经在网盘上：调用方先列目录核对，再决定算不算失败、要不要重传，不然重传会多出一份同名的。
 * 用集合记，不改错误本身的类型：网络错照样按网络错重试
 */
const landedUnknown = new WeakSet<object>();
export function markLandedUnknown<T>(err: T): T {
  if (err && typeof err === "object") landedUnknown.add(err);
  return err;
}
export function isLandedUnknown(err: unknown): boolean {
  return !!err && typeof err === "object" && landedUnknown.has(err);
}

/** 对象存储回的 XML 里只取 Code / Message：别的字段里有凭证的一部分 */
function ossErrorText(text: string): string {
  const code = /<Code>([^<]*)<\/Code>/.exec(text)?.[1];
  const message = /<Message>([^<]*)<\/Message>/.exec(text)?.[1];
  return `${code ? ` ${code}` : ""}${message ? `（${message}）` : ""}`;
}

interface InitResponse {
  host?: string;
  object?: string;
  accessid?: string;
  policy?: string;
  signature?: string;
  callback?: string;
}

interface CallbackResponse {
  state?: boolean | number;
  message?: string;
  code?: number;
  data?: { file_id?: string | number; file_name?: string; file_size?: string | number; sha1?: string; file_ptime?: string | number };
}

const UPLB_DEFAULT = "https://uplb.115.com";
let uplbBase = UPLB_DEFAULT;
/** 测试用：把要凭证的接口指到本地假服务；传 null 恢复 */
export function setUploadApiBase(base: string | null): void {
  uplbBase = base ?? UPLB_DEFAULT;
}

/** 对象存储那一步给多久：元数据大多几 KB，.sup 字幕可能几十 MB */
const OSS_TIMEOUT_MS = 10 * 60_000;

/** 115 的 id 超过 JS 安全整数：解析前把 16 位以上的数字字面量变成字符串 */
function parseLossless<T>(text: string): T {
  return JSON.parse(text.replace(/([:[,]\s*)(-?\d{16,})(?=\s*[,\]}])/g, '$1"$2"')) as T;
}

export async function uploadFile115(
  cid: string,
  name: string,
  source: { path: string; size: number },
  ctx: { accountInfo: AccountInfo; userAgent?: string; signal?: AbortSignal },
): Promise<Uploaded115> {
  const { accountInfo, signal } = ctx;
  const userAgent = ctx.userAgent ?? defaultUA();
  const form = new URLSearchParams({ filename: name, path: "", target: `U_1_${cid}` });
  const init = await request115<InitResponse>(`${uplbBase}/3.0/sampleinitupload.php`, {
    method: "POST",
    data: form,
    userAgent,
    useCommonHeaders: true,
    accountInfo,
    ensureOk: true,
    signal,
    priority: PRIORITY_BACKGROUND,
  });
  const missing = (["host", "object", "accessid", "policy", "callback", "signature"] as const).filter((k) => !init?.[k]);
  if (missing.length > 0) throw new Cloud115ApiError(`115 上传凭证不完整（缺 ${missing.join("、")}）`, undefined);

  const blob = await openAsBlob(source.path);
  const body = new FormData();
  body.append("name", name);
  body.append("key", init.object!);
  body.append("policy", init.policy!);
  body.append("OSSAccessKeyId", init.accessid!);
  body.append("success_action_status", "200");
  body.append("callback", init.callback!);
  body.append("signature", init.signature!);
  // 文件那一项必须放最后：对象存储的表单上传只认文件前面的字段
  body.append("file", blob, name);

  const timeout = AbortSignal.timeout(OSS_TIMEOUT_MS);
  // 从这里起文件已经交出去了：拿不到结果（断线、超时、响应读一半）都可能已经传上去，记成「不知道传没传上」。调用方自己停的不算
  const unknownUnlessStopped = (err: unknown): never => {
    throw signal?.aborted ? err : markLandedUnknown(err);
  };
  const res = await scheduleForAccount(
    accountInfo.name,
    "upload",
    // 对象存储那边不带 cookie
    () =>
      fetch(init.host!, { method: "POST", body, headers: { "User-Agent": userAgent }, signal: signal ? AbortSignal.any([signal, timeout]) : timeout }).catch(
        unknownUnlessStopped,
      ),
    signal,
  );
  const text = await res.text().catch(unknownUnlessStopped);
  if (!res.ok) throw new Upload115Error(`上传到 115 的对象存储失败：HTTP ${res.status}${ossErrorText(text)}`, res.status);
  let out: CallbackResponse;
  try {
    out = parseLossless<CallbackResponse>(text);
  } catch {
    // 2xx 却不是 JSON：多半是对象存储收下了文件、回调 115 没成功（203 CallbackFailed），115 可能照样登记了
    throw markLandedUnknown(new Upload115Error(`上传到 115 之后回的不是 JSON：HTTP ${res.status}${ossErrorText(text)}`, res.status));
  }
  if (!out.state) throw new Cloud115ApiError(`115：${out.message?.trim() || "上传没成功"}`, typeof out.code === "number" ? out.code : undefined);
  const d = out.data ?? {};
  if (d.file_id === undefined || d.file_id === null || !d.file_name) throw markLandedUnknown(new Upload115Error("115 说上传成功，但没回文件 id", res.status));
  return {
    fileId: String(d.file_id),
    name: String(d.file_name),
    size: Number(d.file_size ?? source.size),
    sha1: String(d.sha1 ?? "").toUpperCase(),
    ptime: Number(d.file_ptime ?? 0),
  };
}
