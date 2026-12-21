import type { FastifyInstance, FastifyRequest } from "fastify";
import type { FollowLinkRelation, ShareFollowSummary } from "@openstrm/shared";
import { getShareFollow } from "../../db/repositories/share-follows.js";
import { HttpError } from "../../lib/http-error.js";
import { applyRelink, checkFollow, createFollow, deleteFollow, listFollows, previewRelink, resolvePending, updateFollow } from "../../services/follow/service.js";
import { requireAgentScope } from "../../services/agent/access.js";
import { shareLinkWithoutPassword } from "../../services/agent/format.js";
import { parse } from "../../lib/validate.js";
import { idParamsSchema, shareFollowCreateSchema, shareFollowPatchSchema, shareFollowPendingSchema, shareFollowRelinkSchema } from "../../schemas/entities.js";

/**
 * 分享追更订阅。转存接口（/api/115/share、/api/library/:id/save-to-task）带 follow 参数时会顺手建订阅，
 * 这里是之后的管理：列表、改、删、立即检查。
 *
 * 对智能体令牌开放的档位和追更工具一致：看是 read、改（名字 / 开关 / 间隔 / 新集整理 / 不再沿用整理结果 / 找新链接）和立即检查是 write（检查会把新增转存进网盘）、删是 danger。
 * 令牌不能建订阅、不能改订阅转存到哪（任务 / 子目录）和提取码：那等于一个新的转存入口，只有转存那一组（share_save）能做；
 * 列表里给令牌的不带提取码。
 * 换链接：预览是 read；执行是 write，而且令牌只许证据够的三种关系（同文件夹 / 同文件 / 同分享者）——
 * 链接多半是第三方给的，「片名对得上」这一条挡不住有人拿一条别的分享冒充，换来源要人在界面上看过预览再确认
 */
const isToken = (request: FastifyRequest) => request.principal?.kind === "token";

/** 给令牌看的订阅：提取码拿掉，分享链接去掉提取码（用过的链接、待确认的候选里的也一样） */
function forToken({ receiveCode: _receiveCode, ...f }: ShareFollowSummary) {
  return {
    ...f,
    shareUrl: shareLinkWithoutPassword(f.shareUrl),
    links: f.links.map(({ password: _p, ...l }) => ({ ...l, url: shareLinkWithoutPassword(l.url) })),
    pending: f.pending.map(({ password: _p, ...c }) => ({ ...c, url: shareLinkWithoutPassword(c.url) })),
  };
}

/** 令牌能改的字段：名字、开关、检查间隔、新集整理、不再沿用整理结果、找新链接和它的关键词 */
const TOKEN_PATCH_FIELDS = new Set(["name", "enabled", "intervalMinutes", "organize", "clearOrganized", "find", "keyword"]);

/** 令牌换链接只许这几种关系 */
const TOKEN_RELATIONS: FollowLinkRelation[] = ["same-folder", "same-files", "same-sharer"];

export default async function (fastify: FastifyInstance) {
  fastify.get("/api/follow", { preHandler: [fastify.authenticate], config: { agentScope: "read", agentToolset: "follow" } }, async (request) => {
    const all = listFollows();
    return isToken(request) ? { ...all, follows: all.follows.map(forToken) } : all;
  });

  fastify.post("/api/follow", { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const body = parse(shareFollowCreateSchema, request.body);
    return reply.code(201).send(await createFollow(body));
  });

  fastify.put("/api/follow/:id", { preHandler: [fastify.authenticate], config: { agentScope: "write", agentToolset: "follow" } }, async (request) => {
    const { id } = parse(idParamsSchema, request.params, "params");
    const patch = parse(shareFollowPatchSchema, request.body);
    if (isToken(request)) {
      const denied = Object.keys(patch).filter((k) => !TOKEN_PATCH_FIELDS.has(k));
      if (denied.length) throw new HttpError(403, `令牌只能改订阅的名字、开关、检查间隔、新集整理、不再沿用整理结果和找新链接，${denied.join("、")} 要在管理界面上改`, { code: "FIELD_NOT_ALLOWED", fields: denied });
    }
    const updated = updateFollow(id, patch);
    return isToken(request) ? forToken(updated) : updated;
  });

  fastify.delete("/api/follow/:id", { preHandler: [fastify.authenticate], config: { agentScope: "danger", agentToolset: "follow" } }, async (request) => {
    const { id } = parse(idParamsSchema, request.params, "params");
    deleteFollow(id);
    return { success: true };
  });

  /**
   * 换链接（分享不再变的网盘）：给一条新链接，只转存订阅没见过的。apply 不给只回预览（会转存哪些、存到哪、跳过了什么），不动网盘
   */
  fastify.post("/api/follow/:id/relink", { preHandler: [fastify.authenticate], config: { agentScope: "read", agentToolset: "follow" } }, async (request) => {
    const { id } = parse(idParamsSchema, request.params, "params");
    const body = parse(shareFollowRelinkSchema, request.body);
    const token = isToken(request);
    const opts = body.dirId ? { dirId: body.dirId } : {};
    if (!body.apply) {
      const preview = await previewRelink(id, body.link, opts);
      return token ? { ...preview, url: shareLinkWithoutPassword(preview.url) } : preview;
    }
    if (token) requireAgentScope(request, "write");
    const r = await applyRelink(id, body.link, { ...opts, via: token ? "agent" : (body.via ?? "manual"), ...(token ? { allow: TOKEN_RELATIONS } : {}) });
    return token ? { ...r, follow: forToken(r.follow), preview: { ...r.preview, url: shareLinkWithoutPassword(r.preview.url) } } : r;
  });

  /**
   * 按片名找到、等人点头的候选（订阅设的是「找到先问」）：accept 照它续上（会往网盘里转存），reject 记下不再提。
   * 令牌接受时同样只许证据够的三种关系
   */
  fastify.post("/api/follow/:id/pending", { preHandler: [fastify.authenticate], config: { agentScope: "write", agentToolset: "follow" } }, async (request) => {
    const { id } = parse(idParamsSchema, request.params, "params");
    const body = parse(shareFollowPendingSchema, request.body);
    const token = isToken(request);
    const r = await resolvePending(id, body.code, body.action, token ? { allow: TOKEN_RELATIONS } : {});
    if (!token) return r;
    return { ...r, follow: forToken(r.follow), ...(r.preview ? { preview: { ...r.preview, url: shareLinkWithoutPassword(r.preview.url) } } : {}) };
  });

  /** 立即检查一次：要递归列分享目录，有新增还要转存，可能要等几十秒。令牌不能检查暂停着的订阅（要先恢复） */
  fastify.post("/api/follow/:id/check", { preHandler: [fastify.authenticate], config: { agentScope: "write", agentToolset: "follow" } }, async (request) => {
    const { id } = parse(idParamsSchema, request.params, "params");
    if (isToken(request) && getShareFollow(id)?.enabled === false) {
      throw new HttpError(409, "这条订阅暂停着，要检查先恢复它", { code: "FOLLOW_PAUSED" });
    }
    const r = await checkFollow(id);
    return isToken(request) ? { ...r, follow: forToken(r.follow) } : r;
  });
}
