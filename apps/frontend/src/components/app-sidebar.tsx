"use client";

import Image from "next/image";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { BookOpen, Github } from "lucide-react";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
  useSidebar,
} from "@/components/ui/sidebar";
import { useOrganizeAttentionCount } from "@/hooks/use-organize-attention";
import { useUpdateBadge } from "@/hooks/use-update-badge";
import { useAccountHealth } from "@/components/account-health";
import { NAV_GROUPS, isNavActive } from "@/lib/nav";

// 构建时由 next.config.ts 注入（APP_VERSION 或 package.json 的版本）
const appVersion = process.env.NEXT_PUBLIC_APP_VERSION ?? "";
const REPO_URL = "https://github.com/indown/OpenStrm";
// 侧栏底下那一行只有两百像素出头。正式版的版本号（2.34.0）和「帮助」「GitHub」两个词刚好摆得下；
// rc 的版本号（2.34.0-rc.1）一长，一行放不下，字会被挤成两行。版本号长的时候 GitHub 只留图标
const FOOTER_ROOMY = appVersion.length <= 6;

export function AppSidebar() {
  const pathname = usePathname();
  const { isMobile, setOpenMobile } = useSidebar();
  // 「整理」的角标：要人管的整理（待执行、有失败…）有几个
  const organizeAttention = useOrganizeAttentionCount();
  // 版本号旁边的小点：有新版本才亮（读缓存，不联网）
  const update = useUpdateBadge();
  // 「账户」的角标：登录失效 / 被风控的账号有几个（全站共用的那份账号状态）
  const accountProblems = useAccountHealth().problems.size;
  // 手机上侧栏是抽屉，点了导航得自己收起来，shadcn 不会代劳；桌面上什么都不做
  const closeOnMobile = () => {
    if (isMobile) setOpenMobile(false);
  };
  return (
    // floating：侧栏是离窗口边 8px 浮着的一块玻璃（ui/sidebar.tsx），不是贴边的一条
    <Sidebar collapsible="icon" variant="floating">
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            {/* size=lg 在图标模式下自动缩成 32px 方块，文字随 overflow 隐藏，不用再手写折叠态 */}
            <SidebarMenuButton size="lg" asChild tooltip="OpenStrm">
              <Link href="/home" onClick={closeOnMobile}>
                <Image src="/logo-128.png" alt="OpenStrm" width={32} height={32} className="size-8 shrink-0" />
                <div className="grid flex-1 text-left leading-tight">
                  <span className="truncate text-sm font-semibold">OpenStrm</span>
                  <span className="truncate text-xs text-muted-foreground">Strm 管理平台</span>
                </div>
              </Link>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent>
        {NAV_GROUPS.map((group) => (
          <SidebarGroup key={group.label}>
            <SidebarGroupLabel>{group.label}</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                {group.items.map((item) => (
                  <SidebarMenuItem key={item.url}>
                    <SidebarMenuButton
                      asChild
                      tooltip={item.title}
                      isActive={isNavActive(item, pathname)}
                      // 选中项：中性的半透明底，只有图标上品牌色。玻璃上颜色要省着用，一整行品牌色会把它染花
                      className="data-[active=true]:bg-(--glass-active) data-[active=true]:[&>svg]:text-brand"
                    >
                      <Link href={item.url} onClick={closeOnMobile}>
                        <item.icon />
                        <span>{item.title}</span>
                      </Link>
                    </SidebarMenuButton>
                    {item.url === "/organize" && organizeAttention > 0 && (
                      <SidebarMenuBadge className="bg-brand/15 text-brand">{organizeAttention > 99 ? "99+" : organizeAttention}</SidebarMenuBadge>
                    )}
                    {item.url === "/account" && accountProblems > 0 && (
                      // 悬停、在账户页时 shadcn 默认把角标字色换成侧栏前景色：这里一直保持红色，暗色下才看得出是告警
                      <SidebarMenuBadge
                        className="bg-destructive/15 text-destructive peer-hover/menu-button:text-destructive peer-data-[active=true]/menu-button:text-destructive"
                        aria-label={`${accountProblems} 个账号登录失效或被风控`}
                      >
                        {accountProblems}
                      </SidebarMenuBadge>
                    )}
                  </SidebarMenuItem>
                ))}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        ))}
      </SidebarContent>
      <SidebarFooter>
        <div className="flex items-center justify-between gap-2 px-2 py-1 text-xs text-muted-foreground group-data-[collapsible=icon]:flex-col group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0">
          <span className="flex items-center gap-3 group-data-[collapsible=icon]:flex-col">
            <Link href="/docs" onClick={closeOnMobile} className="inline-flex items-center gap-1.5 whitespace-nowrap hover:text-foreground" title="帮助">
              <BookOpen className="size-4" />
              <span className="group-data-[collapsible=icon]:hidden">帮助</span>
            </Link>
            <a
              href={REPO_URL}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 whitespace-nowrap hover:text-foreground"
              title="GitHub"
              aria-label="GitHub"
            >
              <Github className="size-4" />
              {FOOTER_ROOMY && <span className="group-data-[collapsible=icon]:hidden">GitHub</span>}
            </a>
          </span>
          {appVersion &&
            (update.outdated ? (
              // 有新版本：版本号变成能点的，进设置页的「更新」一节看说明
              <Link
                href="/settings#update"
                onClick={closeOnMobile}
                title={`有新版本 v${update.latest}`}
                className="flex shrink-0 items-center gap-1 rounded-full bg-accent px-2 py-0.5 font-mono text-xs whitespace-nowrap tabular-nums hover:bg-(--glass-active) group-data-[collapsible=icon]:hidden"
              >
                v{appVersion}
                <span role="img" className="size-1.5 rounded-full bg-brand" aria-label="有新版本" />
              </Link>
            ) : (
              <span className="shrink-0 rounded-full bg-accent px-2 py-0.5 font-mono text-xs whitespace-nowrap tabular-nums group-data-[collapsible=icon]:hidden">v{appVersion}</span>
            ))}
        </div>
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  );
}
