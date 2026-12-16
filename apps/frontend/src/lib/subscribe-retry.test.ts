import assert from "node:assert/strict";
import { test } from "node:test";
import type { SubscriptionSummary } from "@openstrm/shared";
import { retryFailing, retryOutcome, type RetryResult } from "./subscribe-retry";

const sub = (id: string, lastError = "连不上", over: Partial<SubscriptionSummary> = {}) =>
  ({ id, mediaType: "movie", title: id, season: 0, enabled: true, status: "error", errorStreak: 1, lastError, phase: "warm", pending: [], ...over }) as unknown as SubscriptionSummary;
const ok = (id: string, over: Partial<SubscriptionSummary> = {}) => sub(id, "", { status: "idle", errorStreak: 0, ...over });

/** 每一部找完是什么样；字符串是还在出错，Error 是接口报错，null 是后台循环正在找它 */
async function run(ids: string[], after: Record<string, SubscriptionSummary | string | Error | null>, now: Record<string, SubscriptionSummary | undefined> = {}) {
  const asked: string[] = [];
  const progress: number[] = [];
  const result = await retryFailing(ids.map((id) => sub(id)), {
    latest: (id) => (id in now ? now[id] : sub(id)),
    find: async (s) => {
      asked.push(s.id);
      const r = after[s.id];
      if (r instanceof Error) throw r;
      return typeof r === "string" ? sub(s.id, r) : (r ?? null);
    },
    describe: (err) => (err as Error).message,
    onProgress: (at) => progress.push(at),
  });
  return { asked, progress, result };
}
const say = (r: RetryResult) => retryOutcome(r);

test("还是同一个错：试到第一部就停，后面的不去等超时", async () => {
  const { asked, result } = await run(["a", "b", "c"], { a: "连不上" });
  assert.deepEqual(asked, ["a"]);
  assert.deepEqual(say(result), { tone: "error", text: "「a」还是没找成：连不上。剩下 2 部先不找了" });
});

test("共同的毛病好了、只有其中一部自己没成：接着往下找，最后一起说（评审：原来在这里就停了，前面入库的也不提）", async () => {
  const { asked, progress, result } = await run(["a", "b", "c", "d"], { a: ok("a", { status: "done" }), b: ok("b", { status: "done" }), c: "转存没成：空间不够", d: ok("d", { pending: [{}] as never }) });
  assert.deepEqual(asked, ["a", "b", "c", "d"]);
  assert.deepEqual(progress, [1, 2, 3, 4]);
  assert.deepEqual(say(result), { tone: "success", text: "4 部都重新找过了：2 部入库了，1 部找到了、等你确认，1 部换了别的原因没找成" });
});

test("换了个新的错、连着两部都是它：也是共同的毛病，停；前面入库的照样说", async () => {
  const { asked, result } = await run(["a", "b", "c", "d"], { a: ok("a", { status: "done" }), b: "PanSou 限流了", c: "PanSou 限流了" });
  assert.deepEqual(asked, ["a", "b", "c"]);
  assert.deepEqual(say(result), { tone: "error", text: "1 部入库了；「c」还是没找成：PanSou 限流了。剩下 1 部先不找了" });
});

test("后台循环已经替它找过的、删了的、正在找的跳过；一部都没真去找就什么都不说", async () => {
  const { asked, result } = await run(["a", "b", "c", "d"], { c: null, d: ok("d") }, { a: ok("a"), b: undefined });
  assert.deepEqual(asked, ["c", "d"]);
  assert.equal(result.tried, 1, "正在找的不算");
  assert.deepEqual(say(result), { tone: "info", text: "4 部都重新找过了，这次没找到合格的" });
  assert.equal((await run(["a"], {}, { a: sub("a", "连不上", { status: "checking" }) })).result.tried, 0);
});

test("接口报错（后端重启、断网）：停下，说是哪一部、什么错", async () => {
  const { asked, result } = await run(["a", "b"], { a: new Error("网关返回 502，后端可能正在重启") });
  assert.deepEqual(asked, ["a"]);
  assert.deepEqual(say(result), { tone: "error", text: "「a」还是没找成：网关返回 502，后端可能正在重启。剩下 1 部先不找了" });
});

test("只有一部：不说「都」「剩下」", async () => {
  assert.deepEqual(say((await run(["a"], { a: "别的错" })).result), { tone: "error", text: "「a」还是没找成：别的错" });
  assert.deepEqual(say((await run(["a"], { a: ok("a", { status: "done" }) })).result), { tone: "success", text: "「a」重新找过了：入库了" });
  assert.deepEqual(say((await run(["a"], { a: ok("a", { pending: [{}] as never }) })).result), { tone: "success", text: "「a」重新找过了：找到了、等你确认" });
  assert.deepEqual(say((await run(["a"], { a: ok("a") })).result), { tone: "info", text: "「a」重新找过了，这次没找到合格的" });
});
