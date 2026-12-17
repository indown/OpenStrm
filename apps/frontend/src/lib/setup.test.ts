import assert from "node:assert/strict";
import { test } from "node:test";
import type { SetupEmby, SetupEmbyTask, SetupOverview, SetupPlayState, SetupTask } from "@openstrm/shared";
import { checkupFocus, embyAddress, embyPortGuessed, embyStation, embyUnsettled, guessLibraryType, itemPage, libraryStation, loopbackHost, newAccountName, nextStation, playerAddress, presetDirs, proxyAddress, sortDirs, stationsOf as stations, suggestedPrefix, unreadableTasks, wrongDevices } from "./setup";

const task = (over: Partial<SetupTask> = {}): SetupTask => ({
  id: "t1", account: "115", accountType: "115", originPath: "电影", targetPath: "115/电影", strmPrefix: "/115/115", enable302: true, libraryType: "movie", state: "ok", done: 1204, total: 1204, message: "", ownLibrary: false, ...over,
});
const overview = (over: Partial<SetupOverview> = {}): SetupOverview => ({
  guide: "open", firstPlay: null, accounts: [{ name: "115", accountType: "115", url: "", status: "ok", message: "" }], tasks: [task()], emby: { url: "http://nas:8096", hasKey: true }, hostDir: "", playerPort: 8091, embyPort: null, ...over,
});
const emby = (tasks: Array<Partial<SetupEmbyTask>> = [{}], over: Partial<SetupEmby> = {}): SetupEmby => ({
  check: { address: { ok: true, message: "" }, key: { ok: true, message: "" }, server: { name: "客厅 NAS", version: "4.9.3.0" } },
  dir: "/strm", tasks: tasks.map((t) => ({ id: "t1", dir: "/strm/115/电影", library: "电影", mount: "direct", ...t })), mountPoints: [], ...over,
});
const play = (over: Partial<SetupPlayState> = {}): SetupPlayState => ({ proxy: true, last: null, bypass: [], items: 0, sample: null, ...over });

/** 引导的看法；体检的单独传 false */
const stationsOf = (o: SetupOverview, e: SetupEmby | null, p: SetupPlayState | null, guiding = true) => stations(o, e, p, guiding);

test("全新的：从网盘开始，一站一站往后", () => {
  const empty = overview({ accounts: [], tasks: [], emby: { url: "", hasKey: false } });
  assert.equal(nextStation(stationsOf(empty, null, null)), "drive");
  const withAccount = { ...empty, accounts: overview().accounts };
  assert.equal(nextStation(stationsOf(withAccount, null, null)), "library");
  assert.equal(nextStation(stationsOf({ ...withAccount, tasks: [task({ state: "running", done: 3 })] }, null, null)), "emby", "同步还在跑就能去接 Emby");
  assert.equal(nextStation(stationsOf(overview(), emby(), play())), "play");
  const last = { at: 1, client: "Infuse", device: "iPhone", item: "沙丘", direct: true };
  assert.equal(nextStation(stationsOf(overview(), emby(), play({ last }))), null);
  assert.equal(stationsOf(overview({ firstPlay: last }), emby(), play()).play.summary, "Infuse，走直链", "代理重启过，记下的第一次还算数");
});

test("网盘那一站只看有任务用着的账号：存着没用的失效了不算断；任务的账号删了要说", () => {
  const spare = { name: "备用", accountType: "115" as const, url: "", status: "auth" as const, message: "" };
  const main = overview().accounts[0]!;
  assert.deepEqual(stationsOf(overview({ accounts: [main, spare] }), emby(), play()).drive, { state: "ok", summary: "115" });
  assert.equal(stationsOf(overview({ accounts: [spare], tasks: [] }), null, null).drive.state, "broken", "还没建任务时，加的就是它");
  assert.deepEqual(stationsOf(overview({ accounts: [spare] }), emby(), play()).drive, { state: "broken", summary: "任务用的账号「115」不在了" });
});

test("片库目录那一行：同步中报数，失败点名，一大堆任务只列前几个", () => {
  const of = (...tasks: SetupTask[]) => libraryStation(overview({ tasks }), true);
  assert.deepEqual(of(task({ state: "running", done: 43 }), task({ originPath: "剧集", state: "queued", done: 0 })), { state: "ok", summary: "电影、剧集，正在同步，已生成 43 个" });
  assert.deepEqual(of(task(), task({ originPath: "剧集", done: 1 })), { state: "ok", summary: "电影、剧集，1,205 个文件" });
  assert.deepEqual(of(task({ state: "idle", done: 0 })), { state: "ok", summary: "电影，已经是最新的" });
  assert.deepEqual(of(task(), task({ originPath: "剧集", state: "failed" })), { state: "broken", summary: "剧集没同步成" });
  assert.deepEqual(of(task({ state: "never", done: 0 })), { state: "todo", summary: "电影，还没同步过" });
  assert.equal(of(...["a", "b", "c", "d", "e"].map((originPath) => task({ originPath, done: 0, state: "idle" }))).summary, "a、b、c等 5 个目录，已经是最新的");
});

