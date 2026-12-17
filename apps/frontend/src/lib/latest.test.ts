import assert from "node:assert/strict";
import { test } from "node:test";
import { latest } from "./latest";

test("连着问几次只认最后一次：先发的后到，不能盖掉新的", () => {
  const turn = latest();
  const slow = turn();
  const quick = turn();
  assert.equal(quick(), true);
  assert.equal(slow(), false);
  turn();
  assert.equal(quick(), false, "又问了一次，上一次的也不要了");
});
