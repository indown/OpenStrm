"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { usePathname } from "next/navigation";
import type { AccountHealthItem } from "@openstrm/shared";
import { api } from "@/lib/api";
import { usePolling } from "@/hooks/use-polling";

const REFRESH_MS = 60_000;

interface AccountHealthState {
  /** 有问题的账号（登录失效 / 被风控），按账号名；第一次拉到之前是空的 */
  problems: ReadonlyMap<string, AccountHealthItem>;
  /** 账户页保存 / 检测 / 删除之后马上重拉：侧栏角标别等一分钟 */
  refresh: () => Promise<void>;
}

const EMPTY: ReadonlyMap<string, AccountHealthItem> = new Map();
const AccountHealthContext = createContext<AccountHealthState>({ problems: EMPTY, refresh: async () => {} });

/**
 * 账号状态全站共用一份：侧栏「账户」角标、任务页的账号徽标都从这里读。
 * 60 秒拉一次（标签页在后台不拉、切回来马上拉），切页面也拉一次；接口只回有问题的账号，不带凭据
 */
export function AccountHealthProvider({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const [problems, setProblems] = useState<ReadonlyMap<string, AccountHealthItem>>(EMPTY);

  const refresh = useCallback(
    () =>
      api.accounts
        .health()
        .then((r) => setProblems(new Map(r.accounts.map((a) => [a.name, a]))))
        .catch(() => {
          /* 拉不到就不显示，别打扰 */
        }),
    [],
  );

  useEffect(() => {
    void refresh();
  }, [pathname, refresh]);
  usePolling(refresh, REFRESH_MS);

  const value = useMemo(() => ({ problems, refresh }), [problems, refresh]);
  return <AccountHealthContext.Provider value={value}>{children}</AccountHealthContext.Provider>;
}

export function useAccountHealth(): AccountHealthState {
  return useContext(AccountHealthContext);
}