test("Emby 那一站：断在哪说哪", () => {
  const summary = (e: SetupEmby | null, o = overview(), guiding = false) => [embyStation(o, e, guiding).state, embyStation(o, e, guiding).summary];
  assert.deepEqual(summary(emby()), ["ok", "客厅 NAS，4.9.3，1 个媒体库"]);
  assert.deepEqual(summary(emby([{}], { check: { ...emby().check, server: { name: "", version: "4.9.3.0" } } })), ["ok", "版本 4.9.3，1 个媒体库"], "没起名字的不再说一遍 Emby");
  assert.deepEqual(summary(emby([{ dir: "", library: "" }], { dir: "" })), ["broken", "客厅 NAS，4.9.3，看不到 strm 目录"]);
  assert.equal(summary(emby([{ dir: "", library: "" }], { dir: "" }), overview(), true)[0], "todo", "头一回接，还没挂不算断了");
  assert.deepEqual(summary(emby([{ library: "" }])), ["todo", "客厅 NAS，4.9.3，还差媒体库"]);
  assert.deepEqual(summary(emby([{ library: "" }]), overview({ tasks: [task({ ownLibrary: true })] })), ["ok", "客厅 NAS，4.9.3"], "说了自己建就不再催");
  const later = overview({ tasks: [task({ ownLibrary: true }), task({ id: "t2", originPath: "动漫" })] });
  assert.deepEqual(summary(emby([{ library: "" }, { id: "t2", library: "" }]), later), ["todo", "客厅 NAS，4.9.3，还差媒体库"], "后来加的没说过，要问");
  const down = emby();
  down.check.address = { ok: false, message: "连不上" };
  assert.deepEqual(summary(down), ["broken", "连不上 Emby"]);
  const none = overview({ emby: { url: "", hasKey: false } });
  assert.deepEqual([summary(null, none, true)[1], summary(null, none)[1]], ["地址会自己找", "还没连上"]);
});

test("挂载读不到：关了 302 的要拦下来，开着的照样能播、不拦；还没填的一定要填", () => {
  const ids = (t: Partial<SetupTask>, mount: SetupEmbyTask["mount"]) => unreadableTasks(overview({ tasks: [task(t)] }), emby([{ mount }])).length;
  assert.equal(ids({ enable302: false }, "missing"), 1);
  assert.equal(ids({ enable302: true }, "missing"), 0);
  assert.equal(ids({ enable302: true, strmPrefix: "" }, "unset"), 1);
  assert.equal(ids({ enable302: false }, "ok"), 0);
  assert.equal(ids({ enable302: false }, "unknown"), 0, "写的是网址，没法替 Emby 验，不能说它读不到");
});

test("代理没回应：有任务走 302 才算断", () => {
  assert.equal(stationsOf(overview(), emby(), play({ proxy: false })).play.state, "broken");
  assert.equal(stationsOf(overview({ tasks: [task({ enable302: false })] }), emby(), play({ proxy: false })).play.state, "todo");
});

test("体检只认这一次查到的：以前放出来过不算；前面断了，播放器那一站不作数", () => {
  const last = { at: 1, client: "Infuse", device: "iPhone", item: "沙丘", direct: true };
  const before = overview({ firstPlay: last });
  assert.deepEqual(stationsOf(before, emby(), play(), false).play, { state: "todo", summary: "最近没有放过，放一部试试" });
  assert.deepEqual(stationsOf(before, emby(), play({ last }), false).play, { state: "ok", summary: "Infuse，走直链" });
  const down = emby();
  down.check.address = { ok: false, message: "连不上" };
  assert.deepEqual(stationsOf(before, down, play({ last }), false).play, { state: "todo", summary: "前面没通，先不查" });
  const expired = overview({ accounts: [{ name: "主号", accountType: "115", url: "", status: "auth", message: "" }], tasks: [task({ account: "主号" })] });
  assert.deepEqual([stationsOf(expired, emby(), play({ last }), false).drive.summary, stationsOf(expired, emby(), play({ last }), false).play.summary], ["主号（115）登录失效了", "前面没通，先不查"]);
});

