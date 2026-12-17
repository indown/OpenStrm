"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Loader2, PlugZap, SearchX, Settings as SettingsIcon, Telescope } from "lucide-react";
import { toast } from "sonner";
import type { PansouFound } from "@openstrm/shared";
import { EmptyState } from "@/components/empty-state";
import type { LibraryHitsSummary } from "@/components/LibraryHits";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { apiErrorMessage } from "@/lib/axios";

/**
 * 还没接 PanSou 时说的话。先在常见的地址上找一遍：和 OpenStrm 一起装的、装在同一台机器上的，点一下就接上；
 * 找不到的、开了登录的去设置页。q 是这次搜的词，没在搜是空串
 */
export function NotConnected({ q, library, onConnected }: { q: string; library: LibraryHitsSummary | null; onConnected: () => void }) {
  const [found, setFound] = useState<PansouFound | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void api.resource.detect().then(
      (r) => setFound(r.found),
      () => {},
    );
  }, []);

  const connect = async () => {
    if (!found) return;
    setBusy(true);
    try {
      await api.settings.patchGroup("pansou", { baseUrl: found.url });
      toast.success(`接上了 PanSou：${found.plugins} 个插件、${found.channels} 个频道`);
      onConnected();
    } catch (err) {
      toast.error(apiErrorMessage(err, "没接上"));
    } finally {
      setBusy(false);
    }
  };
  /** 点一下就能用的；开了登录的还得去设置里填账号 */
  const ready = found !== null && !found.authEnabled;
  const action = ready ? (
    <Button onClick={() => void connect()} disabled={busy}>
      {busy ? <Loader2 className="animate-spin" /> : <PlugZap />}
      接上它
    </Button>
  ) : (
    <Button variant={q ? "outline" : "default"} asChild>
      <Link href="/settings#pansou">
        <SettingsIcon />
        去设置
      </Link>
    </Button>
  );
  const where = found && `找到了 PanSou（${found.url}）${ready ? "" : "，它开了登录，要到设置页填用户名和密码"}`;

  if (!q) {
    return (
      <EmptyState
        icon={Telescope}
        title={found ? "PanSou 还没接上" : "还没配置资源搜索"}
        description={
          found
            ? `${where}。接上以后能按片名在网上搜网盘分享和磁力：115 / 夸克的分享直接转存，磁力交给 115 云下载。`
            : "上面的框现在能搜收藏夹（自己收藏的分享）、粘分享链接和磁力。接上自己部署的 PanSou，还能按片名在网上搜网盘分享和磁力：115 / 夸克的分享直接转存，磁力交给 115 云下载。"
        }
        action={action}
      />
    );
  }
  // 失效分享里有的，收藏夹那块自己会说，这里只留一行
  if (library && !library.loading && library.total === 0 && library.expired === 0 && !library.error) {
    return (
      <EmptyState
        icon={SearchX}
        title={`收藏夹里没有「${q}」`}
        description={found ? `${where}。接上就能在网上搜。` : "换个写法（英文名、简称）再搜。要在网上搜，先到设置页「资源搜索」接上自己部署的 PanSou。"}
        action={action}
      />
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
      {found ? `${where}，接上就能在网上搜。这次只搜了收藏夹。` : "网上搜要先到设置页「资源搜索」接上 PanSou，这次只搜了收藏夹。"}
      {ready ? (
        action
      ) : (
        <Link href="/settings#pansou" className="underline underline-offset-2 hover:text-foreground">
          去设置
        </Link>
      )}
    </div>
  );
}
