"use client";

import { useEffect, useRef } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { DOCS } from "@/lib/docs";
import { cn } from "@/lib/utils";

/** 几篇文档的目录：宽屏在左边一列跟着滚，窄屏是顶上一排能横着划的 */
export function DocsNav() {
  const pathname = usePathname().replace(/\.html$/, "");
  const list = useRef<HTMLUListElement>(null);
  // 窄屏那一排放不下：把正在看的这篇划到眼前
  useEffect(() => {
    const ul = list.current;
    const active = ul?.querySelector<HTMLElement>("[aria-current=page]");
    if (ul && active && ul.scrollWidth > ul.clientWidth) ul.scrollLeft = active.offsetLeft - (ul.clientWidth - active.offsetWidth) / 2;
  }, [pathname]);
  return (
    <nav aria-label="帮助文档" className="-mx-4 mb-6 px-4 lg:sticky lg:top-6 lg:mx-0 lg:mb-0 lg:self-start lg:overflow-visible lg:px-0">
      <ul ref={list} className="flex gap-1.5 overflow-x-auto [scrollbar-width:none] lg:flex-col lg:gap-0.5 lg:overflow-visible [&::-webkit-scrollbar]:hidden">
        {DOCS.map((d) => {
          const active = pathname === `/docs/${d.slug}`;
          return (
            <li key={d.slug} className="shrink-0">
              <Link
                href={`/docs/${d.slug}`}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "block rounded-md px-3 py-1.5 text-sm whitespace-nowrap transition-colors lg:whitespace-normal",
                  active ? "bg-brand/10 font-medium text-brand" : "text-muted-foreground hover:bg-muted hover:text-foreground",
                )}
              >
                {d.title}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