test("体检查完先展开哪一站：断在最前面的；没有断的、只差放一部片，展开播放器等着；都通了不展开", () => {
  const last = { at: 1, client: "SenPlayer", device: "iPhone", item: "沙丘", direct: true };
  assert.equal(checkupFocus(stationsOf(overview(), emby(), play(), false)), "play");
  assert.equal(checkupFocus(stationsOf(overview(), emby(), play({ last }), false)), null);
  const down = emby();
  down.check.address = { ok: false, message: "连不上" };
  assert.equal(checkupFocus(stationsOf(overview(), down, null, false)), "emby");
  assert.equal(checkupFocus(stationsOf(overview({ tasks: [task({ state: "failed" })] }), down, null, false)), "library");
  // 还没接的排在断了的后面：先修坏的
  const noEmby = overview({ emby: { url: "", hasKey: false } });
  assert.equal(checkupFocus(stationsOf(noEmby, null, null, false)), "emby");
});

test("连错端口：体检时开着的 Emby 网页不算，除非它正在放片子", () => {
  const web = { client: "Emby Web", device: "Chrome", playing: "" };
  const tv = { client: "Infuse", device: "客厅电视", playing: "" };
  assert.deepEqual(wrongDevices(play({ bypass: [web, tv] }), false), [tv]);
  assert.deepEqual(wrongDevices(play({ bypass: [{ ...web, playing: "沙丘" }] }), false).length, 1);
  assert.deepEqual(wrongDevices(play({ bypass: [web] }), true), [web], "引导里正等着第一次播放，网页也要提醒");
  assert.deepEqual(stationsOf(overview(), emby(), play({ bypass: [tv] }), false).play, { state: "broken", summary: "客厅电视上的 Infuse 没走 8091" });
  assert.equal(stationsOf(overview({ playerPort: 18091 }), emby(), play({ bypass: [tv] }), false).play.summary, "客厅电视上的 Infuse 没走 18091");
});

test("看名字猜里面是什么", () => {
  const cases: Array<[string, ReturnType<typeof guessLibraryType>]> = [
    ["电影", "movie"], ["Movies", "movie"], ["4K原盘", "movie"], ["剧集", "tv"], ["电视剧", "tv"], ["TV", "tv"], ["动漫", "tv"], ["影视", "mixed"], ["电影电视剧", "mixed"],
    ["我的接收", null], ["手机备份", null], ["软件", null], ["云下载", null],
  ];
  for (const [name, want] of cases) assert.equal(guessLibraryType(name), want, name);
});

test("先勾上哪几个：电影、剧集各一个，够快看到结果就行", () => {
  const names = ["手机备份", "动漫", "影视收藏", "4K电影原盘", "剧集", "电影", "软件"];
  assert.deepEqual([...presetDirs(names)], [["电影", "movie"], ["剧集", "tv"]]);
  assert.deepEqual([...presetDirs(["影视", "软件"])], [["影视", "mixed"]]);
  assert.deepEqual([...presetDirs(["动漫", "综艺节目"])], [["动漫", "tv"]]);
  assert.deepEqual([...presetDirs(["软件", "我的接收"])], []);
  assert.deepEqual(sortDirs(names), ["4K电影原盘", "电影", "动漫", "剧集", "影视收藏", "手机备份", "软件"]);
});

test("账号名：按网盘起，重了往后排", () => {
  assert.equal(newAccountName("115", []), "115");
  assert.equal(newAccountName("115", ["115", "115-2"]), "115-3");
  assert.equal(newAccountName("quark", ["115"]), "夸克");
});

test("OpenList 先填它自己的下载地址", () => {
  assert.equal(suggestedPrefix("openlist", "http://nas:5244/"), "http://nas:5244/d");
  assert.equal(suggestedPrefix("quark"), "");
});

