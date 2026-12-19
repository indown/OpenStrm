/**
 * 帮助文档的原文：仓库 docs/ 下的几篇 Markdown，界面的 /docs 登录以后从这里取，在浏览器里画出来。
 *
 * 要登录。正文不打进前端的静态页：静态页谁都拿得到，放进去的话每一台装在公网上的 OpenStrm
 * 都挂着一套不用登录就能看、搜索引擎能收录的页面。不声明 agentScope，令牌也读不了。
 */
import fs from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { HttpError } from "../../lib/http-error.js";
import { parse } from "../../lib/validate.js";
import { DOCS_DIR } from "../../paths.js";

/** 篇名就是文件名去掉 .md。只认小写字母、数字、连字符：斜杠、点、百分号编码出来的东西一概进不来 */
const paramsSchema = z.object({ slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "没有这样的篇名") });

export default async function (fastify: FastifyInstance, opts: { dir?: string } = {}) {
  const dir = path.resolve(opts.dir ?? DOCS_DIR);

  fastify.get("/api/docs/:slug", { preHandler: [fastify.authenticate] }, async (request) => {
    const { slug } = parse(paramsSchema, request.params, "params");
    try {
      return { slug, markdown: await fs.readFile(path.join(dir, `${slug}.md`), "utf8") };
    } catch (err) {
      // 没有这一篇，或者整个目录都不在（自己打的镜像漏拷了 docs/）
      if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new HttpError(404, "没有这一篇帮助文档", { code: "NOT_FOUND" });
      throw err;
    }
  });
}
