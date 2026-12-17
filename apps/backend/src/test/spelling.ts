/**
 * 同一个名字的两种 Unicode 写法（issue #14）。一律现算，不在源码里写字面的：编辑器和 git 在 macOS 上可能把它换成另一种，
 * 看不出来，用例却变成了自己和自己比。
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { __test_forceNameRules } from "../services/strm/local-names.js";

/** 合成的一个字符 */
export const NFC = "TÁR".normalize("NFC");
/** 字母加符号 */
export const NFD = NFC.normalize("NFD");

/** 跑测试的这块盘把两种写法当成同一个名字吗：macOS 是，Linux 不是 */
export const diskFolds: boolean = (() => {
  const probe = mkdtempSync(path.join(process.env.DATA_DIR ?? tmpdir(), "spelling-"));
  try {
    writeFileSync(path.join(probe, NFC), "");
    return existsSync(path.join(probe, NFD));
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

/**
 * 当盘不分大小写、不分 Unicode 写法来跑。macOS 上本来就是；Linux 上让代码以为是——它开本地文件用的都是本地的名字，
 * 不指望盘自己认，所以照样跑得通，CI 上也验得到。用例里看本地文件也要用本地的名字
 */
export async function onFoldingDisk(fn: () => Promise<void>): Promise<void> {
  __test_forceNameRules({ anyCase: true, anySpelling: true });
  try {
    await fn();
  } finally {
    __test_forceNameRules(null);
  }
}
