/**
 * deploy/docker-compose.yml 和代码之间的几处约定：改了一边、忘了另一边，装出来的就接不上。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { embyCandidates } from "../emby/check.js";
import { pansouCandidates } from "../pansou/search.js";

/** 去掉注释的正文 */
const text = fs.readFileSync(new URL("../../../../../deploy/docker-compose.yml", import.meta.url), "utf8").replace(/^\s*#.*\n/gm, "");

function service(name: string): string {
  const block = new RegExp(`^ {2}${name}:\\n((?: {4}.*\\n|\\n)+)`, "m").exec(text)?.[1];
  assert.ok(block, `compose 里没有叫 ${name} 的服务`);
  return block;
}

test("Emby、PanSou 的服务名就是自动查找先试的那个", () => {
  const emby = new URL(embyCandidates()[0]!);
  assert.ok(service(emby.hostname).includes(`:${emby.port}"`));
  service(new URL(pansouCandidates()[0]!).hostname);
});

test("Emby 看到的 /strm 就是 OpenStrm 写 strm 的目录", () => {
  const host = /- (\S+):\/app\/data\b/.exec(service("openstrm"))?.[1];
  assert.ok(host && service("emby").includes(`- ${host}:/strm\n`));
});

test("播放代理、Emby 映射成了几号端口，OpenStrm 也知道", () => {
  const player = /"(\S+):8091"/.exec(service("openstrm"))?.[1];
  const emby = /"(\S+):8096"/.exec(service("emby"))?.[1];
  assert.ok(player && service("openstrm").includes(`- PLAYER_PORT=${player}\n`));
  assert.ok(emby && service("openstrm").includes(`- EMBY_PORT=${emby}\n`));
});

test("不写 .env 也能用：每个变量都有默认值", () => {
  const refs = [...text.matchAll(/\$\{[^}]+\}/g)].map(([ref]) => ref);
  assert.ok(refs.length > 0);
  assert.deepEqual(refs.filter((ref) => !ref.includes(":-")), []);
});
