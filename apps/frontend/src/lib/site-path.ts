/** 只用来算相对地址，不会真去打开 */
const HERE = "http://here.invalid";

/**
 * 地址栏参数里带来的回跳路径：只认站内的。会去哪不能只看字面：制表符、换行浏览器会先去掉，反斜杠当斜杠，
 * 「/<Tab>/evil.example」就成了 //evil.example，也就是别的网站。按浏览器的规矩算一遍，还在本站的才要
 */
export function sitePath(raw: string | null): string | null {
  if (!raw?.startsWith("/") || !URL.canParse(raw, HERE)) return null;
  const { origin, pathname, search, hash } = new URL(raw, HERE);
  // /.//evil.example 还在本站，可它的 pathname 是 //evil.example，给出去再用就不是了
  return origin === HERE && !pathname.startsWith("//") ? pathname + search + hash : null;
}

/** 现在这一页的站内路径，带着参数 */
export const herePath = (): string => window.location.pathname + window.location.search;

/** 登录页，登录完回到现在这一页（首页跳过去没意义，不带） */
export function loginUrl(): string {
  const here = herePath();
  return here && here !== "/" ? `/login?next=${encodeURIComponent(here)}` : "/login";
}
