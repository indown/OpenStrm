import assert from "node:assert/strict";
import { test } from "node:test";
import { sitePath } from "./site-path";

test("地址栏里带来的回跳路径只认站内的", () => {
  for (const good of ["/settings#emby", "/home?edit=1", "/"]) assert.equal(sitePath(good), good);
  for (const bad of [null, "", "home", "//evil.example", "/\\evil.example", "https://evil.example", "javascript:alert(1)"]) assert.equal(sitePath(bad), null, String(bad));
});
