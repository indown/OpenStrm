/** 只用来算相对地址，不会真去打开 */
const HERE = "http://here.invalid";

/** 编码写坏的锚点（#%E4）不要：拿它去站内跳转，Next 的路由解不开会直接抛错，整页变成「Application error」 */
function soundHash(hash: string): string {
  try {
    decodeURIComponent(hash);
    return hash;
  } catch {
    return "";
  }
}

/**
 * 地址栏参数里带来的回跳路径：只认站内的。会去哪不能只看字面：制表符、换行浏览器会先去掉，反斜杠当斜杠，
 * 「/<Tab>/evil.example」就成了 //evil.example，也就是别的网站。按浏览器的规矩算一遍，还在本站的才要
 */
export function sitePath(raw: string | null): string | null {
  if (!raw?.startsWith("/") || !URL.canParse(raw, HERE)) return null;
  const { origin, pathname, search, hash } = new URL(raw, HERE);
  // /.//evil.example 还在本站，可它的 pathname 是 //evil.example，给出去再用就不是了
  return origin === HERE && !pathname.startsWith("//") ? pathname + search + soundHash(hash) : null;
}

/**
 * 地址栏的 #锚点 指的元素 id。锚点是中文的，地址栏里是编码过的。
 * 编码写坏的（#%E4）解不开：按原样给，当成找不到这一节，别抛错把整页换成报错
 */
export function hashId(hash: string): string {
  const raw = hash.replace(/^#/, "");
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** 现在这一页的站内路径，带着参数 */
export const herePath = (): string => window.location.pathname + window.location.search;

/**
 * 登录页，登录完回到现在这一页，连 #锚点 一起：帮助文档的链接多半指到某一节，丢了就落在页首。
 * 首页跳过去没意义，不带
 */
export function loginUrl(here: Pick<Location, "pathname" | "search" | "hash"> = window.location): string {
  const path = here.pathname + here.search;
  return path && path !== "/" ? `/login?next=${encodeURIComponent(path + here.hash)}` : "/login";
}
