import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AccountHealthItem, AccountInfo, AccountListItem } from "@openstrm/shared";
import {
  deleteAccount,
  getAccount,
  insertAccount,
  listAccounts,
  updateAccount,
} from "../../db/repositories/accounts.js";
import { HttpError } from "../../lib/http-error.js";
import { parse } from "../../lib/validate.js";
import { accountInputSchema, accountPatchSchema } from "../../schemas/entities.js";
import { isMasked, maskAccount, unmaskAccountPatch } from "../../lib/secrets.js";
import { credentialProblem, credentialsChanged, missingCredentials, staleSessionPatch } from "../../services/drive/credentials.js";
import { accountHealth, accountsWithIssues, clearAccountHealth } from "../../services/drive/account-health.js";
import { checkAccount } from "../../services/drive/account-check.js";
import { events } from "../../services/events.js";

const nameQuerySchema = z.object({ name: z.string().min(1, "Missing name") });
const nameBodySchema = z.object({ name: z.string().min(1, "Missing name") });

/**
 * 存进去会跑不了的凭据保存时就拦下（比如 115 的网页版 cookie），别等用户跑任务才看到「请重新登录」。
 * 只看这次新给的：掩码沿用的是库里那份，以前存进去的不在这里追究。规则按网盘分在 services/drive/credentials.ts
 */
function rejectBadCredentials(accountType: unknown, incoming: unknown): void {
  if (typeof incoming !== "string" || isMasked(incoming)) return;
  const problem = credentialProblem(accountType, incoming);
  if (problem) throw new HttpError(400, problem.message, { code: problem.code });
}

export default async function (fastify: FastifyInstance) {
  // cookie / 密码 / 令牌只给末 4 位；编辑表单原样提交掩码值等于不改（见 lib/secrets.ts）。health 是各功能撞上的登录失效 / 风控
  fastify.get("/api/account", { preHandler: [fastify.authenticate] }, async (): Promise<AccountListItem[]> =>
    listAccounts().map((a) => ({ ...maskAccount(a), health: accountHealth(a.name) })),
  );

  // 只回有问题的账号、不带凭据：全站每分钟轮询一次（侧栏角标、任务页的账号徽标）
  fastify.get("/api/account/health", { preHandler: [fastify.authenticate] }, async (): Promise<{ accounts: AccountHealthItem[] }> => {
    const names = new Set(accountsWithIssues());
    return {
      accounts: listAccounts()
        .filter((a) => names.has(a.name))
        .map((a) => ({ name: a.name, accountType: a.accountType, health: accountHealth(a.name) })),
    };
  });

  // 「检测」：拿存着的凭据真访问一次网盘。账号不行也是正常结果（ok: false），检测本身做不成才是错误
  fastify.post("/api/account/check", { preHandler: [fastify.authenticate] }, async (request) => {
    const { name } = parse(nameBodySchema, request.body);
    const account = getAccount(name);
    if (!account) throw new HttpError(404, "Account not found");
    return checkAccount(account);
  });

  fastify.post("/api/account", { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const body = parse(accountInputSchema, request.body) as AccountInfo;
    if (getAccount(body.name)) throw new HttpError(409, "Account name already exists");
    // 新建没有原值可回填：掩码值会变成缺失，被下面的必填校验拒绝
    const account = unmaskAccountPatch(body, null);
    const missing = missingCredentials(account);
    if (missing) throw new HttpError(400, missing);
    rejectBadCredentials(account.accountType, "cookie" in body ? body.cookie : undefined);
    insertAccount(account);
    // 同名的旧账号删掉之后又撞上过（删之前已经在跑的那一轮）：新账号别背着它的记录
    clearAccountHealth(account.name);
    return reply.code(201).send(maskAccount(account));
  });

  fastify.put("/api/account", { preHandler: [fastify.authenticate] }, async (request) => {
    const parsed = parse(accountPatchSchema, request.body);
    const current = getAccount(parsed.name);
    const body = unmaskAccountPatch(parsed, current);
    const missing = missingCredentials(body);
    if (missing) throw new HttpError(400, missing);
    // 没带 accountType 的按库里的类型算：编辑表单只换 cookie 时就是这样
    rejectBadCredentials(body.accountType ?? current?.accountType, parsed.cookie);
    // 真换了凭据（掩码原样交回的不算）：存在账号里的旧登录令牌一起作废，不然检测拿它照样「通过」
    const changed = current !== null && credentialsChanged(current, { ...current, ...body });
    const updated = updateAccount(parsed.name, changed && current ? { ...body, ...(staleSessionPatch(current) ?? {}) } : body);
    if (!updated) throw new HttpError(404, "Account not found");
    // 之前撞上的登录失效不作数了；网盘监控听这个事件，把当初没起来的账号再起一次
    if (changed) {
      clearAccountHealth(updated.name);
      events.emit("account.credentials", { name: updated.name });
    }
    return maskAccount(updated);
  });

  fastify.delete("/api/account", { preHandler: [fastify.authenticate] }, async (request) => {
    const { name } = parse(nameQuerySchema, request.query, "query");
    if (!deleteAccount(name)) throw new HttpError(404, "Account not found");
    clearAccountHealth(name);
    return { message: "Account deleted" };
  });
}
