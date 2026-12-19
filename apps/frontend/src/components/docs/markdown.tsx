/**
 * 帮助文档的正文：marked 解析出的 token 直接画成元素，不经过 HTML 字符串，链接、复制按钮都是真组件。
 * 在浏览器里渲染：原文登录以后才从接口取来（见 doc-view.tsx），不在构建时画进页面。
 *
 * 只认文档里用得到的几种写法。docs.test.ts 不让文档里写 HTML，这里遇到也不画。
 */
import { Fragment } from "react";
import Link from "next/link";
import type { Token, Tokens } from "marked";
import { CopyButton } from "@/app/settings/components/agent-common";
import { docTarget, headingSlugs } from "@/lib/docs";
import { cn } from "@/lib/utils";

/** 标题去掉格式以后的字：锚点按它算，目录也显示它 */
export function plainText(tokens: Token[] | undefined): string {
  return (tokens ?? []).map((t) => ("tokens" in t && t.tokens ? plainText(t.tokens) : "text" in t ? String(t.text) : "")).join("");
}

export interface DocHeading {
  depth: number;
  text: string;
  slug: string;
}

/** 一篇里的标题和锚点，按出现的顺序。和 GitHub 一样，重名的往后加 -1、-2 */
export function headingsOf(tokens: Token[]): DocHeading[] {
  const found = tokens.filter((t): t is Tokens.Heading => t.type === "heading").map((t) => ({ depth: t.depth, text: plainText(t.tokens) }));
  const slugs = headingSlugs(found.map((h) => h.text));
  return found.map((h, i) => ({ ...h, slug: slugs[i]! }));
}

function Inline({ tokens }: { tokens: Token[] }) {
  return tokens.map((t, i) => <InlineToken key={i} token={t} />);
}

function InlineToken({ token: t }: { token: Token }) {
  switch (t.type) {
    case "text":
      return "tokens" in t && t.tokens ? <Inline tokens={t.tokens} /> : <>{t.text}</>;
    case "escape":
      return <>{t.text}</>;
    case "strong":
      return (
        <strong className="font-semibold text-foreground">
          <Inline tokens={t.tokens ?? []} />
        </strong>
      );
    case "em":
      return (
        <em>
          <Inline tokens={t.tokens ?? []} />
        </em>
      );
    case "del":
      return (
        <del>
          <Inline tokens={t.tokens ?? []} />
        </del>
      );
    case "codespan":
      return <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[0.85em] [overflow-wrap:anywhere]">{t.text}</code>;
    case "br":
      return <br />;
    case "link": {
      const { href, external } = docTarget((t as Tokens.Link).href);
      const children = <Inline tokens={t.tokens ?? []} />;
      const className = "text-brand underline-offset-4 hover:underline";
      return external ? (
        <a href={href} target="_blank" rel="noreferrer" className={className}>
          {children}
        </a>
      ) : (
        <Link href={href} className={className}>
          {children}
        </Link>
      );
    }
    default:
      return null;
  }
}

const HEADING = {
  2: "mt-10 scroll-mt-6 border-b pb-2 text-xl font-semibold tracking-tight",
  3: "mt-8 scroll-mt-6 text-base font-semibold",
  4: "mt-6 scroll-mt-6 text-sm font-semibold",
} as const;

const ALIGN = { left: "text-left", center: "text-center", right: "text-right" } as const;

function Block({ token: t, slugs }: { token: Token; slugs: Map<Token, string> }) {
  switch (t.type) {
    case "heading": {
      const { depth } = t as Tokens.Heading;
      if (depth === 1) return null;
      const Tag = depth === 2 ? "h2" : depth === 3 ? "h3" : "h4";
      return (
        <Tag id={slugs.get(t)} className={HEADING[Math.min(depth, 4) as 2 | 3 | 4]}>
          <Inline tokens={t.tokens ?? []} />
        </Tag>
      );
    }
    case "paragraph":
      return (
        <p className="mt-4">
          <Inline tokens={t.tokens ?? []} />
        </p>
      );
    // 紧凑列表里的一项直接是一段字，不包段落
    case "text":
      return "tokens" in t && t.tokens ? <Inline tokens={t.tokens} /> : <>{t.text}</>;
    case "list": {
      const list = t as Tokens.List;
      const Tag = list.ordered ? "ol" : "ul";
      return (
        <Tag start={list.ordered && list.start !== 1 ? Number(list.start) : undefined} className={cn("mt-4 space-y-2 pl-6", list.ordered ? "list-decimal" : "list-disc")}>
          {list.items.map((item, i) => (
            <li key={i} className="pl-1 marker:text-muted-foreground [&>p:first-child]:mt-0">
              <Blocks tokens={item.tokens} slugs={slugs} />
            </li>
          ))}
        </Tag>
      );
    }
    case "table": {
      const table = t as Tokens.Table;
      return (
        // 表格里的变量名、路径不折行：从中间断开就认不出来了，宽了整张表横着滚
        <div className="mt-5 overflow-x-auto rounded-lg border [&_code]:whitespace-nowrap [&_code]:[overflow-wrap:normal]">
          <table className="w-full border-collapse text-sm">
            <thead className="bg-muted/60">
              <tr>
                {table.header.map((cell, i) => (
                  <th key={i} className={cn("border-b px-3 py-2 text-left font-medium whitespace-nowrap", table.align[i] && ALIGN[table.align[i]!])}>
                    <Inline tokens={cell.tokens} />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {table.rows.map((row, r) => (
                <tr key={r} className="border-b align-top last:border-0">
                  {row.map((cell, i) => (
                    <td key={i} className={cn("px-3 py-2 leading-6", i === 0 && "min-w-24", table.align[i] && ALIGN[table.align[i]!])}>
                      <Inline tokens={cell.tokens} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
    case "code": {
      const code = t as Tokens.Code;
      return (
        <div className="relative mt-4">
          <pre className="overflow-x-auto rounded-lg border bg-muted/40 py-3 pr-12 pl-4 font-mono text-[13px] leading-6">
            <code>{code.text}</code>
          </pre>
          {/* 垫一层和代码块一样的底：长的那行会从按钮底下滑过去 */}
          <div className="absolute top-px right-px rounded-lg bg-background">
            <div className="rounded-lg bg-muted/40 p-1">
              <CopyButton text={code.text} label="复制这一段" />
            </div>
          </div>
        </div>
      );
    }
    case "blockquote":
      return (
        <blockquote className="mt-4 border-l-2 border-brand/40 pl-4 text-muted-foreground [&>*:first-child]:mt-0">
          <Blocks tokens={t.tokens ?? []} slugs={slugs} />
        </blockquote>
      );
    case "hr":
      return <hr className="my-8" />;
    default:
      return null;
  }
}

function Blocks({ tokens, slugs }: { tokens: Token[]; slugs: Map<Token, string> }) {
  return tokens.map((t, i) => (
    <Fragment key={i}>
      <Block token={t} slugs={slugs} />
    </Fragment>
  ));
}

export function Markdown({ tokens }: { tokens: Token[] }) {
  const headings = headingsOf(tokens);
  const slugs = new Map<Token, string>(tokens.filter((t) => t.type === "heading").map((t, i) => [t, headings[i]!.slug]));
  return (
    <div className="text-[15px] leading-7 text-foreground/90">
      <Blocks tokens={tokens} slugs={slugs} />
    </div>
  );
}
