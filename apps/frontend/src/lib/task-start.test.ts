/**
 * 点「开始」后的那句提示。
 *
 *   pnpm --filter @openstrm/frontend test
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { describeStart } from "./task-start";

test("describeStart：有要处理的文件说个数；双向同步排了上传的补一句在后台传", () => {
  assert.equal(describeStart({ message: "started", total: 3 }), "开始处理 3 个文件");
  assert.equal(describeStart({ message: "started", total: 3, metaUploads: 45 }), "开始处理 3 个文件，45 个元数据在后台往网盘传");
});

test("describeStart：没有要下载的、只排了上传，别说「没有需要处理的文件」", () => {
  assert.equal(describeStart({ message: "no files to download" }), "本地已是最新，没有需要处理的文件");
  assert.equal(describeStart({ message: "no files to download", metaUploads: 20 }), "本地已是最新，20 个元数据在后台往网盘传");
  assert.equal(describeStart({ message: "no files to download", metaUploads: 0 }), "本地已是最新，没有需要处理的文件");
});
