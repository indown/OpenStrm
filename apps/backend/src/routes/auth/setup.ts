/**
 * 新装的第一次设管理密码。没登录就能调，但只有还没设过时有用：设完这个接口就一直是 409。
 *
 * 谁先打开谁设，和以前谁先打开都能用 admin / admin 登录是一回事；被人抢先设了，自己会登不上、一眼就发现，
 * 那时里面也还没有网盘账号可偷。
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { DEFAULT_AUTH } from "../../db/defaults.js";
import { isSetupPending, setFirstPassword } from "../../db/repositories/auth.js";
import { HttpError } from "../../lib/http-error.js";
import { parse } from "../../lib/validate.js";
import { MIN_PASSWORD_LENGTH } from "./password.js";

const setupSchema = z.object({ password: z.string().min(MIN_PASSWORD_LENGTH, `密码至少 ${MIN_PASSWORD_LENGTH} 位`).max(200) });

export default async function (fastify: FastifyInstance) {
  fastify.get("/api/auth/setup", async () => ({ pending: isSetupPending(), username: DEFAULT_AUTH.username }));

  fastify.post("/api/auth/setup", async (request, reply) => {
    const { password } = parse(setupSchema, request.body);
    if (!isSetupPending() || !(await setFirstPassword(password))) {
      throw new HttpError(409, "管理密码已经设过了，直接登录", { code: "SETUP_DONE" });
    }
    fastify.log.info("[auth] 管理密码已设好");
    // 设完就是登录状态，不用再输一遍
    return reply.code(201).send({ token: await fastify.signJwt({ username: DEFAULT_AUTH.username }), user: { username: DEFAULT_AUTH.username } });
  });
}
