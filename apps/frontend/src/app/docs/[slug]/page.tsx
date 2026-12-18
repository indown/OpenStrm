import type { Metadata } from "next";
import type { Tokens } from "marked";
import Link from "next/link";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { headingsOf, Markdown, plainText } from "@/components/docs/markdown";
import { ScrollToHash } from "@/components/docs/scroll-to-hash";
import { DOCS, repoFileUrl } from "@/lib/docs";
import { readDoc } from "../source";

type Props = { params: Promise<{ slug: string }> };

// 静态导出：只有 docs/ 里的这几篇
export const dynamicParams = false;
export const generateStaticParams = () => DOCS.map((d) => ({ slug: d.slug }));

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  return { title: `${DOCS.find((d) => d.slug === slug)?.title ?? "帮助"} · OpenStrm 帮助` };
}

export default async function DocPage({ params }: Props) {
  const { slug } = await params;
  const tokens = readDoc(slug);
  const title = plainText(tokens.find((t): t is Tokens.Heading => t.type === "heading" && t.depth === 1)?.tokens);
  const sections = headingsOf(tokens).filter((h) => h.depth === 2);
  const index = DOCS.findIndex((d) => d.slug === slug);
  const [prev, next] = [DOCS[index - 1], DOCS[index + 1]];

  return (
    <div className="xl:grid xl:grid-cols-[minmax(0,46rem)_11rem] xl:justify-between xl:gap-x-12">
      <article className="min-w-0 max-w-[46rem]">
        <h1 className="text-[26px] leading-snug font-semibold tracking-tight sm:text-[28px]">{title}</h1>
        <Markdown tokens={tokens} />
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
              {sections.map((s) => (
                <li key={s.slug}>
                  <a href={`#${s.slug}`} className="-ml-px block border-l border-transparent pl-3 text-muted-foreground hover:border-foreground/40 hover:text-foreground">
                    {s.text}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
        </aside>
      )}
      <ScrollToHash />
    </div>
  );
}
