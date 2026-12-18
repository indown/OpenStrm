import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { marked, type Token, type Tokens } from "marked";
import { DOC_LINKS, DOCS, docHref, docTarget, headingSlugs, repoFileUrl, slugOf } from "./docs";

const ROOT = new URL("../../../../", import.meta.url);
const read = (rel: string): string => fs.readFileSync(new URL(rel, ROOT), "utf8");
const docFiles = fs.readdirSync(new URL("docs/", ROOT)).filter((f) => f.endsWith(".md"));

/** 一篇里所有的 token，连列表、表格、引用里面的 */
function walk(tokens: Token[], visit: (t: Token) => void): void {
  for (const t of tokens) {
    visit(t);
    const inner = t as Token & { tokens?: Token[]; items?: Tokens.ListItem[]; header?: Tokens.TableCell[]; rows?: Tokens.TableCell[][] };
    if (inner.tokens) walk(inner.tokens, visit);
    if (inner.items) walk(inner.items, visit);
    if (inner.header) walk(inner.header.flatMap((c) => c.tokens), visit);
    if (inner.rows) walk(inner.rows.flat().flatMap((c) => c.tokens), visit);
  }
}

function anchorsOf(markdown: string): Set<string> {
  const headings: string[] = [];
  walk(marked.lexer(markdown), (t) => {
    if (t.type === "heading") headings.push((t as Tokens.Heading).text.replace(/`/g, ""));
  });
  return new Set(headingSlugs(headings));
}

test("目录和 docs/ 下的文件一一对得上", () => {
  assert.deepEqual(DOCS.map((d) => `${d.slug}.md`).sort(), [...docFiles].sort());
});

test("界面里指到的每一节都还在", () => {
  for (const [name, [slug, heading]] of Object.entries(DOC_LINKS)) {
    assert.ok(anchorsOf(read(`docs/${slug}.md`)).has(slugOf(heading)), `${name}：docs/${slug}.md 里没有「${heading}」`);
  }
  assert.equal(docHref("env"), `/docs/config#${slugOf("环境变量")}`);
});

test("README 和每一篇里的站内链接都打得开：文件在，锚点也在", () => {
  for (const [file, base] of [["Readme.md", ""], ...docFiles.map((f) => [`docs/${f}`, "docs/"])] as const) {
    const markdown = read(file);
    walk(marked.lexer(markdown), (t) => {
      if (t.type !== "link") return;
      const href = (t as Tokens.Link).href;
      if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return;
      const [target = "", hash] = href.split("#");
      const rel = target ? new URL(target, new URL(base, ROOT)) : new URL(file, ROOT);
      assert.ok(fs.existsSync(rel), `${file}：${href} 指的文件不在`);
      if (hash && rel.pathname.endsWith(".md")) {
        assert.ok(anchorsOf(fs.readFileSync(rel, "utf8")).has(decodeURIComponent(hash)), `${file}：${href} 的锚点不在`);
      }
    });
  }
});

test("文档里不写 HTML：界面上按 Markdown 渲染，不认它", () => {
  for (const f of docFiles) walk(marked.lexer(read(`docs/${f}`)), (t) => assert.notEqual(t.type, "html", `docs/${f}：${t.raw.slice(0, 60)}`));
});

test("锚点按 GitHub 的规则：中文、全角括号、冒号、顿号都照它的算", () => {
  assert.equal(slugOf("网页客户端（claude.ai、ChatGPT）与公网部署"), "网页客户端claudeaichatgpt与公网部署");
  assert.equal(slugOf("进阶：管理界面不放公网，给智能体单独一个子域名"), "进阶管理界面不放公网给智能体单独一个子域名");
  assert.equal(slugOf("115 的 302 直链"), "115-的-302-直链");
  assert.equal(slugOf("从 v2.0.0 以前升级"), "从-v200-以前升级");
  assert.deepEqual(headingSlugs(["配置", "配置", "配置"]), ["配置", "配置-1", "配置-2"]);
});

test("链接换成界面里的：别的篇进 /docs，仓库里的文件去 GitHub 上对应的版本，外面的原样", () => {
  assert.deepEqual(docTarget("emby.md#播不了怎么查"), { href: "/docs/emby#播不了怎么查", external: false });
  assert.deepEqual(docTarget("#环境变量"), { href: "#环境变量", external: false });
  assert.deepEqual(docTarget("../deploy/docker-compose.yml", "2.31.0"), { href: "https://github.com/indown/OpenStrm/blob/v2.31.0/deploy/docker-compose.yml", external: true });
  assert.deepEqual(docTarget("https://nextjs.org/blog/x"), { href: "https://nextjs.org/blog/x", external: true });
  assert.match(repoFileUrl("Readme.md", "2.31.0-rc.1"), /\/blob\/v2\.31\.0-rc\.1\/Readme\.md$/);
  for (const v of ["dev", ""]) assert.match(repoFileUrl("Readme.md", v), /\/blob\/main\//);
});
