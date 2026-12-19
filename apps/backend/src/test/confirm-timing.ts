/** 当面确认按时间认是不是人点的（services/agent/confirm.ts）：测试里不真的等那几秒 */
import type { TestContext } from "node:test";
import { CONFIRM_TIMING } from "../services/agent/confirm.js";

function during(t: TestContext, patch: Partial<typeof CONFIRM_TIMING>): void {
  const usual = { ...CONFIRM_TIMING };
  Object.assign(CONFIRM_TIMING, patch);
  t.after(() => void Object.assign(CONFIRM_TIMING, usual));
}

/** 这条用例里的「不同意」是人看过确认框点的，不是客户端抢着替他回的 */
export const personAnswers = (t: TestContext): void => during(t, { unseen: 0 });

/** 从这里起，再来的调用算用户在对话里回过话了 */
export const userReplied = (t: TestContext): void => during(t, { reply: 0 });
