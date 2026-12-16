import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import httpProxy from "@fastify/http-proxy";
import { embyUpstream } from "../../services/emby/api.js";
import { readSettingsSafe } from "../../services/settings-safe.js";
import { applyForwardedHeaders } from "./upstream.js";

/** 人在浏览器里打开的页面。播放器和网页里脚本发的请求不要 HTML */
function wantsPage(request: FastifyRequest): boolean {
  return request.method === "GET" && /\btext\/html\b/i.test(request.headers.accept ?? "");
}

/**
 * 连不上 Emby 时给浏览器看的页面：以前是等十秒、一段裸 JSON，看不出是谁的问题、去哪改。
 * 不写 Emby 的地址：8091 常常开在公网上
 */
function unreachablePage(): string {
  const why = readSettingsSafe().emby?.url
    ? "这里是 OpenStrm 的播放代理，它连不上 Emby。"
    : "这里是 OpenStrm 的播放代理，还没填 Emby 的地址。";
  return `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>连不上 Emby</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 16px/1.7 system-ui, sans-serif; max-width: 32rem; margin: 18vh auto 0; padding: 0 1.5rem; }
  h1 { font-size: 1.25rem; margin: 0 0 .75rem; }
  p { margin: .5rem 0; }
</style>
<h1>连不上 Emby</h1>
<p>${why}</p>
<p>请管理员打开 OpenStrm 的管理界面（默认端口 3000），在「设置」的 Emby 一节填好地址，点「检查连接」看看是哪里不通。</p>
</html>
`;
}

/**
 * 兜底反代到 Emby。必须最后注册，让拦截路由优先。
 */
export default async function catchAllProxy(fastify: FastifyInstance) {
  await fastify.register(httpProxy, {
    /**
     * 故意不填 upstream，全部交给 getUpstream 每请求现读。
     *
     * 填了的话 reply-from 会在注册时就把 base 的 origin 固定下来
     * （lib/request.js 的 `origin: baseUrl || opts.url.origin`），
     * undici 之后一直连那个地址，getUpstream 就只剩改路径的作用了——
     * 表现是改完 Emby 地址不重启就不生效。
     */
    upstream: "",
    prefix: "/",
    websocket: true,
    replyOptions: {
      getUpstream: () => embyUpstream(),
      rewriteRequestHeaders: (request, headers) =>
        applyForwardedHeaders(request as never, headers),
      // 只换人打开页面的那一种，别的照旧把错误交给 Fastify
      onError: (reply, { error }) => {
        const { request } = reply as unknown as FastifyReply;
        if (!wantsPage(request)) return reply.send(error);
        request.log.warn({ err: error }, "连不上 Emby");
        return reply.code(503).header("cache-control", "no-store").type("text/html; charset=utf-8").send(unreachablePage());
      },
    },
  });
}
