"use client";

import Link from "next/link";
import { Stethoscope } from "lucide-react";
import { DOCS } from "@/lib/docs";

/**
 * 帮助的目录页。写成客户端组件，和别的页面一样等登录检查过了才画：
 * 服务端组件画出来的东西会写进构建出来的页面文件，那些文件没登录也拿得到
 */
export function DocsIndex() {
  return (
    <article className="max-w-[46rem]">
      <h1 className="text-[26px] leading-snug font-semibold tracking-tight sm:text-[28px]">帮助</h1>
      <p className="mt-2 text-muted-foreground">装好以后怎么用、出了问题怎么查。和 GitHub 上的是同一份，跟着装的版本走。</p>
      <ul className="mt-8 divide-y rounded-lg border">
        {DOCS.map((d) => (
          <li key={d.slug}>
            <Link href={`/docs/${d.slug}`} className="group block px-4 py-3.5 transition-colors hover:bg-muted/60">
              <span className="font-medium group-hover:text-brand">{d.title}</span>
              <span className="mt-0.5 block text-sm text-muted-foreground">{d.summary}</span>
            </Link>
          </li>
        ))}
      </ul>
      <p className="mt-8 flex items-center gap-2 text-sm text-muted-foreground">
        <Stethoscope className="size-4 shrink-0 text-brand" aria-hidden />
        <span>
          播不了的，先做一次
          <Link href="/welcome?check=1" className="mx-1 text-brand underline-offset-4 hover:underline">
            播放体检
          </Link>
          ，它会告诉你断在哪一处。
        </span>
      </p>
    </article>
  );
}
