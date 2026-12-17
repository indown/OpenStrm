"use client";

import { useEffect, useState } from "react";
import type { SetupEmby, SetupOverview, SetupPlayState } from "@openstrm/shared";
import { ReadmeLink } from "@/components/readme-link";
import { itemPage, loopbackHost, playerAddress, playerName, unshelvedTasks, wrongDevices } from "@/lib/setup";
import { CopyLine, Note, Say, Watching, Working } from "./bits";

/** 等了这么久还没动静，就把最可能的几个原因摆出来 */
const HINT_AFTER_MS = 60_000;

/** 播放器：给地址，等第一次播放；连错端口的点名说是哪台 */
export function PlayPanel({ overview, emby, play, checkup }: { overview: SetupOverview; emby: SetupEmby | null; play: SetupPlayState | null; checkup: boolean }) {
  const redirecting = overview.tasks.some((t) => t.enable302);
  const [address, setAddress] = useState<string | null | undefined>(undefined);
  useEffect(() => setAddress(playerAddress(window.location, redirecting, overview.emby.url)), [redirecting, overview.emby.url]);
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), HINT_AFTER_MS);
    return () => clearTimeout(timer);
  }, []);

  if (!play || address === undefined) return <Working>正在看播放代理…</Working>;

  const { last, sample, items, proxy } = play;
  // 先看代理，和这一站的状态（playStation）一个顺序：没开 302 的片子能直接从 Emby 放出来，说明不了代理是好的
  if (redirecting && !proxy) {
    return (
      <Say tone="bad" title="播放代理没有回应">
        <Note>它和管理界面在同一个容器里，单独开在 8091。重启一下 OpenStrm 的容器；还不行就看日志里有没有「Emby 代理已启动」。</Note>
      </Say>
    );
  }
  const wrong = wrongDevices(play, !checkup)[0];
  if (last && !wrong) {
    return (
      <Say title={`${playerName(last)} 放了《${last.item || "一部片"}》`}>
        {last.direct ? <p className="text-sm">片子直接从网盘到播放器，就是左边那根线，没有经过这台机器。</p> : <p className="text-sm">片子经过 Emby 到播放器，流量走的是这台机器。</p>}
      </Say>
    );
  }

  const direct = overview.tasks.some((t) => t.strmPrefix === `/115/${t.account}`);
  const localOnly = address ? loopbackHost(address) : null;
  /** 说了自己去建媒体库、还没建的：要指到这些目录 */
  const unshelved = unshelvedTasks(overview, emby).flatMap((t) => emby?.tasks.find((x) => x.id === t.id)?.dir ?? []);
  return (
    <>
      <div className="space-y-3">
        <Say title="在播放器里添加服务器，地址填这个">
          <Note>Infuse、Emby 客户端都行，类型选 Emby，用你的 Emby 账号登录。</Note>
        </Say>
        {address ? (
          <CopyLine big text={address} label="复制播放器要填的地址" />
        ) : (
          <Note>
            {redirecting ? "OpenStrm 的 8091 端口。你是从 https 的域名打开这里的，从外网看要填反代到 8091 的那个地址。" : "Emby 自己的地址。"}
          </Note>
        )}
        {localOnly && (
          <p className="text-sm">
            这个地址只有这台电脑上的播放器能用。手机、电视上填的时候，把 <code className="font-mono">{localOnly}</code> 换成这台电脑的局域网 IP。
          </p>
        )}
        {address && redirecting && <Note>容器的 8091 映射成别的端口的，按映射后的填。</Note>}
        {address && !redirecting && new URL(address).hostname !== new URL(overview.emby.url).hostname && <Note>Emby 容器的端口映射成别的了的，按映射后的填。</Note>}
      </div>
      {wrong && (
        <Say tone="warn" title={`${playerName(wrong)} 连的是 Emby 自己的端口`}>
          <p className="text-sm">
            把它服务器地址里的端口改成 <code className="font-mono">8091</code>，再放一次。
            {direct ? "直接连 Emby 的话放不了，它会说「没有兼容的流」。" : "直接连 Emby 也能放，只是流量要经过这台机器。"}
          </p>
        </Say>
      )}
      {items > 0 ? (
        <Watching>
          Emby 里已经有 {items.toLocaleString("zh-CN")} 部了。随便放一部，{checkup ? "放出来这里就知道" : "这里在等第一次播放"}。
        </Watching>
      ) : unshelved.length > 0 ? (
        <Watching>
          先去 Emby 里把媒体库建好，指到 <code className="font-mono break-all">{unshelved.join("、")}</code>。片子出来以后随便放一部。
        </Watching>
      ) : (
        <Watching>Emby 正在入库，片子一会儿就出来。出来以后随便放一部。</Watching>
      )}
      {slow && items > 0 && (
        <div className="space-y-1.5 text-sm">
          <p>还没等到？多半是这几样之一：</p>
          <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
            <li>播放器连的是 Emby 的 8096，不是 8091</li>
            <li>防火墙没放行这台机器的 8091</li>
            <li>
              片子点开就报错：看看<ReadmeLink section="emby302">302 直链的几种情况</ReadmeLink>
            </li>
          </ul>
        </div>
      )}
      {address && sample && (
        <Note>
          手边没有播放器？
          <a href={itemPage(address, sample)} target="_blank" rel="noreferrer" className="text-brand hover:underline">
            在浏览器里放《{sample.name}》试试
          </a>
          。没登录过 Emby 网页的，登录完要再点一次。
        </Note>
      )}
    </>
  );
}
