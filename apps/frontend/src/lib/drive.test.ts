import assert from "node:assert/strict";
import { test } from "node:test";
import { effective302, taskAccountType } from "./drive";

test("新建的 115 任务没动过开关就是开；动过的听用户的", () => {
  assert.equal(effective302("115", undefined, true), true);
  assert.equal(effective302("115", false, true), false);
  assert.equal(effective302("115", true, true), true);
});

test("老任务按存着的来：以前没开的，编辑一下不能被悄悄打开", () => {
  assert.equal(effective302("115", undefined, false), false);
  assert.equal(effective302("115", false, false), false);
  assert.equal(effective302("115", true, false), true);
});

test("别的网盘给不了直链，一律关：先选 115 打开了又换成夸克的，不能带过去", () => {
  for (const kind of ["quark", "openlist", "cd2", "", undefined]) {
    for (const value of [true, false, undefined]) assert.equal(effective302(kind, value, true), false, `${kind} ${value}`);
  }
});

test("任务的账号是哪种网盘：先看账号列表；列表里没有了（账号删了、列表没读出来）按任务自己记着的", () => {
  const accounts = [{ name: "主号", accountType: "115" }, { name: "夸克号", accountType: "quark" }];
  const task = { account: "删掉的", accountType: "115" };
  assert.equal(taskAccountType(accounts, "夸克号", task), "quark");
  // 删掉 115 准备重新添加，这期间改一下定时：302 和前缀里的账号名不能被当成别的网盘存没了
  assert.equal(taskAccountType(accounts, "删掉的", task), "115");
  assert.equal(taskAccountType([], "删掉的", task), "115");
  // 同名的账号换了类型重新加的，以现在的为准
  assert.equal(taskAccountType([{ name: "删掉的", accountType: "quark" }], "删掉的", task), "quark");
  assert.equal(taskAccountType(accounts, "没听过的", task), "");
  assert.equal(taskAccountType(accounts, "", undefined), "");
});
