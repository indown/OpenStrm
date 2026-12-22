"use client"

import { useTheme } from "next-themes"
import { Toaster as Sonner, type ToasterProps } from "sonner"
import { useIsMobile } from "@/hooks/use-mobile"

// toast 跟着应用主题走（next-themes 解析后的 light / dark）。底是厚玻璃：底色、边框、圆角走 sonner 自己的变量，
// 模糊、高光和投影在 globals.css 里（它那边要压过 sonner 注入的样式，写法有讲究）。
// 手机上从底部弹会挡住列表最后一行和卡片底部的操作按钮，改到顶部居中
const Toaster = ({ ...props }: ToasterProps) => {
  const { resolvedTheme } = useTheme()
  const isMobile = useIsMobile()
  return (
    <Sonner
      theme={(resolvedTheme as ToasterProps["theme"]) ?? "system"}
      position={isMobile ? "top-center" : "bottom-right"}
      className="toaster group"
      style={
        {
          "--normal-bg": "var(--glass-fill-sheet)",
          "--normal-text": "var(--popover-foreground)",
          "--normal-border": "transparent",
          "--border-radius": "1.125rem",
        } as React.CSSProperties
      }
      {...props}
    />
  )
}

export { Toaster }
