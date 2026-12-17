/**
 * 网盘类型的文案，和「这条记录是哪个账号哪个网盘的」这种一句话标签。
 * 同一个人可以在 115 和夸克上各建一个叫 tv 的任务，光看目录名分不出是哪个。
 */
import type { DriveKind, TaskRow } from "@/lib/api";

export const DRIVE_LABEL: Record<DriveKind, string> = { "115": "115", quark: "夸克", openlist: "OpenList", cd2: "CD2" };
export const DRIVE_FULL_LABEL: Record<DriveKind, string> = { "115": "115 网盘", quark: "夸克网盘", openlist: "OpenList", cd2: "CloudDrive2" };

/**
 * 挂载层账号（OpenList / CloudDrive2）：把别的网盘挂在自己下面，不是网盘本身。转存、追更、云下载、监控都不会往它的任务里落新文件，
 * 设置页的挂载映射里也没有它自己的一行。后端 services/drive/types.ts 有一份同样的判断，加类型时两边一起动
 */
export const isMountLayerKind = (kind: string | undefined): boolean => kind === "openlist" || kind === "cd2";

/**
 * 能不能选「双向同步」（.claude/plans/meta-sync.md）：要能往网盘传文件。这一版只有 115 接了上传。
 * 后端按 Provider 有没有 write.upload 判断、保存任务时会再拦一道；接了别家的上传要两边一起动
 */
export const supportsMetaSync = (kind: string | undefined): boolean => kind === "115";

/**
 * 任务弹框里选中的账号是哪种网盘：先看账号列表，列表里没有的按任务自己记着的算，都没有是空串。
 * 账号删了准备重新添加、或者列表没读出来时，编辑一下 115 的任务，302 和前缀里的账号名不能被当成别的网盘存没了
 */
export function taskAccountType(
  accounts: Array<{ name: string; accountType: string }>,
  account: string,
  task: { account?: string; accountType?: string } | undefined,
): string {
  if (!account) return "";
  return accounts.find((a) => a.name === account)?.accountType ?? (task?.account === account ? task.accountType : undefined) ?? "";
}

/**
 * 任务弹框里「Emby 302 直链」实际是开是关。只有 115 给得了直链，别的网盘一律关：先选 115 打开了、又换成夸克的，不能把它带过去。
 * value 是用户在开关上选的，没动过是 undefined：新建的 115 任务默认开（没给 Emby 挂网盘的人照默认值建也能播），
 * 老任务没存过就是关——编辑一下别的栏，不能把它悄悄打开
 */
export function effective302(kind: string | undefined, value: boolean | undefined, isNew: boolean): boolean {
  return kind === "115" && (value ?? isNew);
}

/**
 * 开着 302 时，前缀后面拼不拼 /账号名。新建的默认拼：没挂载网盘的人前缀是随便起的，这样两个账号也撞不到一起。
 * 已经有的按存着的样子来：前缀就是挂载目录、没有账号名这一层的（引导里选「已经挂载」就这么建），改别的栏时不能给它拼上，
 * 拼上以后 strm 里的路径就不存在了。代理按任务认账号，没有这一层照样认得出。
 * 前缀整个就是 /账号名 的，是挂载目录正好叫这个名字：拆掉就什么都不剩了，也当没有这一层
 */
export function prefixHasAccount(task: { account?: string; strmPrefix?: string; enable302?: boolean } | undefined): boolean {
  if (!task?.enable302 || !task.account || !task.strmPrefix) return true;
  return task.strmPrefix !== `/${task.account}` && task.strmPrefix.endsWith(`/${task.account}`);
}

const labelOf = (kind?: string): string => DRIVE_LABEL[(kind ?? "") as DriveKind] ?? "";

/** 账号 + 网盘类型：`kuake（夸克）`；账号名字本身已经说明了是哪家就不重复（`115`） */
export function accountLabel(account: string, accountType?: string): string {
  const kind = labelOf(accountType);
  if (!kind) return account;
  return account.toLowerCase().includes(kind.toLowerCase()) ? account : `${account}（${kind}）`;
}

/** 一个任务在列表里怎么称呼：`kuake（夸克）· tv` */
export function taskLabel(task: Pick<TaskRow, "account" | "accountType" | "originPath">): string {
  return `${accountLabel(task.account, task.accountType)} · ${task.originPath}`;
}
