import { docHref, type DocSection } from "@/lib/docs";

/** 指到帮助文档某一节。新标签页打开：别把正在填的页面关掉 */
export function DocLink({ section, children }: { section: DocSection; children: React.ReactNode }) {
  return (
    <a href={docHref(section)} target="_blank" rel="noreferrer" className="text-brand hover:underline">
      {children}
    </a>
  );
}
