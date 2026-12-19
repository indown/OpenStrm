import Image from "next/image";
import Link from "next/link";
import { ThemeToggle } from "@/components/theme-toggle";
import { DocsNav } from "@/components/docs/docs-nav";

/** 帮助文档不套侧栏，自己有一套页眉和篇目。和别的页面一样要登录才看得到 */
export default function DocsLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-svh">
      <header className="mx-auto flex max-w-[76rem] items-center justify-between gap-3 px-4 py-5 sm:px-6">
        <Link href="/docs" className="flex items-center gap-2.5 font-semibold">
          <Image src="/logo-128.png" alt="" width={28} height={28} unoptimized priority />
          OpenStrm 帮助
        </Link>
        <span className="flex items-center gap-2">
          <ThemeToggle />
          <Link href="/home" className="text-sm text-muted-foreground hover:text-foreground">
            回管理界面
          </Link>
        </span>
      </header>
      <div className="mx-auto max-w-[76rem] px-4 pt-2 pb-20 sm:px-6 lg:grid lg:grid-cols-[12rem_minmax(0,1fr)] lg:gap-x-12">
        <DocsNav />
        <main className="min-w-0">{children}</main>
      </div>
    </div>
  );
}
