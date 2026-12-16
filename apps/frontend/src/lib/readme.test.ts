import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { README_ANCHORS, readmeUrl } from "./readme";

const readme = fs.readFileSync(new URL("../../../../Readme.md", import.meta.url), "utf8");

/** GitHub 给标题生成锚点的规则：小写，去掉字母、数字、下划线、连字符、空格以外的字符，空格换成连字符；重名的后面加 -1、-2 */
function anchorsOf(markdown: string): Set<string> {
  const seen = new Map<string, number>();
  const out = new Set<string>();
  let fenced = false;
  for (const line of markdown.split("\n")) {
    if (line.startsWith("```")) fenced = !fenced;
    const heading = fenced ? null : /^#{1,6}\s+(.*?)\s*$/.exec(line);
    if (!heading) continue;
    const slug = heading[1]!.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "").replace(/ /g, "-");
    const n = seen.get(slug) ?? 0;
    seen.set(slug, n + 1);
    out.add(n === 0 ? slug : `${slug}-${n}`);
  }
  return out;
}

test("界面里指到的每一节，Readme.md 里都还在", () => {
  const anchors = anchorsOf(readme);
  for (const [section, anchor] of Object.entries(README_ANCHORS)) assert.ok(anchors.has(anchor), `${section}：Readme.md 里没有 #${anchor}`);
});

test("链接跟着装的版本走；自己构建的没有 tag，指到 main", () => {
  assert.match(readmeUrl("env", "2.31.0"), /\/blob\/v2\.31\.0\/Readme\.md#/);
  assert.match(readmeUrl("env", "2.31.0-rc.1"), /\/blob\/v2\.31\.0-rc\.1\//);
  for (const v of ["dev", ""]) assert.match(readmeUrl("env", v), /\/blob\/main\//);
  assert.equal(decodeURIComponent(new URL(readmeUrl("env", "dev")).hash), "#环境变量");
});
