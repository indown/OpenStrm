/**
 * 隔离库那几步（清空所有表、塞假账号）动手之前先过这里。单独一个文件，不 import 数据库：
 * db/client.ts 一被 import 就把库打开了，判断得赶在那之前。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_CONFIG = fileURLToPath(new URL("../../../../../config", import.meta.url));

/** 目录可能还没建，也可能是指过去的链接：在的按真实位置比，不在的按字面比 */
const realPath = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

/** 不让跑的原因；能跑是 null */
export function labProblem(env: { OPENSTRM_LAB?: string; CONFIG_DIR?: string }, repoConfig = REPO_CONFIG): string | null {
  if (env.OPENSTRM_LAB !== "1") return "只能经 scripts/lab.mjs 跑：这一步会清空库里所有的表";
  // 没给就是 paths.ts 的默认值，也就是仓库的 config/
  if (!env.CONFIG_DIR || realPath(env.CONFIG_DIR) === realPath(repoConfig)) return `拒绝在仓库自己的配置目录上跑：${env.CONFIG_DIR ?? repoConfig}`;
  return null;
}

export function assertLab(): void {
  const problem = labProblem(process.env);
  if (problem) throw new Error(problem);
}
