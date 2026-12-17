"use client";

import * as React from "react";
import axios from "axios";
import type { Qrcode115App, Qrcode115Start } from "@openstrm/shared";
import { api } from "@/lib/api";
import { apiErrorMessage } from "@/lib/axios";
import { usePolling } from "@/hooks/use-polling";

/** 下拉里的端；顺序就是显示顺序，第一个是默认。网页和桌面端不给：网页 cookie 跑不了任务，桌面端 115 已停用 */
export const QRCODE_APPS: Array<{ value: Qrcode115App; label: string }> = [
  { value: "alipaymini", label: "支付宝小程序" },
  { value: "wechatmini", label: "微信小程序" },
  { value: "tv", label: "电视端" },
  { value: "android", label: "安卓 App" },
  { value: "ios", label: "iOS App" },
];

export type QrcodePhase = "idle" | "loading" | "waiting" | "scanned" | "expired" | "cancelled" | "error";

/**
 * 115 扫码登录的过程：要二维码 → 轮询状态 → 确认后把 cookie 交出去。账户弹框和首次使用引导共用，长相各画各的。
 * 确认之后自己停下（phase 回到 idle），cookie 只给一次
 */
export function useQrcode115(onCookie: (cookie: string, userName?: string) => void) {
  const [app, setApp] = React.useState<Qrcode115App>(QRCODE_APPS[0]!.value);
  const [session, setSession] = React.useState<Qrcode115Start | null>(null);
  const [phase, setPhase] = React.useState<QrcodePhase>("idle");
  const [error, setError] = React.useState("");
  // 查状态那次请求会挂很久（后端等 115 的长轮询）：换码、收起、卸载时把它掐掉，
  // 回来的结果还要对一下 uid，免得旧码的结局盖到新码头上，或者面板已经不在了还往外交 cookie
  const sessionRef = React.useRef<Qrcode115Start | null>(null);
  const abortRef = React.useRef<AbortController | null>(null);
  /** 第几次要的码：连着点两次「换一张」、或者要到一半收起来，先发的那次回来不算数 */
  const turnRef = React.useRef(0);

  const dropSession = React.useCallback(() => {
    turnRef.current++;
    abortRef.current?.abort();
    abortRef.current = null;
    sessionRef.current = null;
    setSession(null);
  }, []);

  React.useEffect(
    () => () => {
      turnRef.current++;
      sessionRef.current = null;
      abortRef.current?.abort();
    },
    [],
  );

  const start = React.useCallback(
    async (which: Qrcode115App) => {
      dropSession();
      const turn = turnRef.current;
      setApp(which);
      setPhase("loading");
      setError("");
      try {
        const s = await api.accounts.qrcode115.start(which);
        if (turn !== turnRef.current) return;
        sessionRef.current = s;
        abortRef.current = new AbortController();
        setSession(s);
        setPhase("waiting");
      } catch (err) {
        if (turn !== turnRef.current) return;
        setPhase("error");
        setError(apiErrorMessage(err, "拿不到二维码"));
      }
    },
    [dropSession],
  );

  const stop = React.useCallback(() => {
    dropSession();
    setPhase("idle");
  }, [dropSession]);

  // 后端那一步可能要等 115 挂着的请求回来（最长 30 秒）；usePolling 上一轮没回不叠发，正好
  usePolling(
    async () => {
      const current = sessionRef.current;
      if (!current) return;
      const { uid } = current;
      const stale = () => sessionRef.current?.uid !== uid;
      try {
        const r = await api.accounts.qrcode115.status(uid, abortRef.current?.signal);
        if (stale()) return;
        if (r.status === "confirmed") {
          stop();
          onCookie(r.cookie, r.userName);
          return;
        }
        setPhase(r.status);
        if (r.status === "expired" || r.status === "cancelled") dropSession();
      } catch (err) {
        if (stale() || axios.isCancel(err)) return;
        setPhase("error");
        setError(apiErrorMessage(err, "查不到扫码状态"));
        dropSession();
      }
    },
    1500,
    { enabled: session !== null && (phase === "waiting" || phase === "scanned") },
  );

  return { app, phase, error, image: session?.image ?? null, start, stop };
}
