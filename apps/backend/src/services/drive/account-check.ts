/**
 * 账户页的「检测」：拿库里存着的凭据真访问一次网盘，结果记进账号状态（account-health.ts）。
 * 保存账号后界面也会自动调一次：贴错了、贴了一份已经过期的 cookie，当场就知道。
 */
import type { AccountCheckResult, AccountInfo } from "@openstrm/shared";
import { messageOf, networkErrorText } from "../../lib/errors.js";
import { accountHealth, noteAccountOk, recordAccountIssue } from "./account-health.js";
import { credentialProblem } from "./credentials.js";
import { accountIssueOf } from "./errors.js";
import { providerFor } from "./registry.js";

/** 一次检测最多等多久：各家接口自己有 30 秒超时，这里再兜一层，免得界面上的按钮一直转 */
const CHECK_TIMEOUT_MS = 45_000;

export async function checkAccount(account: AccountInfo, timeoutMs = CHECK_TIMEOUT_MS): Promise<AccountCheckResult> {
  const name = account.name;
  // 形状就不对的凭据先说：115 网页版 cookie 列得了目录、跑不了同步，下面那一下只会「通过」
  const problem = credentialProblem(account.accountType, "cookie" in account ? account.cookie : undefined);
  if (problem) {
    recordAccountIssue(name, "auth", "check", { message: problem.message });
    return { ok: false, issue: "auth", message: problem.message, health: accountHealth(name) };
  }
  const provider = providerFor(account);
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    // 没实现 probe 的列一下根目录（不带 fresh：OpenList 的 refresh 要写权限，只读账号会被当成登录失效）
    await (provider.probe ? provider.probe(signal) : provider.listDir(provider.rootId, signal));
  } catch (err) {
    if (signal.aborted) {
      return { ok: false, issue: null, message: `网盘 ${Math.round(timeoutMs / 1000)} 秒没有回应，稍后再试`, health: accountHealth(name) };
    }
    const issue = accountIssueOf(provider, err);
    const message = networkErrorText(err) ?? messageOf(err);
    if (issue === "auth" || issue === "blocked") {
      recordAccountIssue(name, issue, "check", { message });
      return { ok: false, issue, message, health: accountHealth(name) };
    }
    // 连不上、超时这类不是账号的问题：不记，原话给界面
    return { ok: false, issue: null, message, health: accountHealth(name) };
  }
  noteAccountOk(name, "check");
  return { ok: true, health: accountHealth(name) };
}
