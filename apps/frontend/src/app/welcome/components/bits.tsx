"use client";

import { useState } from "react";
import { AlertCircle, CheckCircle2, Loader2, XCircle } from "lucide-react";
import { CopyButton } from "@/app/settings/components/agent-common";
import { InputGroup, InputGroupButton, InputGroupInput } from "@/components/ui/input-group";
import { cn } from "@/lib/utils";

/** 一句主话，下面可以跟几句补充 */
export function Say({ title, children, tone }: { title: React.ReactNode; children?: React.ReactNode; tone?: "warn" | "bad" }) {
  return (
    <div className="space-y-1.5">
      <p className={cn("text-base font-medium", tone === "warn" && "text-warning", tone === "bad" && "text-destructive")}>{title}</p>
      {children}
    </div>
  );
}

export const Note = ({ children, className }: { children: React.ReactNode; className?: string }) => (
  <p className={cn("text-sm text-muted-foreground [overflow-wrap:anywhere]", className)}>{children}</p>
);

/** 行内的动作：换一个办法、重来一次这种，不抢主按钮 */
export function TextButton({ className, ...props }: React.ComponentProps<"button">) {
  return (
    <button
      type="button"
      className={cn("cursor-pointer rounded-sm text-brand underline-offset-4 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50", className)}
      {...props}
    />
  );
}

/** 正在盯着的事：不用人点，有动静这里自己会变 */
export const Watching = ({ children }: { children: React.ReactNode }) => (
  <p className="flex items-start gap-2.5 text-sm text-muted-foreground">
    <span className="welcome-beat mt-1.5 size-2 shrink-0 rounded-full bg-brand" aria-hidden />
    <span>{children}</span>
  </p>
);

export const Working = ({ children }: { children: React.ReactNode }) => (
  <p className="flex items-center gap-2.5 text-sm text-muted-foreground">
    <Loader2 className="size-4 animate-spin text-brand" aria-hidden />
    {children}
  </p>
);

const CHECK = {
  ok: { Icon: CheckCircle2, color: "text-success" },
  warn: { Icon: AlertCircle, color: "text-warning" },
  bad: { Icon: XCircle, color: "text-destructive" },
} as const;

/** 核对的一条结果；要处理的把办法放在下面 */
export function Check({ tone, title, children }: { tone: keyof typeof CHECK; title: React.ReactNode; children?: React.ReactNode }) {
  const { Icon, color } = CHECK[tone];
  return (
    <li className="flex items-start gap-2.5">
      <Icon className={cn("mt-0.5 size-[18px] shrink-0", color)} aria-hidden />
      <div className="min-w-0 flex-1 space-y-2.5 text-sm">
        <p className="[overflow-wrap:anywhere]">{title}</p>
        {children}
      </div>
    </li>
  );
}

/** 要处理的事的办法，放在灰底里和结果分开 */
export const Fix = ({ children }: { children: React.ReactNode }) => <div className="space-y-3 rounded-lg bg-muted/70 p-3.5 text-sm">{children}</div>;

/** 要原样抄走的一行。big 的是给播放器填的地址：一行放不下时从端口前面断，别把 8091 拆成两半 */
export function CopyLine({ text, label, big }: { text: string; label: string; big?: boolean }) {
  const port = big ? text.search(/:\d+$/) : -1;
  return (
    <div className={cn("flex items-center gap-2 rounded-lg border bg-card", big ? "px-4 py-3 max-sm:px-3" : "py-1.5 pr-1.5 pl-3")}>
      <code className={cn("min-w-0 flex-1 font-mono", big ? "[overflow-wrap:anywhere] max-sm:text-sm sm:text-lg" : "text-[13px] break-all")}>
        {port < 0 ? (
          text
        ) : (
          <>
            {text.slice(0, port)}
            <wbr />
            {text.slice(port)}
          </>
        )}
      </code>
      <CopyButton text={text} label={label} />
    </div>
  );
}

/** 单选的一项：一句名字、一句代价。选中的描一圈品牌色 */
export function Choice({ name, checked, onSelect, title, children }: { name: string; checked: boolean; onSelect: () => void; title: string; children: React.ReactNode }) {
  return (
    <label
      className={cn(
        "flex cursor-pointer items-start gap-3 rounded-lg border p-3.5 transition-colors has-focus-visible:ring-[3px] has-focus-visible:ring-ring/50",
        checked ? "border-brand bg-brand/5" : "hover:bg-muted/60",
      )}
    >
      <input type="radio" name={name} checked={checked} onChange={onSelect} className="mt-1 size-4 shrink-0 accent-primary outline-none" />
      <span className="space-y-1">
        <span className="block text-sm font-medium">{title}</span>
        <span className="block text-sm text-muted-foreground">{children}</span>
      </span>
    </label>
  );
}

/** 横着排的单选，选哪种网盘、哪个账号 */
export function Segments<T extends string>({ name, label, value, options, disabled, onChange }: { name: string; label: string; value: T; options: Array<{ value: T; label: string }>; disabled?: boolean; onChange: (v: T) => void }) {
  return (
    <fieldset disabled={disabled} className="flex flex-wrap gap-2 disabled:opacity-60 disabled:[&_label]:cursor-not-allowed">
      <legend className="sr-only">{label}</legend>
      {options.map((o) => (
        <label
          key={o.value}
          className={cn(
            "cursor-pointer rounded-md border px-3.5 py-1.5 text-sm transition-colors has-focus-visible:ring-[3px] has-focus-visible:ring-ring/50",
            o.value === value ? "border-brand bg-brand/10 font-medium text-brand" : "hover:bg-muted",
          )}
        >
          <input type="radio" name={name} checked={o.value === value} onChange={() => onChange(o.value)} className="sr-only" />
          {o.label}
        </label>
      ))}
    </fieldset>
  );
}

/** 新设的密码：默认看得见，不用再输一遍 */
export function NewPassword({ onChange, ...props }: Omit<React.ComponentProps<"input">, "type" | "onChange"> & { onChange: (value: string) => void }) {
  const [shown, setShown] = useState(true);
  return (
    <InputGroup>
      <InputGroupInput type={shown ? "text" : "password"} spellCheck={false} autoCapitalize="none" onChange={(e) => onChange(e.target.value)} {...props} />
      <InputGroupButton onClick={() => setShown((v) => !v)}>{shown ? "隐藏" : "显示"}</InputGroupButton>
    </InputGroup>
  );
}

export const Problem = ({ children }: { children: React.ReactNode }) => (
  <p role="alert" className="text-sm text-destructive [overflow-wrap:anywhere]">
    {children}
  </p>
);
