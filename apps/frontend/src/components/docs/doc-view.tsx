"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { marked, type Token, type Tokens } from "marked";
import { AlertTriangle, ArrowLeft, ArrowRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyState } from "@/components/empty-state";
import { headingsOf, Markdown, plainText } from "@/components/docs/markdown";
import { api } from "@/lib/api";
import { apiErrorMessage, getToken, tokenLive } from "@/lib/axios";
import { DOCS, repoFileUrl } from "@/lib/docs";
import { hashId } from "@/lib/site-path";

/**
 * 这次打开界面以来读过的篇。读到一半点去别的篇、再按后退：正文当场就在，浏览器才放得回原来的位置；
 * 等接口回来再画的话页面先是短的，位置就丢在页首了。文档跟着镜像走，不刷新页面不会变
 */
const seen = new Map<string, Token[]>();
/**
 * 退出登录、登录过期以后不认：没登录的时候一个字都不画。地址栏后退能回到这一页；登录过期的那一下，
 * 外层要等这一页画完才发现、才往登录页带，所以这里自己看期限，不能只看本机还存没存着登录
 */
const recall = (slug: string): Token[] | null => (tokenLive(getToken()) ? (seen.get(slug) ?? null) : null);

/**
 * 一篇帮助文档。正文要登录才看得到：不写进构建出来的页面（那些文件谁都拿得到），
 * 登录以后从接口取原文，在浏览器里解析、画出来。页面那一层用 key 包着，换一篇就是一个新的
 */
export function DocView({ slug }: { slug: string }) {
  const [tokens, setTokens] = useState<Token[] | null>(() => recall(slug));
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  /** 正文是打开以后才到的（一上来画不出来） */
  const arrivedLate = useRef(false);
  const missing = tokens === null;

  useEffect(() => {
    if (!missing) return;
    let stale = false;
    const show = (parsed: Token[]) => {
      arrivedLate.current = true;
      setTokens(parsed);
    };
    // 同一篇可能有两个请求在路上：上一次打开没等到就走了的那个，和这一次的。哪个成了都算数，所以开头和失败的时候
    // 都看一眼读过的，有就画出来。只拿它当「不用取了」的话，这一次失败、那一次后来成了，「再试一次」就卡在骨架上出不来
    const landed = recall(slug);
    if (landed) {
      show(landed);
      return;
    }
    void (async () => {
      try {
        const { markdown } = await api.docs.get(slug);
        const parsed = marked.lexer(markdown);
        seen.set(slug, parsed);
        if (!stale) show(parsed);
      } catch (err) {
        if (stale) return;
        const meanwhile = recall(slug);
        if (meanwhile) show(meanwhile);
        // 登录失效的不用管：拦截器已经在往登录页带了，回来还是这一篇这一节
        else setError(apiErrorMessage(err, "没连上后端，过一会儿再试"));
      }
    })();
    return () => {
      stale = true;
    };
  }, [slug, attempt, missing]);

  // 带着 #锚点 打开的：正文晚一步才画出来，浏览器自己那次跳转扑了空，画完补一下。锚点是中文的，地址栏里是编码过的。
  // 读过的篇不补：正文当场就在，该滚到哪浏览器自己办了，后退回来的还得留在原来读到的地方
  useEffect(() => {
    if (!tokens || !arrivedLate.current) return;
    arrivedLate.current = false;
    const id = hashId(window.location.hash);
    if (id) document.getElementById(id)?.scrollIntoView();
  }, [tokens]);

  const index = DOCS.findIndex((d) => d.slug === slug);
  const [prev, next] = [DOCS[index - 1], DOCS[index + 1]];
  // 没取回来之前先用目录里的篇名，和正文的大标题是同一句
  const title = plainText(tokens?.find((t): t is Tokens.Heading => t.type === "heading" && t.depth === 1)?.tokens) || DOCS[index]?.title || "帮助";
  const sections = tokens ? headingsOf(tokens).filter((h) => h.depth === 2) : [];

  return (
    <div className="xl:grid xl:grid-cols-[minmax(0,46rem)_11rem] xl:justify-between xl:gap-x-12">
      <article className="min-w-0 max-w-[46rem]">
        <h1 className="text-[26px] leading-snug font-semibold tracking-tight sm:text-[28px]">{title}</h1>
        {tokens ? (
          <Markdown tokens={tokens} />
        ) : error ? (
          <EmptyState
            icon={AlertTriangle}
            title="帮助文档没读出来"
            description={<span className="break-all">{error}</span>}
            action={
              <Button
                onClick={() => {
                  setError(null);
                  setAttempt((n) => n + 1);
                }}
              >
                再试一次
              </Button>
            }
            className="mt-6"
          />
        ) : (
          <div className="mt-6 space-y-3" aria-busy="true" aria-label="正在读帮助文档">
            {["w-11/12", "w-full", "w-4/5", "w-full", "w-2/3", "w-11/12", "w-3/4"].map((width, i) => (
              <Skeleton key={i} className={`h-4 ${width}`} />
            ))}
          </div>
        )}
        <nav aria-label="上一篇、下一篇" className="mt-16 grid gap-3 border-t pt-6 sm:grid-cols-2">
          {prev ? (
            <Link href={`/docs/${prev.slug}`} className="group rounded-lg border px-4 py-3 transition-colors hover:bg-muted/60">
              <span className="flex items-center gap-1 text-xs text-muted-foreground">
                <ArrowLeft className="size-3" aria-hidden />
                上一篇
              </span>
              <span className="mt-0.5 block font-medium group-hover:text-brand">{prev.title}</span>
            </Link>
          ) : (
            <span />
          )}
          {next && (
            <Link href={`/docs/${next.slug}`} className="group rounded-lg border px-4 py-3 text-right transition-colors hover:bg-muted/60">
              <span className="flex items-center justify-end gap-1 text-xs text-muted-foreground">
                下一篇
                <ArrowRight className="size-3" aria-hidden />
              </span>
              <span className="mt-0.5 block font-medium group-hover:text-brand">{next.title}</span>
            </Link>
          )}
        </nav>
        <p className="mt-6 text-xs text-muted-foreground">
          这一页跟着装的版本走。
          <a href={repoFileUrl(`docs/${slug}.md`)} target="_blank" rel="noreferrer" className="ml-1 underline-offset-4 hover:text-foreground hover:underline">
            在 GitHub 上看
          </a>
        </p>
      </article>
      {sections.length > 2 && (
        <aside className="hidden xl:block">
          <nav aria-label="本页" className="sticky top-6 text-sm">
            <p className="mb-2 font-medium">本页</p>
            <ul className="space-y-1.5 border-l">
              {/* 用 Link 不用普通的 <a>：浏览器自己跳锚点新开的那条历史不带路由的状态，之后去了别的篇再按后退回到这一条，
                  路由不认，地址变回来了、页面还停在后来那一篇 */}
              {sections.map((s) => (
                <li key={s.slug}>
                  <Link href={`#${s.slug}`} className="-ml-px block border-l border-transparent pl-3 text-muted-foreground hover:border-foreground/40 hover:text-foreground">
                    {s.text}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
        </aside>
      )}
    </div>
  );
}
