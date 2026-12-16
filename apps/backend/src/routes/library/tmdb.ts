import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { TmdbCheckResult } from "@openstrm/shared";
import { checkTmdb, searchMulti } from "../../services/tmdb.js";
import { readAppSettings } from "../../db/repositories/settings.js";
import { HttpError, upstreamError } from "../../lib/http-error.js";
import { resolveSecret } from "../../lib/secrets.js";
import { parse } from "../../lib/validate.js";

const bodySchema = z.object({ query: z.string().trim().min(1, "query is required"), language: z.string().optional() });

const checkSchema = z.object({ apiKey: z.string().max(2000).optional() });

export default async function (fastify: FastifyInstance) {
  // 设置页的「检查连接」：用表单里还没保存的值，还是掩码的换成存着的那个
  fastify.post("/api/library/tmdb/check", { preHandler: [fastify.authenticate] }, async (request): Promise<TmdbCheckResult> => {
    const { apiKey } = parse(checkSchema, request.body ?? {});
    return checkTmdb(resolveSecret(apiKey, readAppSettings().tmdb?.apiKey) ?? "");
  });

  fastify.post("/api/library/tmdb/search", { preHandler: [fastify.authenticate] }, async (request) => {
    const { query, language } = parse(bodySchema, request.body);

    const settings = readAppSettings();
    const apiKey = settings.tmdb?.apiKey?.trim();
    if (!apiKey) throw new HttpError(400, "TMDB 未配置 apiKey，请先在设置中填入");

    try {
      const results = await searchMulti(apiKey, query, language || settings.tmdb?.language || "zh-CN");
      return results;
    } catch (err) {
      throw upstreamError(err instanceof Error ? err.message : "TMDB 搜索失败");
    }
  });
}
