/** 和后端 services/emby/api.ts 的 sameEmbyServer 一个口径：末尾斜杠、主机名大小写、写没写默认端口不算不同 */
function serverOf(url: string): string {
  const base = url.trim().replace(/\/+$/, "");
  return URL.canParse(base) ? new URL(base).href.replace(/\/+$/, "") : base;
}

/**
 * 保存时存着的 Emby Key 会不会被清掉：地址换了（moved）、清空了（cleared），而 Key 还是存着的那份掩码。
 * 后端不把存着的 Key 发给没确认过的新地址，要在保存之前说一声，不然刷新媒体库、入库通知会悄悄停掉
 */
export function embyKeyDropped(
  saved: { url?: string; apiKey?: string } | undefined,
  now: { url?: string; apiKey?: string },
): "moved" | "cleared" | null {
  if (!saved?.apiKey || now.apiKey !== saved.apiKey) return null;
  const server = serverOf(now.url ?? "");
  if (server === "") return serverOf(saved.url ?? "") === "" ? null : "cleared";
  return server === serverOf(saved.url ?? "") ? null : "moved";
}
