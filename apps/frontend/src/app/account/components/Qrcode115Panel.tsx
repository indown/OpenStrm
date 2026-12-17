"use client";

import * as React from "react";
import { QrCode, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import type { Qrcode115App } from "@openstrm/shared";

import { cn } from "@/lib/utils";
import { QRCODE_APPS, useQrcode115, type QrcodePhase } from "@/hooks/use-qrcode-115";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

const STATUS_TEXT: Record<QrcodePhase, string> = {
  idle: "",
  loading: "正在向 115 要二维码…",
  waiting: "打开 115 手机 App，扫这个二维码",
  scanned: "已扫码，在手机上点「确认登录」",
  expired: "二维码过期了，重新生成一个",
  cancelled: "手机上取消了登录",
  error: "没成功",
};

const OVERLAY_TEXT: Partial<Record<QrcodePhase, string>> = {
  loading: "生成中…",
  scanned: "已扫码",
  expired: "已过期",
  cancelled: "已取消",
  error: "出错了",
};

interface Qrcode115PanelProps {
  /** 编辑已有账号时为 true：按钮叫「重新扫码」 */
  hasSaved: boolean;
  /** 扫码确认后把 cookie 交给表单；用户还是要点保存，和手填一样 */
  onCookie: (cookie: string, userName?: string) => void;
}

/**
 * 账户弹框里的 115 扫码登录：选端 → 显示二维码 → 轮询状态 → 确认后 cookie 进表单。
 * 内嵌在表单里不另开弹框：弹框套弹框在手机上没法看。按钮都是 type="button"，不然会把外面的账号表单提交掉。
 */
export function Qrcode115Panel({ hasSaved, onCookie }: Qrcode115PanelProps) {
  const [open, setOpen] = React.useState(false);
  const { app, phase, error, image, start, stop } = useQrcode115((cookie, userName) => {
    onCookie(cookie, userName);
    toast.success(userName ? `已拿到「${userName}」的 cookie，保存后生效` : "已拿到 cookie，保存后生效");
    setOpen(false);
  });

  const openPanel = () => {
    setOpen(true);
    void start(app);
  };
  const closePanel = () => {
    stop();
    setOpen(false);
  };

  if (!open) {
    return (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Button type="button" variant="outline" size="sm" onClick={openPanel}>
          <QrCode className="size-4" />
          {hasSaved ? "重新扫码" : "扫码登录"}
        </Button>
        <p className="text-xs text-muted-foreground">
          推荐扫码。手填的话必须是 115 App 端登录的 cookie，网页版（UID 里带 A1）能看目录但跑不了任务。
        </p>
      </div>
    );
  }

  const overlay = OVERLAY_TEXT[phase];
  const retryable = phase === "expired" || phase === "cancelled" || phase === "error";
  return (
    <div className="space-y-3 rounded-lg border bg-muted/40 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm">登录端</span>
        <Select value={app} onValueChange={(v) => v && void start(v as Qrcode115App)}>
          <SelectTrigger size="sm" className="w-40" aria-label="登录端">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {QRCODE_APPS.map((a) => (
              <SelectItem key={a.value} value={a.value}>
                {a.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <div className="ml-auto flex gap-1">
          <Button type="button" variant="ghost" size="sm" onClick={() => void start(app)} disabled={phase === "loading"}>
            <RefreshCw className={cn("size-4", phase === "loading" && "animate-spin")} />
            刷新
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={closePanel}>
            收起
          </Button>
        </div>
      </div>
      <p className="text-xs text-muted-foreground">
        每个端同时只能登一个：选手机 App 会把手机上的 115 顶下线，OpenList 之类的工具正在用的端也别选。小程序端平时用不到，默认选它。
      </p>
      <div className="flex flex-col items-center gap-3 sm:flex-row sm:items-start">
        {/* 二维码要对比度，深色主题下也保持白底 */}
        <div className="relative size-48 shrink-0 overflow-hidden rounded-md bg-white p-2">
          {image ? (
            // 图是后端内联的 data URL，next/image 不认
            // eslint-disable-next-line @next/next/no-img-element
            <img src={image} alt="115 登录二维码" className="size-full" />
          ) : null}
          {overlay ? (
            <div className="absolute inset-0 flex items-center justify-center bg-background/90 text-sm text-foreground">
              {overlay}
            </div>
          ) : null}
        </div>
        <div className="space-y-2 text-sm">
          <p className="font-medium">{STATUS_TEXT[phase]}</p>
          {phase === "error" ? <p className="text-destructive">{error}</p> : null}
          {retryable ? (
            <Button type="button" variant="outline" size="sm" onClick={() => void start(app)}>
              重新生成
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