test("播放器填哪个地址", () => {
  const lan = { protocol: "http:", hostname: "192.168.1.10" };
  const https = { protocol: "https:", hostname: "strm.example.com" };
  assert.equal(playerAddress(lan, overview()), "http://192.168.1.10:8091");
  assert.equal(playerAddress(lan, overview({ playerPort: 18091 })), "http://192.168.1.10:18091", "compose 里映射成别的端口的");
  assert.equal(playerAddress(https, overview()), null);
  const viaEmby = (url: string) => playerAddress(lan, overview({ tasks: [task({ enable302: false })], emby: { url, hasKey: true } }));
  assert.equal(viaEmby("http://host.docker.internal:8096"), "http://192.168.1.10:8096", "容器里的名字播放器不认得");
  assert.equal(viaEmby("http://emby-server:8096"), "http://192.168.1.10:8096", "compose 里的服务名叫什么的都有，没有点的都算");
  assert.equal(viaEmby("http://192.168.1.20:8096/"), "http://192.168.1.20:8096");
  assert.equal(viaEmby("http://emby.lan:8096"), "http://emby.lan:8096");
  assert.equal(embyAddress(lan, "http://emby:8096", 18096), "http://192.168.1.10:18096", "一起装的那台，映射成了几号是知道的");
  assert.equal(embyAddress(lan, "http://host.docker.internal:8096", 18096), "http://192.168.1.10:8096", "接的是另一台，不能拿那个端口套");
  assert.deepEqual(
    ["http://emby:8096", "http://jelly:8096", "http://192.168.1.20:8096"].map((url) => [null, 18096].map((embyPort) => embyPortGuessed(overview({ emby: { url, hasKey: true }, embyPort })))),
    [[true, false], [true, true], [false, false]],
  );
  assert.equal(itemPage("http://192.168.1.10:8091", { id: "9", serverId: "abc" }), "http://192.168.1.10:8091/web/index.html#!/item?id=9&serverId=abc");
});

test("只挂了其中一个任务的目录：Emby 看不到的那个要说出来，不能因为找到了一个就算通", () => {
  const two = overview({ tasks: [task(), task({ id: "t2", originPath: "剧集", targetPath: "115/剧集" })] });
  const seen = emby([{ dir: "/movies" }, { id: "t2", dir: "", library: "" }], { dir: "/movies" });
  assert.deepEqual(stationsOf(two, seen, null).emby, { state: "todo", summary: "客厅 NAS，4.9.3，看不到「剧集」的 strm" });
  assert.equal(stationsOf(two, seen, null, false).emby.state, "broken");
  assert.ok(embyUnsettled(two, seen, ""));
});

test("核对 Emby 时出错：这一站是断的，不能一直写着「正在核对」", () => {
  for (const before of [null, emby()]) {
    const { emby: station, play: after } = stations(overview(), before, play({ last: null }), false, "读不到 Emby 的媒体库：HTTP 500");
    assert.deepEqual(station, { state: "broken", summary: "没核对成" });
    assert.equal(after.summary, "前面没通，先不查");
  }
  assert.equal(stations(overview(), null, null, true, "").emby.summary, "正在核对…");
});

test("Emby 那一站还有要去别处动手的，就一直看着：挂上了自己往下走，不用刷新页面", () => {
  const quark = overview({ tasks: [task({ accountType: "quark", enable302: false, strmPrefix: "/mnt/cloud" })] });
  assert.ok(embyUnsettled(quark, emby([{ mount: "missing" }]), ""), "目录填对了，只是 Emby 还没挂上");
  assert.ok(embyUnsettled(quark, emby([{ mount: "unset" }]), ""));
  assert.ok(embyUnsettled(quark, emby([{ dir: "" }], { dir: "" }), ""));
  assert.ok(embyUnsettled(quark, null, "超时"));
  assert.ok(embyUnsettled(quark, emby([{}], { check: { ...emby().check, address: { ok: false, message: "没起来" } } }), ""));
  assert.ok(!embyUnsettled(quark, emby([{ mount: "ok" }]), ""), "都好了就不用再问");
  assert.ok(!embyUnsettled(quark, emby([{ mount: "missing" }], { check: { ...emby().check, key: { ok: false, message: "" } } }), ""), "密钥不对要人来重新连，看着没用");
  assert.ok(embyUnsettled(quark, emby([{ mount: "unknown" }]), ""), "Emby 没答上来的接着问");
  assert.ok(!embyUnsettled(overview({ tasks: [task({ strmPrefix: "http://nas:5244/d", enable302: false })] }), emby([{ mount: "unknown" }]), ""), "写的是网址，问多少遍也验不了");
  assert.ok(!embyUnsettled(overview({ emby: { url: "", hasKey: false } }), null, ""));
});

test("从 localhost 打开的：给出来的地址别的设备用不了，要说换掉哪一段", () => {
  for (const hostname of ["localhost", "127.0.0.1", "[::1]"]) {
    assert.equal(loopbackHost(proxyAddress({ protocol: "http:", hostname }, 8091)!), hostname);
    assert.equal(loopbackHost(embyAddress({ protocol: "http:", hostname }, "http://emby:8096", null)!), hostname);
  }
  assert.equal(loopbackHost("http://192.168.1.10:8091"), null);
  assert.equal(loopbackHost("http://127.example.com:8091"), null);
});
