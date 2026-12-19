import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { marked, type Token, type Tokens } from "marked";
import { DOC_LINKS, DOCS, docHref, docTarget, headingSlugs, repoFileUrl, slugOf } from "./docs";

const ROOT = new URL("../../../../", import.meta.url);
const read = (rel: string): string => fs.readFileSync(new URL(rel, ROOT), "utf8");
const docFiles = fs.readdirSync(new URL("docs/", ROOT)).filter((f) => f.endsWith(".md"));
/** 写给替用户安装、排查的 AI 助手看的 */
const SKILL = "skills/openstrm/SKILL.md";
/** 仓库里有没有这个文件，大小写也要一样：GitHub 上分大小写，macOS 上不分，光看 existsSync 在本机发现不了 */
const inRepo = (rel: string): boolean => {
  let dir = ROOT;
  return rel.split("/").every((part) => {
    const there = fs.existsSync(dir) && fs.readdirSync(dir).includes(part);
    dir = new URL(`${encodeURIComponent(part)}/`, dir);
    return there;
  });
};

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

test("篇名后端认得：只有小写字母、数字、连字符（接口按这个形状收，别的一概 400）", () => {
  for (const { slug } of DOCS) assert.match(slug, /^[a-z0-9][a-z0-9-]{0,63}$/, slug);
});

test("正文要登录才看得到：前端的源码不读文件，文档只走接口，不会被打进谁都拿得到的静态页", () => {
  const src = new URL("apps/frontend/src/", ROOT);
  const files = (fs.readdirSync(src, { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f) && !/\.test\.ts$/.test(f));
  assert.ok(files.length > 100, `只找到 ${files.length} 个源文件`);
  for (const f of files) {
    assert.doesNotMatch(fs.readFileSync(new URL(f.split(/[\\/]/).map(encodeURIComponent).join("/"), src), "utf8"), /["']node:fs|["']fs["']|readFileSync/, `${f} 在读文件`);
  }
  // 镜像里文档放在给后端读的地方，不进前端的构建
  const dockerfile = read("Dockerfile");
  assert.equal(dockerfile.match(/^COPY docs\b.*$/gm)?.join(), "COPY docs ./docs");
  assert.ok(dockerfile.indexOf("COPY docs ./docs") > dockerfile.indexOf(" AS runner"), "docs/ 要拷进最终镜像，不是前端那一步");
  assert.match(read("docker-entrypoint.sh"), /^export DOCS_DIR="\$\{DOCS_DIR:-\/app\/docs\}"$/m);
});

test("skill 叫助手从容器里读文档：路径和镜像里放的地方对得上，篇也在", () => {
  const cat = /`docker exec openstrm cat (\/[\w/]+)\/([\w-]+\.md)`/.exec(read(SKILL));
  assert.ok(cat, "skill 里没有从容器里读文档的命令");
  assert.equal(cat[1], "/app/docs");
  assert.ok(docFiles.includes(cat[2]!), `docs/ 下没有 ${cat[2]}`);
  // 管理界面的帮助要登录，助手登不进去：别再叫它去 curl
  assert.doesNotMatch(read(SKILL), /:3000\/docs/);
});

test("界面里指到的每一节都还在", () => {
  for (const [name, [slug, heading]] of Object.entries(DOC_LINKS)) {
    assert.ok(anchorsOf(read(`docs/${slug}.md`)).has(slugOf(heading)), `${name}：docs/${slug}.md 里没有「${heading}」`);
  }
  assert.equal(docHref("env"), `/docs/config#${slugOf("环境变量")}`);
});

test("README 和每一篇里的站内链接都打得开：文件在，锚点也在", () => {
  for (const [file, base] of [["Readme.md", ""], [SKILL, "skills/openstrm/"], ...docFiles.map((f) => [`docs/${f}`, "docs/"])] as const) {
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

test("叫人下载的文件都在：raw 地址指的是 main 上的，大小写也要对", () => {
  for (const file of ["Readme.md", SKILL, ...docFiles.map((f) => `docs/${f}`)]) {
    for (const [url, rel = ""] of read(file).matchAll(/https:\/\/raw\.githubusercontent\.com\/indown\/OpenStrm\/main\/([\w./-]+)/g)) {
      assert.ok(inRepo(rel), `${file}：${url} 指的文件不在`);
    }
  }
});

test("给 AI 助手的 skill：各家都认得出来，里面指到的文件、小节、环境变量、日志都还在", () => {
  const text = read(SKILL);
  const [, head = "", body = ""] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text) ?? [];
  const field = (name: string): string => new RegExp(`^${name}: (.+)$`, "m").exec(head)?.[1] ?? "";
  // agentskills.io 的规矩：名字和目录同名，描述最多 1024 个字符，兼容说明最多 500
  assert.equal(field("name"), SKILL.split("/").at(-2));
  assert.ok(field("description").length > 0 && field("description").length <= 1024);
  assert.ok(field("compatibility").length <= 500);
  // 冒号加空格会被 YAML 当成又一个键，整段就读不出来了
  for (const name of ["description", "compatibility"]) assert.doesNotMatch(field(name), /: | #/);

  for (const [, rel = ""] of body.matchAll(/`((?:docs\/|deploy\/)?[\w-]+\.(?:md|yml))`/g)) assert.ok(inRepo(rel), `没有 ${rel} 这个文件`);
  const sections = [...body.matchAll(/`([\w/-]+\.md)` ?的?「([^」]+)」/g)];
  assert.ok(sections.length > 0);
  for (const [, rel = "", heading = ""] of sections) assert.ok(anchorsOf(read(rel)).has(slugOf(heading)), `${rel} 里没有「${heading}」`);

  const compose = read("deploy/docker-compose.yml");
  for (const [, name = ""] of body.matchAll(/`([A-Z][A-Z_]+)(?:=[^`]*)?`/g)) {
    // ECONNREFUSED 这类是错误码，不是环境变量
    if (!/^E[A-Z]+$/.test(name)) assert.match(compose, new RegExp(`\\b${name}\\b`), `compose 里没有 ${name}`);
  }

  // 排查那一节照着日志原文找原因，代理里的话改了这里要跟着改
  const proxyDir = new URL("apps/backend/src/routes/proxy/", ROOT);
  const proxy = fs.readdirSync(proxyDir).map((f) => fs.readFileSync(new URL(f, proxyDir), "utf8")).join("\n");
  const logs = [...body.matchAll(/`([^`\n]*\p{Script=Han}[^`\n]*)`/gu)].map(([, said = ""]) => said).filter((said) => /直链|直连|回源/.test(said) && !/[|&]/.test(said));
  assert.ok(logs.length >= 4);
  for (const said of logs) assert.ok(proxy.includes(`"${said}"`), `播放代理的日志里没有「${said}」`);
  const reasons = fs.readFileSync(new URL("packages/shared/src/types/emby.ts", ROOT), "utf8");
  for (const [, reason = ""] of body.matchAll(/`(no-[a-z]+|not-[a-z]+)`/g)) assert.ok(reasons.includes(`"${reason}"`), `没有 ${reason} 这个原因`);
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
