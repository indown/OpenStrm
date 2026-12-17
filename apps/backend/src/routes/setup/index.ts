/**
 * 首次使用引导和播放体检（前端 /welcome）。第一次设密码在 routes/auth/setup.ts：那一步还没登录。
 * 都不对智能体令牌开放：要收 Emby 的管理员密码、要改账号和设置
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { SetupEmby, SetupOverview, SetupPlayState } from "@openstrm/shared";
import { parse } from "../../lib/validate.js";
import { connectEmby, createEmbyLibraries, findMounts, inspectEmby } from "../../services/setup/emby.js";
import { embyMountPoints, listEmbyDir } from "../../services/setup/emby-fs.js";
import { changeSource, createSetupTasks } from "../../services/setup/library.js";
import { setupOverview } from "../../services/setup/overview.js";
import { setupPlayState } from "../../services/setup/play.js";
import { embyMemory, patchSetupState, readSetupState, rememberEmby } from "../../services/setup/state.js";
import { enqueueSync } from "../../services/setup/sync-queue.js";

const taskIds = z.array(z.string().min(1)).min(1, "没有指定任务").max(200);
const guideSchema = z.object({ guide: z.enum(["open", "skipped", "done"]).optional(), ownLibraries: taskIds.optional() });
const idsSchema = z.object({ taskIds });
const sourceSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("direct") }),
  z.object({ mode: z.literal("path"), prefix: z.string().max(1000), enable302: z.boolean() }),
]);
const librarySchema = z.object({
  account: z.string().min(1),
  dirs: z.array(z.object({ path: z.string().min(1).max(2000), libraryType: z.enum(["movie", "tv", "mixed"]) })).min(1, "先勾一个目录").max(50),
  source: sourceSchema,
});
const changeSchema = z.object({ taskIds, source: sourceSchema });
const embySchema = z.union([
  z.object({ url: z.string().min(1, "先填 Emby 的地址").max(500), apiKey: z.string().min(1).max(500) }),
  z.object({ url: z.string().min(1, "先填 Emby 的地址").max(500), username: z.string().min(1).max(200), password: z.string().max(500), fresh: z.boolean().optional() }),
]);
const pathSchema = z.object({ path: z.string().max(2000).default("") });
/** 毫秒。封顶一天，超过的按一天算、不报错：页面开着等了几天才去放片的，也要认得出来 */
const duration = z.coerce.number().min(0).transform((ms) => Math.min(ms, 24 * 60 * 60_000));
const playSchema = z.object({ waited: duration.default(0), within: duration.optional() });

export default async function (fastify: FastifyInstance) {
  const auth = { preHandler: [fastify.authenticate] };

  fastify.get("/api/setup", auth, async (): Promise<SetupOverview> => setupOverview());

  fastify.post("/api/setup/guide", auth, async (request): Promise<SetupOverview> => {
    const { guide, ownLibraries } = parse(guideSchema, request.body);
    // 片子放出来过就是走完了。别的站还红着时点「先不接」，不能把它改回没走完
    if (guide && !(guide === "skipped" && readSetupState().guide === "done")) patchSetupState({ guide });
    if (ownLibraries) rememberEmby({ ownLibraries: [...new Set([...embyMemory().ownLibraries, ...ownLibraries])] });
    return setupOverview();
  });

  /** 勾好的目录各建一个任务，排队同步 */
  fastify.post("/api/setup/library", auth, async (request, reply): Promise<SetupOverview> => {
    createSetupTasks(parse(librarySchema, request.body));
    return reply.code(201).send(setupOverview());
  });

  fastify.post("/api/setup/sync", auth, async (request): Promise<SetupOverview> => {
    enqueueSync(parse(idsSchema, request.body).taskIds);
    return setupOverview();
  });

  fastify.post("/api/setup/source", auth, async (request): Promise<SetupOverview> => {
    const { taskIds: ids, source } = parse(changeSchema, request.body);
    await changeSource(ids, source);
    return setupOverview();
  });

  fastify.get("/api/setup/emby", auth, async (): Promise<SetupEmby> => inspectEmby());

  /** 只管连上、存好。核对目录和媒体库另外问（上面那个 GET）：那边慢了、出错了，不能显得像没连上，让人再输一遍管理员密码 */
  fastify.post("/api/setup/emby", auth, async (request): Promise<SetupOverview> => {
    await connectEmby(parse(embySchema, request.body));
    return setupOverview();
  });

  fastify.post("/api/setup/emby/libraries", auth, async (request): Promise<{ created: string[] }> => ({
    created: await createEmbyLibraries(parse(idsSchema, request.body).taskIds),
  }));

  fastify.post("/api/setup/emby/mounts", auth, async (request): Promise<{ found: string[] }> => ({
    found: await findMounts(parse(idsSchema, request.body).taskIds),
  }));

  /** 浏览 Emby 那边的目录，给挂载目录选路径用。最上面一层先给挂载点：网盘多半就在里面 */
  fastify.post("/api/setup/emby/dirs", auth, async (request) => {
    const { path } = parse(pathSchema, request.body);
    const names = path ? ((await listEmbyDir(path))?.dirs ?? []) : await embyMountPoints();
    return names.map((name) => ({ id: path ? `${path}/${name}` : name, name, isDir: true, hasChildren: true }));
  });

  fastify.get("/api/setup/play", auth, async (request): Promise<SetupPlayState> => setupPlayState(parse(playSchema, request.query, "query")));
}
