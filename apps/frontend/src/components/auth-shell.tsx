import Image from "next/image";
import { RadarBackdrop } from "@/components/radar-backdrop";

type AuthShellProps = {
  title: string;
  description?: React.ReactNode;
  children: React.ReactNode;
  /** 卡片下面的一行小字或链接 */
  footer?: React.ReactNode;
};

/** 登录 / 改密码这类不带侧栏的页面：居中一张卡，上面是 logo 和标题 */
export function AuthShell({ title, description, children, footer }: AuthShellProps) {
  return (
    <div className="auth-backdrop relative flex min-h-screen flex-col items-center justify-center overflow-hidden bg-canvas px-4 py-10">
      <RadarBackdrop />
      {/* z-10 不能少：画布是定位元素，同一层里它会盖在没定位的内容上面 */}
      <div className="relative z-10 w-full max-w-sm">
        <div className="mb-6 flex flex-col items-center gap-3 text-center">
          <Image src="/logo-128.png" alt="OpenStrm" width={56} height={56} className="size-14" unoptimized priority />
          <div className="space-y-1">
            <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
            {description && <p className="text-sm text-muted-foreground">{description}</p>}
          </div>
        </div>
        {/* 卡片浮在雷达背景上：一块厚玻璃，扫过去的光从底下透上来 */}
        <div className="glass-sheet rounded-[1.75rem] p-6">{children}</div>
        {footer && <div className="mt-4 text-center text-sm text-muted-foreground">{footer}</div>}
      </div>
    </div>
  );
}
