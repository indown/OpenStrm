/**
 *   pnpm test:file src/services/cloud-115/share.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Cloud115ApiError, ShareBusyError } from "./client.js";
import { ShareApiError, checkShareResponse, shareExpiresAtOf, shareExtractPayload, shareForbiddenOf, uniqueFileIds } from "./share.js";

test("同一个 id 只留一次、顺序不变、空的丢掉：弹框重复勾选或 API 重复传 id 都不该让 115 复制两份", () => {
  assert.deepEqual(uniqueFileIds(["3", 3, "1", "", " 3 ", "2", "1"]), ["3", "1", "2"]);
  assert.deepEqual(uniqueFileIds(42), [42]);
  assert.deepEqual(uniqueFileIds([]), []);
});

test("分享接口回了不行：分享没了、提取码不对是 ShareApiError；太频繁、繁忙、一句话都没说的是 ShareBusyError（不算分享没了）", () => {
  const thrown = (resp: { state?: boolean; errno?: number; error?: string }) => {
    try {
      checkShareResponse(resp);
    } catch (err) {
      return err;
    }
    return null;
  };
  for (const error of ["分享已取消", "链接已过期", "访问码错误", "请输入访问码", "分享者用户封禁链接查看受限", "登录超时，请重新登录"]) {
    const err = thrown({ state: false, errno: 4100010, error });
    assert.ok(err instanceof ShareApiError, error);
    assert.equal((err as ShareApiError).message, error);
  }
  for (const error of ["操作过于频繁，请稍后再试", "请求过于频繁", "系统繁忙，请稍后再试", "服务器开小差了", "Too many requests"]) {
    const err = thrown({ state: false, errno: 911, error });
    assert.ok(err instanceof ShareBusyError, error);
    assert.ok(err instanceof Cloud115ApiError, "照样是 115 的业务错误：登录失效、风控还能按文案认");
    assert.ok(!(err instanceof ShareApiError));
  }
  const silent = thrown({ state: false, errno: 4100001 });
  assert.ok(silent instanceof ShareBusyError);
  assert.match((silent as Error).message, /没说原因（errno 4100001）/);
  assert.ok(thrown({ state: false, error: "  " }) instanceof ShareBusyError);
  assert.equal(thrown({ state: true, errno: 0 }), null);
});

test("解析分享码：裸码、码-提取码、码?password=提取码（不分大小写）；链接里的提取码到片段、标点为止", () => {
  assert.deepEqual(shareExtractPayload("swzjt593ztd?password=v421"), { share_code: "swzjt593ztd", receive_code: "v421" });
  assert.deepEqual(shareExtractPayload("SWZJT593ZTD?Password=V421"), { share_code: "SWZJT593ZTD", receive_code: "V421" });
  assert.deepEqual(shareExtractPayload("swzjt593ztd-v421"), { share_code: "swzjt593ztd", receive_code: "v421" });
  assert.deepEqual(shareExtractPayload("swzjt593ztd"), { share_code: "swzjt593ztd", receive_code: "" });
  assert.deepEqual(shareExtractPayload("/s/swzjt593ztd?password=v421"), { share_code: "swzjt593ztd", receive_code: "v421" });
  assert.deepEqual(shareExtractPayload("/s/swzjt593ztd-v421"), { share_code: "swzjt593ztd", receive_code: "v421" });
  assert.deepEqual(shareExtractPayload("https://115.com/s/swzjt593ztd-v421"), { share_code: "swzjt593ztd", receive_code: "v421" });
  assert.deepEqual(shareExtractPayload("https://115.com/s/swzjt593ztd-v421?password=zz11"), { share_code: "swzjt593ztd", receive_code: "zz11" });
  assert.deepEqual(shareExtractPayload("https://115cdn.com/s/swhk9bx3wwq?password=sff1#"), { share_code: "swhk9bx3wwq", receive_code: "sff1" });
  assert.deepEqual(shareExtractPayload("https://115.com/s/swhk9bx3wwq?password=sff1）"), { share_code: "swhk9bx3wwq", receive_code: "sff1" });
  assert.throws(() => shareExtractPayload("沙丘2"));
});

test("过了有效期的分享照样列得出来，只是响应里写着存不了了：认 forbid_reason 和 share_state 7；有效期给了就读出来", () => {
  // 真机（2026-11-29）一条 15 天有效期、已经过期的分享：snap 回 state=true、照常给列表，转存才回 errno 4100018「链接已过期」
  const expired = { share_state: 7, shareinfo: { snap_id: "315154136", share_state: 7, forbid_reason: "链接已过期", create_time: 1789184375, expire_time: 1790480375, share_duration: 15 } };
  assert.equal(shareForbiddenOf(expired), "链接已过期");
  assert.equal(shareExpiresAtOf(expired), 1790480375_000);
  // 长期有效的
  const alive = { share_state: 1, shareinfo: { share_state: 1, forbid_reason: "", create_time: 1729322675, expire_time: -1, share_duration: -1 } };
  assert.equal(shareForbiddenOf(alive), undefined);
  assert.equal(shareExpiresAtOf(alive), undefined);
  // 只有状态码、没写原因的也认；别的状态码不猜
  assert.equal(shareForbiddenOf({ shareinfo: { share_state: 7 } }), "链接已过期");
  assert.equal(shareForbiddenOf({ share_state: "7", shareinfo: {} }), "链接已过期");
  assert.equal(shareForbiddenOf({ shareinfo: { share_state: 4 } }), undefined);
  // 写了原因的照原话给，不管状态码是几
  assert.equal(shareForbiddenOf({ shareinfo: { share_state: 4, forbid_reason: " 分享已被取消 " } }), "分享已被取消");
  assert.equal(shareForbiddenOf({}), undefined);
  // 还没到期的：能存，带着到期时间
  const soon = { shareinfo: { share_state: 1, forbid_reason: "", expire_time: "1795600000" } };
  assert.equal(shareForbiddenOf(soon), undefined);
  assert.equal(shareExpiresAtOf(soon), 1795600000_000);
});
