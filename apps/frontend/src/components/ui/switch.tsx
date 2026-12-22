"use client"

import * as React from "react"

import { cn } from "@/lib/utils"

/**
 * 开关：某个行为开着还是关着。多选（挑文件、挑账号）仍然用 Checkbox。
 *
 * 手写而不是引 @radix-ui/react-switch —— 一个 role="switch" 的 <button> 就够：
 * 空格 / 回车是 button 自带的，<label htmlFor> 对 button 也生效（button 是可关联标签的元素），
 * 省一个依赖。表单不靠原生提交取值，所以也不需要 Radix 那个隐藏 input。
 *
 * 把手是个胶囊。按住的时候拉长一点、变成半透明带高光的一小块玻璃，松手落到另一头——
 * 「在动的那一刻才是玻璃」，停着的时候就是一颗实心的把手，轨道的颜色才说得清开还是关。
 */
function Switch({
  className,
  checked = false,
  onCheckedChange,
  onClick,
  disabled,
  ...props
}: Omit<React.ComponentProps<"button">, "onChange" | "value" | "type"> & {
  checked?: boolean
  onCheckedChange?: (checked: boolean) => void
}) {
  const state = checked ? "checked" : "unchecked"
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      data-slot="switch"
      data-state={state}
      disabled={disabled}
      // 外面传的 onClick 先跑；它 preventDefault 了就不翻转
      onClick={(e) => {
        onClick?.(e)
        if (!e.defaultPrevented) onCheckedChange?.(!checked)
      }}
      className={cn(
        "group/switch peer data-[state=checked]:bg-primary data-[state=unchecked]:bg-input dark:data-[state=unchecked]:bg-input/80",
        "focus-visible:ring-ring/50 inline-flex h-[1.375rem] w-10 shrink-0 items-center rounded-full p-0.5 inset-shadow-[0_1px_2px_rgb(0_0_0/0.08)] transition-colors outline-none focus-visible:ring-[3px]",
        "disabled:cursor-not-allowed disabled:opacity-50",
        className
      )}
      {...props}
    >
      <span
        data-slot="switch-thumb"
        data-state={state}
        className={cn(
          "bg-white dark:data-[state=unchecked]:bg-foreground dark:data-[state=checked]:bg-primary-foreground",
          "pointer-events-none block h-[1.125rem] w-6 rounded-full shadow-[0_1px_3px_rgb(0_0_0/0.22),0_0_0_0.5px_rgb(0_0_0/0.06)]",
          "transition-[translate,width,background-color,box-shadow] duration-200 ease-out motion-reduce:transition-none",
          // 轨道内宽 36，把手 24：开着时往右走 12。按住时把手拉到 28，开着的那头要少走 4，右边才不顶出去
          "data-[state=checked]:translate-x-3 data-[state=unchecked]:translate-x-0",
          "motion-safe:group-active/switch:w-7 motion-safe:group-active/switch:data-[state=checked]:translate-x-2",
          "group-active/switch:bg-white/70 group-active/switch:shadow-[inset_0_1px_0_0_rgb(255_255_255/0.9),0_1px_4px_rgb(0_0_0/0.25)] dark:group-active/switch:bg-white/60"
        )}
      />
    </button>
  )
}

export { Switch }
