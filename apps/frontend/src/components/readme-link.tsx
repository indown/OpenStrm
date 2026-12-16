import { readmeUrl, type ReadmeSection } from "@/lib/readme";

/** 指到 README 某一节的链接，跟着装的版本走 */
export function ReadmeLink({ section, children }: { section: ReadmeSection; children: React.ReactNode }) {
  return (
    <a href={readmeUrl(section)} target="_blank" rel="noreferrer" className="text-brand hover:underline">
      {children}
    </a>
  );
}
