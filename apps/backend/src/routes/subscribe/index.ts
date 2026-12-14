import type { FastifyInstance } from "fastify";
import { parse } from "../../lib/validate.js";
import { idParamsSchema, subscribePrepareSchema, subscriptionCreateSchema, subscriptionPatchSchema, subscriptionPendingSchema } from "../../schemas/entities.js";
import {
  checkSubscription,
  createSubscription,
  listSubscriptionSummaries,
  prepareSubscribe,
  removeSubscription,
  resolveCandidate,
  updateSubscriptionSettings,
} from "../../services/subscribe/service.js";

/**
 * 订阅：还没上线的片先订上，到时间按片名找资源入库（.claude/plans/subscribe.md）。
 * 只给管理界面：这些路由不声明 agentScope，令牌调一律 403（智能体工具放下一轮）。
 * 订阅会自己往网盘里转存，建 / 改存到哪 / 接受候选都等于一个转存入口，开给令牌之前要和转存那一组一起想清楚
 */
export default async function (fastify: FastifyInstance) {
  fastify.get("/api/subscribe", { preHandler: [fastify.authenticate] }, async () => listSubscriptionSummaries());

  /** 订阅弹框要的：作品、各季、TMDB 给的日期、本地已有、同一部已有的追更和订阅 */
  fastify.post("/api/subscribe/prepare", { preHandler: [fastify.authenticate] }, async (request) => {
    const body = parse(subscribePrepareSchema, request.body);
    return prepareSubscribe(body.mediaType, body.tmdbId);
  });

  fastify.post("/api/subscribe", { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const body = parse(subscriptionCreateSchema, request.body);
    return reply.code(201).send(await createSubscription(body));
  });

  fastify.put("/api/subscribe/:id", { preHandler: [fastify.authenticate] }, async (request) => {
    const { id } = parse(idParamsSchema, request.params, "params");
    const patch = parse(subscriptionPatchSchema, request.body);
    return updateSubscriptionSettings(id, patch);
  });

  fastify.delete("/api/subscribe/:id", { preHandler: [fastify.authenticate] }, async (request) => {
    const { id } = parse(idParamsSchema, request.params, "params");
    removeSubscription(id);
    return { success: true };
  });

  /** 立即找一次：找到合格的会直接入库（自动订阅），所以和转存一样算改网盘的操作 */
  fastify.post("/api/subscribe/:id/check", { preHandler: [fastify.authenticate] }, async (request) => {
    const { id } = parse(idParamsSchema, request.params, "params");
    return checkSubscription(id);
  });

  /** 等人点头的候选：接受（照它入库）或拒绝（不再提） */
  fastify.post("/api/subscribe/:id/pending", { preHandler: [fastify.authenticate] }, async (request) => {
    const { id } = parse(idParamsSchema, request.params, "params");
    const body = parse(subscriptionPendingSchema, request.body);
    return resolveCandidate(id, body.code, body.action);
  });
}
