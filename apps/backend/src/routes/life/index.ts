import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  getLifeMonitorStatus,
  probeLifeEvents,
  startLifeMonitor,
  startLifeMonitorAccount,
  stopLifeMonitor,
  stopLifeMonitorAccount,
} from "../../services/life/monitor.js";
import { listRecentLifeEvents } from "../../db/repositories/life.js";
import { BEHAVIOR_TYPE_TO_NAME } from "../../services/cloud-115/life.js";
import { KIND_NAME } from "../../services/life/monitor.js";
import type { ChangeKind } from "../../services/drive/types.js";
import { updateAppSetting } from "../../db/repositories/settings.js";
import { HttpError } from "../../lib/http-error.js";
import { parse } from "../../lib/validate.js";
import { lifeMonitorSchema } from "../../schemas/entities.js";

const startSchema = z.object({ config: lifeMonitorSchema.optional() });
const probeSchema = z.object({ limit: z.number().int().positive().optional(), account: z.string().optional() });
const accountActionSchema = z.object({ account: z.string().min(1).max(200), action: z.enum(["start", "stop"]) });
const eventsQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(500).default(50) });

export default async function (fastify: FastifyInstance) {
  /** 运行状态 + 统计 + 最近日志 */
  fastify.get("/api/life/monitor", { preHandler: [fastify.authenticate] }, async () => getLifeMonitorStatus());

  /** 启动监控；可选地在启动前写入配置 */
  fastify.post("/api/life/monitor", { preHandler: [fastify.authenticate] }, async (request) => {
    const { config } = parse(startSchema, request.body);
    if (config) {
      updateAppSetting("lifeMonitor", (current) => ({ ...(current ?? {}), ...config, enabled: true }));
      // 账号列表、拉取模式、间隔都是启动时定下来的：先停再起，不然改了等于没改。
      // 不看 isLifeMonitorRunning：正在过门禁的启动 running 还没置位，也得掐掉重来，stop 没在跑时是空操作
      await stopLifeMonitor();
    }
    const res = await startLifeMonitor();
    if (!res.ok) throw new HttpError(400, res.message);
    // partial：起来了但有账号没起来，界面按警告而不是成功提示
    return { success: true, message: res.message, partial: res.failed.length > 0, status: getLifeMonitorStatus() };
  });

  /** 停止监控 */
  fastify.delete("/api/life/monitor", { preHandler: [fastify.authenticate] }, async () => {
    const res = await stopLifeMonitor();
    updateAppSetting("lifeMonitor", (current) => ({ ...(current ?? {}), enabled: false }));
    return { success: res.ok, message: res.message };
  });

  /**
   * 只启动（在跑的就是重启）/ 停止一个账号：别的账号的循环不动，不改设置里的开关。
   * 监控整体没开着的不行（先整体启动）；启动没成回 400 带原因，它过一阵会自己再试，状态里看得到
   */
  fastify.post("/api/life/monitor/account", { preHandler: [fastify.authenticate] }, async (request) => {
    const { account, action } = parse(accountActionSchema, request.body);
    const res = action === "start" ? await startLifeMonitorAccount(account) : await stopLifeMonitorAccount(account);
    if (!res.ok) throw new HttpError(400, `${account}：${res.message}`, { status: getLifeMonitorStatus() });
    return { success: true, message: action === "start" ? `已启动监控账号 ${account}` : res.message, status: getLifeMonitorStatus() };
  });

  /** 只看不处理，用来确认账号能不能读到变更；不指定账号就把配置里的都测一遍，有一个不通就算失败 */
  fastify.post("/api/life/probe", { preHandler: [fastify.authenticate] }, async (request) => {
    const { limit, account } = parse(probeSchema, request.body);
    const res = await probeLifeEvents(limit ?? 20, account);
    if (!res.ok) throw new HttpError(400, res.message);
    return res;
  });

  /** 已处理事件的历史记录 */
  fastify.get("/api/life/events", { preHandler: [fastify.authenticate] }, async (request) => {
    const { limit } = parse(eventsQuerySchema, request.query, "query");
    return {
      events: listRecentLifeEvents(limit).map((e) => ({
        ...e,
        // 115 的事件按它自己的 behavior 名（能看出是上传还是接收），别家按统一的 kind
        typeName: BEHAVIOR_TYPE_TO_NAME[e.type] ?? (e.kind ? (KIND_NAME[e.kind as ChangeKind] ?? e.kind) : `type_${e.type}`),
      })),
    };
  });
}
