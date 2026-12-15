/**
 * scripts/lab.mjs 里要碰后端代码的那几步，由它起子进程跑：
 *
 *   cli.ts prepare '<PrepareOptions>'   准备隔离库；口令写进 LAB_DIR/password.txt，不打印
 *   cli.ts dirs '{"create":false}'      lab 任务的目录在网盘上有没有；create 才建
 *
 * 结果是标准输出上的一行 JSON。出错只说 name / code / message：
 * 整个 axios 错误对象里有请求头，请求头里有网盘 cookie。
 */
import fs from "node:fs";
import path from "node:path";
import { assertLab } from "./guard.js";
import type { PrepareOptions } from "./prepare.js";

async function main(): Promise<unknown> {
  // 先判断再 import：prepare.ts 一被 import 就会打开 CONFIG_DIR 里的库
  assertLab();
  const { prepareLab, labDirs } = await import("./prepare.js");
  const [command, json = "{}"] = process.argv.slice(2);
  if (command === "prepare") {
    const { password, ...result } = await prepareLab(JSON.parse(json) as PrepareOptions);
    fs.writeFileSync(path.join(process.env.LAB_DIR!, "password.txt"), password, { mode: 0o600 });
    return result;
  }
  if (command === "dirs") return labDirs(JSON.parse(json) as { create: boolean });
  throw new Error(`不认识的命令：${command}`);
}

try {
  const result = await main();
  // 等写完再退：标准输出接的是管道，直接 exit 会把后半截丢掉
  process.stdout.write(`${JSON.stringify(result)}\n`, () => process.exit(0));
} catch (err) {
  const e = err as { name?: string; code?: unknown; message?: string };
  process.stderr.write(`${[e.name === "Error" ? "" : e.name, e.code, e.message].filter(Boolean).join(" ")}\n`, () => process.exit(1));
}
