"use client";

import Link from "next/link";
import type { SetupPlay } from "@openstrm/shared";
import { Button } from "@/components/ui/button";
import { playerName } from "@/lib/setup";

const MORE = [
  { title: "网盘来了新片自动进库", text: "现在要手动同步，开了以后不用管", href: "/life" },
  { title: "把片名改成 Emby 认得准的", text: "海报、简介就不容易认错，要一个 TMDB 令牌", href: "/settings#tmdb" },
  { title: "按片名找资源", text: "搜到的 115、夸克分享一点就存，要另外装 PanSou", href: "/settings#pansou" },
  { title: "在 Telegram 上收通知", text: "入库、出错都告诉你，也能发链接给它下载", href: "/telegram" },
];

/** 四站都通了：去看片。后面这几样想要的再开 */
export function Finished({ play }: { play: SetupPlay | null }) {
  return (
    <section className="mt-9 pl-[var(--gutter)]">
      <h2 className="text-xl font-semibold">接好了，去看片吧</h2>
      {play && (
        <p className="mt-2 text-pretty">
          {playerName(play)} 放出了《{play.item || "一部片"}》。{play.direct ? "片子直接从网盘到播放器，就是左边新接上的那根线，没有经过这台机器。" : "片子经过 Emby 到播放器，流量走的是这台机器。"}
        </p>
      )}
      <p className="mt-6 text-sm text-muted-foreground">下面这些想要的再开，不开也不影响看。</p>
      <ul className="mt-3 mb-6 divide-y border-y">
        {MORE.map((m) => (
          <li key={m.href} className="flex items-center justify-between gap-4 py-3 text-sm">
            <span>
              <span className="block font-medium">{m.title}</span>
              <span className="block text-muted-foreground">{m.text}</span>
            </span>
            <Button asChild variant="outline" size="sm">
              <Link href={m.href}>去开</Link>
            </Button>
          </li>
        ))}
      </ul>
      <Button asChild>
        <Link href="/home">进入 OpenStrm</Link>
      </Button>
    </section>
  );
}
