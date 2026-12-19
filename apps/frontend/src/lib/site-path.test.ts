import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { hashId, loginUrl, sitePath } from "./site-path";

test("地址栏里带来的回跳路径只认站内的", () => {
  for (const good of ["/settings#emby", "/home?edit=1", "/"]) assert.equal(sitePath(good), good);
  for (const bad of [null, "", "home", "//evil.example", "/\\evil.example", "https://evil.example", "javascript:alert(1)"]) assert.equal(sitePath(bad), null, String(bad));
  // 制表符、换行浏览器会先去掉，剩下的就是 //evil.example；/.// 归一化之后也是它
  for (const bad of ["/\t/evil.example", "/\n/evil.example", "/\r\n/evil.example", "\t//evil.example", "/.//evil.example", "/a/..//evil.example"]) assert.equal(sitePath(bad), null, JSON.stringify(bad));
  // 给出去的路径再拿去解析一遍，去的还是本站
  for (const good of ["/library?q=沙丘&y=2021", "/docs/emby#播不了怎么查", "/log?id=a/b//c"]) {
    const path = sitePath(good);
    assert.ok(path, good);
    assert.equal(new URL(path, "http://nas:3000").href, new URL(good, "http://nas:3000").href);
  }
});

test("地址栏的锚点解成元素 id：编码写坏的按原样，不抛错", () => {
  assert.equal(hashId("#%E5%8D%87%E7%BA%A7"), "升级");
  assert.equal(hashId("#升级"), "升级");
  assert.equal(hashId("#emby"), "emby");
  for (const none of ["", "#"]) assert.equal(hashId(none), "", JSON.stringify(none));
  // 别人给的链接里编码断了一半（#%E4）：解不开，当成找不到这一节，页面照常出来
  for (const broken of ["#%", "#%E4", "#%E5%8D%87%E7%BA"]) assert.equal(hashId(broken), broken.slice(1), broken);
});

test("去登录页时记下现在这一页，连锚点一起；登录页认得回来", () => {
  const at = (pathname: string, search = "", hash = ""): string => loginUrl({ pathname, search, hash });
  const back = (url: string): string | null => sitePath(new URLSearchParams(url.split("?")[1]).get("next"));
  // 首页跳过去没意义，不带
  for (const hash of ["", "#x"]) assert.equal(at("/", "", hash), "/login");
  assert.equal(at("/home", "?edit=1"), "/login?next=%2Fhome%3Fedit%3D1");
  assert.equal(back(at("/home", "?edit=1")), "/home?edit=1");
  // 帮助文档的链接多半指到某一节：锚点是中文的，地址栏里是编码过的，回来还是它
  const hash = `#${encodeURIComponent("播不了怎么查")}`;
  assert.equal(back(at("/docs/emby", "", hash)), `/docs/emby${hash}`);
  assert.equal(hashId(new URL(back(at("/docs/emby", "", hash))!, "http://nas:3000").hash), "播不了怎么查");
  assert.equal(back(at("/settings", "?tab=1", "#emby")), "/settings?tab=1#emby");
  // 编码写坏的锚点不带回来：登录页拿它去跳转，Next 的路由解不开会整页报错。页面还是那一页
  assert.equal(back(at("/docs/agent", "", "#%E4")), "/docs/agent");
  assert.equal(back(at("/settings", "?tab=1", "#%")), "/settings?tab=1");
});

test("回跳路径里编码写坏的锚点丢掉，别的照旧", () => {
  for (const [raw, want] of [
    ["/docs/agent#%E4", "/docs/agent"],
    ["/home?edit=1#%", "/home?edit=1"],
    ["/docs/emby#%E5%8D%87%E7%BA", "/docs/emby"],
    ["/docs/emby#%E5%8D%87%E7%BA%A7", "/docs/emby#%E5%8D%87%E7%BA%A7"],
    ["/settings#emby", "/settings#emby"],
  ] as const) {
    assert.equal(sitePath(raw), want, raw);
  }
});

test("页内锚点一律用 Link：普通的 <a href=\"#…\"> 点过以后去别的页面再后退，地址回来了、页面不跟着换", () => {
  // 浏览器自己跳锚点新开的那条历史不带路由的状态，Next 的路由从别的页面退回这一条时不认（它只管自己记的历史）
  const src = new URL("../", import.meta.url);
  const files = (fs.readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith(".tsx"));
  assert.ok(files.length > 100, `只找到 ${files.length} 个页面源文件`);
  const plainHashAnchor = /<a\b[^<]*?\bhref=\{?[`"']#/;
  assert.match('<a\n  href={`#${s.id}`}\n>', plainHashAnchor, "这条规则得认得出折了行的写法");
  for (const f of files) {
    assert.doesNotMatch(fs.readFileSync(new URL(f.split(/[\\/]/).map(encodeURIComponent).join("/"), src), "utf8"), plainHashAnchor, `${f} 里有普通的页内锚点`);
  }
});
