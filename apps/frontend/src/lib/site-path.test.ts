import assert from "node:assert/strict";
import { test } from "node:test";
import { sitePath } from "./site-path";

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
