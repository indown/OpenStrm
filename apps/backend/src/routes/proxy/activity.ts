/** 给本机的 API 进程看代理记着的设备和播放（services/emby/proxy-activity.ts）。别人来问，当没有这个地址、照旧转给 Emby */
import type { FastifyInstance } from "fastify";
import { INTERNAL_HEADER, isInternalToken } from "../../lib/internal-token.js";
import { ACTIVITY_PATH, noteDevice, proxyActivity } from "../../services/emby/proxy-activity.js";
import { toEmby } from "./upstream.js";

export default async function activityRoutes(fastify: FastifyInstance) {
  fastify.get(ACTIVITY_PATH, async (request, reply) => (isInternalToken(request.headers[INTERNAL_HEADER]) ? proxyActivity() : toEmby(request, reply)));
}

/** 每个经过代理的请求都看一眼是谁。记不下来不要紧，不能因为它影响播放 */
export function watchDevices(fastify: FastifyInstance): void {
  fastify.addHook("onRequest", (request, _reply, done) => {
    try {
      if (request.url !== ACTIVITY_PATH) noteDevice(request);
    } catch (err) {
      request.log.debug({ err }, "记录设备失败");
    }
    done();
  });
}
