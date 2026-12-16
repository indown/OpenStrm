"use client";

import { useState } from "react";
import { Loader2, PlugZap } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { apiErrorMessage } from "@/lib/axios";
import { CheckLines, type CheckLine } from "./check-lines";

/** TMDB 一节的「检查连接」：用表单里还没保存的令牌试，改过就不再显示旧结果 */
export function TmdbCheck({ apiKey }: { apiKey: string }) {
  const [busy, setBusy] = useState(false);
  const [checked, setChecked] = useState<{ key: string; line: CheckLine } | null>(null);

  const check = async () => {
    setBusy(true);
    try {
      const r = await api.tmdb.check(apiKey);
      setChecked({ key: apiKey, line: { tone: r.ok ? "ok" : "bad", text: r.message } });
    } catch (err) {
      toast.error(apiErrorMessage(err, "检查失败"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <Button type="button" variant="outline" size="sm" onClick={() => void check()} disabled={busy || !apiKey.trim()}>
        {busy ? <Loader2 className="size-4 animate-spin" /> : <PlugZap className="size-4" />}
        检查连接
      </Button>
      {checked?.key === apiKey && <CheckLines lines={[checked.line]} />}
    </div>
  );
}
