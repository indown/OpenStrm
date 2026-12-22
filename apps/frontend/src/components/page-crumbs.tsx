"use client";

import { useEffect, useRef } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import { currentPage } from "@/lib/nav";

// 这个标签页里有没有发生过站内跳转。有过，返回键就真的后退，回到用户来的那一页（任务列表或历史）；
// 没有（直接打开的链接、刷新出来的），后退会跑出站外，改成跳到上一级
let navigatedInApp = false;

/**
 * 顶栏分成两截，所以这里也是两个组件：返回键进左边那组玻璃（和侧栏开关挨着），页名是压在画布上的字，不进玻璃。
 * 两个都要读 query（日志页从历史进来时上一级是历史），静态导出下各自包在 Suspense 里。
 */

/** 子页面的返回键；不是子页面就什么都不画。记「有没有站内跳转过」的那个 effect 也在这里，它一直挂着 */
export function CrumbBack({ className }: { className?: string }) {
  const pathname = usePathname();
  const search = useSearchParams();
  const router = useRouter();
  const parent = currentPage(pathname, search)?.parent;

  // 只认 pathname 的变化：日志页自己会 replace 一下 query 补 executionId，那不算跳转；
  // 比较上一次的值而不是"是否首次"，StrictMode 下 effect 跑两遍也不会误判
  const lastPathname = useRef(pathname);
  useEffect(() => {
    if (lastPathname.current !== pathname) {
      navigatedInApp = true;
      lastPathname.current = pathname;
    }
  }, [pathname]);

  if (!parent) return null;

  const goBack = () => {
    if (navigatedInApp) router.back();
    else router.push(parent.url);
  };

  return (
    <Button variant="ghost" size="icon" className={className} aria-label={`返回${parent.title}`} onClick={goBack}>
      <ArrowLeft />
    </Button>
  );
}

/** 当前页名；子页面在桌面上前面再带一段可点的上一级 */
export function CrumbTitle() {
  const pathname = usePathname();
  const search = useSearchParams();
  const page = currentPage(pathname, search);

  if (!page) return null;
  const parent = page.parent;

  return (
    <div className="flex min-w-0 items-center gap-1.5 text-[15px] font-semibold tracking-tight">
      {parent && (
        <>
          <Link href={parent.url} className="hidden font-medium text-muted-foreground hover:text-foreground sm:inline">
            {parent.title}
          </Link>
          <span className="hidden font-normal text-muted-foreground sm:inline">/</span>
        </>
      )}
      <span className="truncate">{page.title}</span>
    </div>
  );
}
