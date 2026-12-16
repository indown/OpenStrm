/**
 * 设置页 Emby 一节的「检查连接」和「自动找」，怎么查在 services/emby/check.ts。
 * 不对智能体令牌开放：会让后端去请求表单里填的任意地址，而且属于设置
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { EmbyCheckResult, EmbyFound } from "@openstrm/shared";
import { parse } from "../../lib/validate.js";
import { checkEmby, detectEmby, embyCandidates } from "../../services/emby/check.js";

const checkSchema = z.object({ url: z.string().max(500).optional(), apiKey: z.string().max(500).optional() });

const detectSchema = z.object({
  /** 打开管理界面用的主机名（浏览器地址栏里那个），只收主机名和 IPv4：要拼进地址里 */
  host: z
    .string()
    .max(253)
    .regex(/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i, "主机名不对")
    .optional(),
});

export default async function (fastify: FastifyInstance) {
  fastify.post("/api/emby/check", { preHandler: [fastify.authenticate] }, async (request): Promise<EmbyCheckResult> =>
    checkEmby(parse(checkSchema, request.body ?? {})),
  );

  fastify.post("/api/emby/detect", { preHandler: [fastify.authenticate] }, async (request): Promise<{ found: EmbyFound[] }> => {
    const { host } = parse(detectSchema, request.body ?? {});
    return { found: await detectEmby(embyCandidates(host)) };
  });
}
