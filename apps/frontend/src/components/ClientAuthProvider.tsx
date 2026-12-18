"use client";

import { useEffect, useState } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import { api } from '@/lib/api';
import { clearToken, getToken } from '@/lib/axios';
import { loginUrl } from '@/lib/site-path';

interface ClientAuthProviderProps {
  children: React.ReactNode;
}

const isDocs = (pathname: string): boolean => pathname === '/docs' || pathname.startsWith('/docs/');

/** 解出 JWT 的 payload。段是 base64url：-/_ 和缺的补位 atob 认不了，先换回标准 base64 */
function decodeJwtPayload(token: string): { exp?: number } | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const bytes = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

export default function ClientAuthProvider({ children }: ClientAuthProviderProps) {
  const [isAuthenticated, setIsAuthenticated] = useState<boolean | null>(null);
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    // 检查是否是登录页面或公共页面。/welcome 自己管：新装的要在那里设第一个密码，那时还没有登录这回事。
    // 帮助文档谁都能看：忘了密码、还没装好的时候也要看得到
    const publicPaths = ['/login', '/welcome'];
    const isPublicPath = isDocs(pathname) || publicPaths.some(path => pathname.startsWith(path));

    if (isPublicPath) {
      setIsAuthenticated(true);
      return;
    }

    // 没有 token、格式不对或已过期都回登录页；用 replace，免得"后退"又弹回来
    const token = getToken();
    const payload = token ? decodeJwtPayload(token) : null;
    const now = Math.floor(Date.now() / 1000);
    if (!payload || (payload.exp != null && payload.exp < now)) {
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
  // 帮助文档本来就不用登录，不留白：构建时正文就写进 HTML，curl 和读网页的 AI 助手不跑脚本也看得到
  if (isAuthenticated === null && !isDocs(pathname)) {
    return null;
  }

  return <>{children}</>;
}
