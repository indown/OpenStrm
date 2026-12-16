"use client";

import { CopyButton } from "./agent-common";

/**
 * 可选服务的 docker compose 片段，收着放在用得上它的那一节里。
 * 直接放在页面上而不是指到 README：要部署它的人多半连不上 GitHub，README 改了片段没了界面也不知道
 */
export function ComposeSnippet({ title, code, children }: { title: string; code: string; children?: React.ReactNode }) {
  return (
    <details className="rounded-lg border bg-muted/30 p-3 text-xs text-muted-foreground">
      <summary className="cursor-pointer text-sm text-foreground">{title}</summary>
      <div className="mt-2 space-y-2">
        <p>合进 OpenStrm 那份 docker-compose.yml（同名的段并在一起），再跑一次 docker compose up -d。</p>
        <div className="relative">
          <div className="absolute top-1 right-1">
            <CopyButton text={code} label={`复制：${title}`} />
          </div>
          <pre className="overflow-x-auto rounded-lg border bg-background p-2 pr-10 font-mono text-xs text-foreground">{code}</pre>
        </div>
        {children}
      </div>
    </details>
  );
}
