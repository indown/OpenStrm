/**
 * 构建时从仓库根目录的 docs/ 读文档。next 在 apps/frontend 里跑（pnpm --filter 会 cd 过去），镜像里 Dockerfile 把 docs/ 拷到同样的位置。
 * 只在服务端组件里用：浏览器里不带 marked，也不带原文
 */
import fs from "node:fs";
import path from "node:path";
import { marked, type Token } from "marked";

export function readDoc(slug: string): Token[] {
  return marked.lexer(fs.readFileSync(path.join(process.cwd(), "../../docs", `${slug}.md`), "utf8"));
}
