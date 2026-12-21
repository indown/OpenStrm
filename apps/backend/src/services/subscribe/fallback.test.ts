/**
 * 首选网盘找不到时换一家：换不换、候选怎么排、等多久的说法（fallback.ts），给人看的那几句（describe.ts）。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/services/subscribe/fallback.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { SubscribePrepare } from "@openstrm/shared";
import { fallbackPreviewText, fallbackStatusText, FALLBACK_OFF_TEXT } from "./describe.js";
import { fallbackLast, fallbackOffOf, hoursText, type FallbackFacts } from "./fallback.js";

const facts = (over: Partial<FallbackFacts> = {}): FallbackFacts => ({ enabled: true, continuesFollow: false, configured: true, usable: true, sameKind: false, ...over });

test("换不换：能换的是 null；不换的原因按 off → follow → unset → gone → same 的先后给", () => {
  assert.equal(fallbackOffOf(facts()), null);
  assert.equal(fallbackOffOf(facts({ enabled: false })), "off");
  assert.equal(fallbackOffOf(facts({ continuesFollow: true })), "follow");
  assert.equal(fallbackOffOf(facts({ configured: false, usable: false })), "unset");
  assert.equal(fallbackOffOf(facts({ usable: false })), "gone");
  assert.equal(fallbackOffOf(facts({ sameKind: true })), "same");
  // 人自己关了的，不管设置里配没配、续不续追更都说「关了」；续追更的不管配没配都说续追更
  assert.equal(fallbackOffOf(facts({ enabled: false, continuesFollow: true, configured: false })), "off");
  assert.equal(fallbackOffOf(facts({ continuesFollow: true, configured: false })), "follow");
  assert.equal(fallbackOffOf(facts({ usable: false, sameKind: true })), "gone");
  for (const k of ["off", "follow", "unset", "gone", "same"] as const) assert.ok(FALLBACK_OFF_TEXT[k]);
});

test("候选存的先后：首选那家的在前，同一家的保持原来的先后（新找到的在前）", () => {
  const fb = { taskId: "tq", subPath: "", kind: "quark" as const };
  const list = [
    { code: "q-new", fallback: fb },
    { code: "p-new" },
    { code: "q-old", fallback: fb },
    { code: "p-old" },
  ];
  assert.deepEqual(
    [...list].sort(fallbackLast).map((c) => c.code),
    ["p-new", "p-old", "q-new", "q-old"],
  );
});

test("等多久的说法：整天的说天，不然说小时", () => {
  assert.equal(hoursText(24), "1 天");
  assert.equal(hoursText(72), "3 天");
  assert.equal(hoursText(6), "6 小时");
  assert.equal(hoursText(36), "36 小时");
  assert.equal(hoursText(0), "0 小时");
});

test("订之前说「找不到时」：能换的说等多久、换哪家、存进哪；同一家、续追更的不说；配的任务用不了的说原因", () => {
  const fb: NonNullable<SubscribePrepare["fallback"]> = { taskId: "tq", kind: "quark", originPath: "qm", subPath: "", afterHours: 24 };
  const path = "qm/沙丘2 (2024)";
  assert.equal(fallbackPreviewText(fb, "115", false, path), "115 网盘上找不到时：上线 1 天后还没有能存的，也去夸克网盘找，存进 qm/沙丘2 (2024)");
  assert.equal(fallbackPreviewText({ ...fb, afterHours: 0 }, "115", false, path), "115 网盘上找不到时：也去夸克网盘找，存进 qm/沙丘2 (2024)");
  assert.equal(fallbackPreviewText(fb, "quark", false, path), "", "备用和选的任务同一家：不换");
  assert.equal(fallbackPreviewText(fb, "115", true, path), "", "续追更的不换");
  assert.equal(fallbackPreviewText(null, "115", false, path), "", "没配不说");
  assert.match(fallbackPreviewText({ ...fb, kind: null, problem: "任务不存在：tq" }, "115", false, path), /备用任务用不了：任务不存在/);
  // 那边已经在追的：找到了会先问，说清再存会怎样；不换的时候不提
  assert.match(fallbackPreviewText(fb, "115", false, path, ["繁花夸克"]), /存进 qm\/沙丘2 \(2024\)。这部剧在备用的夸克网盘已经在追（「繁花夸克」），再存会另建一条追更，同样的集可能存两份，找到了会先问$/);
  assert.equal(fallbackPreviewText(fb, "quark", false, path, ["繁花夸克"]), "");
});

test("已有的订阅说「找不到时」：还没轮到的说几时起，轮到了的说也在找", () => {
  const opensAt = new Date(2026, 11, 22, 0, 0).getTime();
  const plan = { kind: "quark" as const, taskId: "tq", path: "qm/沙丘2 (2024)", opensAt };
  assert.equal(fallbackStatusText(plan, opensAt - 1), "2026-12-22 00:00 起也找夸克网盘，存进 qm/沙丘2 (2024)");
  assert.equal(fallbackStatusText(plan, opensAt), "也在找夸克网盘，存进 qm/沙丘2 (2024)");
});
