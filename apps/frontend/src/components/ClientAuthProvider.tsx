"use client";

import { useEffect, useState } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import { api } from '@/lib/api';
import { clearToken, getToken, tokenLive } from '@/lib/axios';
import { loginUrl } from '@/lib/site-path';

interface ClientAuthProviderProps {
  children: React.ReactNode;
}

export default function ClientAuthProvider({ children }: ClientAuthProviderProps) {
  const [isAuthenticated, setIsAuthenticated] = useState<boolean | null>(null);
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    // 检查是否是登录页面或公共页面。/welcome 自己管：新装的要在那里设第一个密码，那时还没有登录这回事。
    // 帮助文档（/docs）不在这里面：要登录才看得到，正文也是登录以后才从接口取
    const publicPaths = ['/login', '/welcome'];
    const isPublicPath = publicPaths.some(path => pathname.startsWith(path));

    if (isPublicPath) {
      setIsAuthenticated(true);
      return;
    }

    // 没有 token、格式不对或已过期都回登录页；用 replace，免得"后退"又弹回来
    if (!tokenLive(getToken())) {
      clearToken();
      const login = loginUrl();
      // 新装的还没设过管理密码，登录页上输什么都登不上：直接去设
      void api.auth
        .setupPending()
        .then((r) => r.pending, () => false)
        .then((pending) => router.replace(pending ? '/welcome' : login));
      return;
    }

    setIsAuthenticated(true);
  }, [pathname, router]);

  // 检查是同步的一帧，画转圈反而会闪一下；这一帧留白。
  // 构建出来的每个页面文件因此都是空的：没登录的人、不跑脚本的爬虫从页面上什么都看不到
  if (isAuthenticated === null) {
    return null;
  }

  return <>{children}</>;
}
