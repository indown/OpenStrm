/**
 * 忘了管理密码：换一个随机的、打在终端上，账号、任务、设置都不动。
 *
 *   docker exec openstrm reset-password
 *
 * 能在容器里跑命令的人本来就拿得到整个库，不用再核对什么。不做成「清掉密码、到网页上重设」：
 * 那样在重设之前，谁先打开页面谁就能进，而这时里面已经有网盘账号了。
 * 改了密码，之前登录着的会话全部失效。
 */
import { randomInt } from "node:crypto";
import { sqlite } from "./db/client.js";
import { DEFAULT_AUTH } from "./db/defaults.js";
import { initDb } from "./db/migrate.js";
import { writeAuthPassword } from "./db/repositories/auth.js";

/** 去掉长得像的 0 O 1 l I：要照着终端抄到手机上的 */
const ALPHABET = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";

const password = Array.from({ length: 16 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
await initDb();
await writeAuthPassword(password);
sqlite.close();
process.stdout.write(`\n管理密码换好了。\n  用户名  ${DEFAULT_AUTH.username}\n  密码    ${password}\n\n登录后在右上角的账号菜单里可以改成自己的。\n`);
