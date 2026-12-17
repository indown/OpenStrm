"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { api } from "@/lib/api";

// 静态导出没有服务端 redirect()，首页在客户端跳：新装的、引导还没走完的去接着走，别的都去 /home
export default function Home() {
  const router = useRouter();
  useEffect(() => {
    api.setup
      .get()
      .then((o) => o.guide === "open", () => false)
      .then((guiding) => router.replace(guiding ? "/welcome" : "/home"));
  }, [router]);
  return null;
}
