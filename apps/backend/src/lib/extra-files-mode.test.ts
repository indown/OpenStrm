/**
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/lib/extra-files-mode.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { extraFilesModeOf, extraFilesPatch } from "./extra-files-mode.js";

test("extraFilesModeOf：新字段优先；老数据 removeExtraFiles 为真算删除，其余算忽略", () => {
  assert.equal(extraFilesModeOf({ extraFilesMode: "sync", removeExtraFiles: false }), "sync");
  assert.equal(extraFilesModeOf({ removeExtraFiles: true }), "delete");
  assert.equal(extraFilesModeOf({ removeExtraFiles: false }), "ignore");
  assert.equal(extraFilesModeOf({}), "ignore");
  assert.equal(extraFilesModeOf(null), "ignore");
  // 手改过的库里认不得的值：退回老字段
  assert.equal(extraFilesModeOf({ extraFilesMode: "bogus" as never, removeExtraFiles: true }), "delete");
});

test("extraFilesPatch：给了档位，老字段跟着写", () => {
  assert.deepEqual(extraFilesPatch(null, { extraFilesMode: "sync" }), { extraFilesMode: "sync", removeExtraFiles: true });
  assert.deepEqual(extraFilesPatch({ removeExtraFiles: true }, { extraFilesMode: "ignore" }), { extraFilesMode: "ignore", removeExtraFiles: false });
  assert.deepEqual(extraFilesPatch(null, { extraFilesMode: "delete" }), { extraFilesMode: "delete", removeExtraFiles: true });
});

test("extraFilesPatch：只给老字段时，对得上现在的档位就不动——旧页面存一下别的设置不会把双向同步改成删除", () => {
  const sync = { extraFilesMode: "sync" as const, removeExtraFiles: true };
  assert.deepEqual(extraFilesPatch(sync, { removeExtraFiles: true }), { extraFilesMode: "sync", removeExtraFiles: true });
  assert.deepEqual(extraFilesPatch(sync, { removeExtraFiles: false }), { extraFilesMode: "ignore", removeExtraFiles: false });
  assert.deepEqual(extraFilesPatch({ removeExtraFiles: false }, { removeExtraFiles: true }), { extraFilesMode: "delete", removeExtraFiles: true });
  assert.deepEqual(extraFilesPatch(null, { removeExtraFiles: true }), { extraFilesMode: "delete", removeExtraFiles: true });
});

test("extraFilesPatch：两个都没给就不写", () => {
  assert.deepEqual(extraFilesPatch({ extraFilesMode: "sync", removeExtraFiles: true }, {}), {});
});
