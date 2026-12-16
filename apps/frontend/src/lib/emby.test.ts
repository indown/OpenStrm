import assert from "node:assert/strict";
import { test } from "node:test";
import { embyKeyDropped } from "./emby";

const saved = { url: "http://emby:8096", apiKey: "••••5678" };

test("改了 Emby 地址、Key 还是存着的掩码：保存时会清掉，先说一声；重新填了就不用说", () => {
  assert.equal(embyKeyDropped(saved, { url: "http://new:8096", apiKey: saved.apiKey }), "moved");
  assert.equal(embyKeyDropped(saved, { url: "http://emby:8097", apiKey: saved.apiKey }), "moved");
  assert.equal(embyKeyDropped(saved, { url: " ", apiKey: saved.apiKey }), "cleared");
  assert.equal(embyKeyDropped(saved, { url: "http://new:8096", apiKey: "typed" }), null);
});

test("还是同一台的不说：没改、末尾斜杠、主机名大小写、写没写默认端口", () => {
  for (const url of ["http://emby:8096", "http://emby:8096/", " http://EMBY:8096 "]) assert.equal(embyKeyDropped(saved, { url, apiKey: saved.apiKey }), null, url);
  assert.equal(embyKeyDropped({ ...saved, url: "http://emby" }, { url: "http://emby:80", apiKey: saved.apiKey }), null);
});

test("本来就没存过 Key 的没什么可丢的", () => {
  assert.equal(embyKeyDropped({ url: "http://emby:8096", apiKey: "" }, { url: "http://new:8096", apiKey: "" }), null);
  assert.equal(embyKeyDropped(undefined, { url: "http://new:8096", apiKey: "" }), null);
});
