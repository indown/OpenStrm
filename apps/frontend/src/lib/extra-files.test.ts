/**
 * 任务「本地多余文件」三档的换算，和后端 lib/extra-files-mode.ts 同一套规则。
 *
 *   pnpm --filter @openstrm/frontend test
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { extraFilesModeOf, missingMetaExts } from "./extra-files";
import { supportsMetaSync } from "./drive";

test("extraFilesModeOf：新字段优先；老任务 removeExtraFiles 为真算删除，其余算忽略", () => {
  assert.equal(extraFilesModeOf({ extraFilesMode: "sync", removeExtraFiles: true }), "sync");
  assert.equal(extraFilesModeOf({ removeExtraFiles: true }), "delete");
  assert.equal(extraFilesModeOf({ removeExtraFiles: false }), "ignore");
  assert.equal(extraFilesModeOf(undefined), "ignore");
});

test("missingMetaExts：老用户默认名单缺 .jpeg / .webp / .ssa / .sup，大小写不论", () => {
  assert.deepEqual(missingMetaExts([".srt", ".ass", ".sub", ".nfo", ".jpg", ".png"]), [".jpeg", ".webp", ".ssa", ".sup"]);
  assert.deepEqual(missingMetaExts([".NFO", ".jpg", ".jpeg", ".png", ".webp", ".srt", ".ass", ".ssa", ".sub", ".sup"]), []);
  assert.equal(missingMetaExts(undefined).length, 10);
});

test("supportsMetaSync：这一版只有 115", () => {
  assert.equal(supportsMetaSync("115"), true);
  for (const kind of ["quark", "openlist", "cd2", "", undefined]) assert.equal(supportsMetaSync(kind), false);
});
