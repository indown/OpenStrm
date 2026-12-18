"use client";

import { useEffect } from "react";

/**
 * 带着 #锚点 打开的：内容要等登录那层检查完才画出来，浏览器自己那次跳转扑了空，这里补一下。
 * 锚点是中文的，地址栏里是编码过的
 */
export function ScrollToHash() {
  useEffect(() => {
    const id = decodeURIComponent(window.location.hash.slice(1));
    if (id) document.getElementById(id)?.scrollIntoView();
  }, []);
  return null;
}
