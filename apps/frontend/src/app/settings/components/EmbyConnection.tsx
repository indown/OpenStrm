"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Loader2, PlugZap, Search, Stethoscope } from "lucide-react";
import { toast } from "sonner";
import type { EmbyDetectResult, EmbyFound } from "@openstrm/shared";
import { Button } from "@/components/ui/button";
import { ReadmeLink } from "@/components/readme-link";
import { api } from "@/lib/api";
import { apiErrorMessage } from "@/lib/axios";
import { proxyAddress } from "@/lib/setup";
import { CheckLines, type CheckLine } from "./check-lines";
import { CopyButton } from "./agent-common";

/**
 * Emby 地址和 Key 下面那一排：「检查连接」用表单里还没保存的值试，「自动查找」把几个常见地址挨个试一遍；
 * 再把播放器该填的地址写出来——连成 Emby 自己的端口就绕过了代理，这件事以前只在 README 里有。
 * 都是动作不是表单字段，按钮要 type="button" 免得把整页设置提交了
 */
export function EmbyConnection({ url, apiKey, onPick }: { url: string; apiKey: string; onPick: (url: string) => void }) {
  const [busy, setBusy] = useState<"check" | "detect" | null>(null);
  // 结果只对检查时那组值有效：改过就不再显示，免得旧的「连上了」误导人
  const key = JSON.stringify([url, apiKey]);
  const [checked, setChecked] = useState<{ key: string; lines: CheckLine[] } | null>(null);
  const [look, setLook] = useState<EmbyDetectResult | null>(null);
  /** 播放器该填的地址；看不出来的只说端口 */
  const [player, setPlayer] = useState<{ url: string | null; port: number } | null>(null);
  useEffect(() => {
    void api.setup
      .get()
      .then((o) => o.playerPort, () => 8091)
      .then((port) => setPlayer({ port, url: proxyAddress(window.location, port) }));
  }, []);

  const check = async () => {
    setBusy("check");
    setLook(null);
    try {
      const r = await api.emby.check({ url, apiKey });
      setChecked({
        key,
        lines: [
          { tone: r.address.ok ? "ok" : "bad", text: `地址：${r.address.message}` },
          ...(r.address.ok ? [{ tone: r.key.ok ? ("ok" as const) : ("bad" as const), text: r.key.message }] : []),
        ],
      });
    } catch (err) {
      toast.error(apiErrorMessage(err, "检查失败"));
    } finally {
      setBusy(null);
    }
  };

  const pick = (server: EmbyFound) => {
    onPick(server.url);
    setLook(null);
    toast.success(`找到了 ${server.name || "Emby"}（${server.version}），地址已填上，保存后生效`);
  };

  const detect = async () => {
    setBusy("detect");
    setChecked(null);
    setLook(null);
    try {
      const r = await api.emby.detect();
      const usable = r.found.filter((f) => !f.fresh);
      // 还有一台在启动的不替他定：要接的多半是刚装的那台
      if (usable.length === 1 && !r.starting) pick(usable[0]!);
      else setLook(r);
    } catch (err) {
      toast.error(apiErrorMessage(err, "查找失败"));
    } finally {
      setBusy(null);
    }
  };

  const usable = look?.found.filter((f) => !f.fresh) ?? [];
  const fresh = look?.found.find((f) => f.fresh);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" onClick={() => void check()} disabled={busy !== null || !url.trim()} title={url.trim() ? undefined : "先填地址，或者点「自动查找」"}>
          {busy === "check" ? <Loader2 className="size-4 animate-spin" /> : <PlugZap className="size-4" />}
          检查连接
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={() => void detect()} disabled={busy !== null} title="把几个常见的地址挨个试一遍，找到就填上">
          {busy === "detect" ? <Loader2 className="size-4 animate-spin" /> : <Search className="size-4" />}
          自动查找
        </Button>
        <Button asChild variant="ghost" size="sm" title="从网盘到播放器挨个看一遍，断在哪就从哪修">
          <Link href="/welcome?check=1&from=/settings%23emby">
            <Stethoscope className="size-4" />
            播放体检
          </Link>
        </Button>
      </div>
      {checked?.key === key && <CheckLines lines={checked.lines} />}
      {look && (look.starting || look.found.length === 0) && (
        <CheckLines
          lines={[{ tone: "warn", text: look.starting ? `${look.found.length > 0 ? "还有一台 " : ""}Emby 正在启动，过一两分钟再找` : "没找到。Emby 在别的机器上、或者改过端口的，手动填，比如 http://192.168.1.10:8096" }]}
        />
      )}
      {fresh && usable.length === 0 && <CheckLines lines={[{ tone: "warn", text: `${fresh.url} 的 Emby 是刚装好的，还没有账号。点上面的「播放体检」，在那里给它设管理员、连上` }]} />}
      {usable.length > 0 && (
        <div className="space-y-1.5 text-xs">
          <p className="text-muted-foreground">{usable.length > 1 ? "找到了几个，选一个：" : "找到了这个："}</p>
          <div className="flex flex-wrap gap-2">
            {usable.map((s) => (
              <Button key={s.url} type="button" variant="outline" size="sm" onClick={() => pick(s)}>
                {s.name || "Emby"}（{s.version}）· {s.url}
              </Button>
            ))}
          </div>
        </div>
      )}
      {player && (
        <div className="rounded-lg border bg-muted/40 p-3 text-xs text-muted-foreground">
          {player.url ? (
            <p className="flex flex-wrap items-center gap-1 text-sm text-foreground">
              播放器里填这个地址：<code className="font-mono break-all">{player.url}</code>
              <CopyButton text={player.url} label="复制播放器要填的地址" />
            </p>
          ) : (
            <p className="text-sm text-foreground">
              播放器里填 OpenStrm 的 {player.port} 端口；从外网看的，填反代到 {player.port} 的那个地址
            </p>
          )}
          <p>
            Infuse、Emby 客户端、浏览器都一样。填 Emby 自己的端口就绕过了 OpenStrm，不走 302 直链；没给 Emby 挂网盘的还会播不了。{player.port === 8091 && "容器的 8091 映射成别的端口的，按映射后的填。"}
            <ReadmeLink section="emby302">302 直链怎么配</ReadmeLink>
          </p>
        </div>
      )}
    </div>
  );
}
