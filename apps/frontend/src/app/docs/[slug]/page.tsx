import type { Metadata } from "next";
import { DocView } from "@/components/docs/doc-view";
import { DOCS } from "@/lib/docs";

type Props = { params: Promise<{ slug: string }> };

// 静态导出：只有 docs/ 里的这几篇。页面只是个壳：正文要登录才看得到，登录以后从接口取（见 DocView），
// 不能在这里读文件画出来，画出来的东西会进构建出来的 HTML 和它的数据文件，谁都拿得到
export const dynamicParams = false;
export const generateStaticParams = () => DOCS.map((d) => ({ slug: d.slug }));

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  return { title: `${DOCS.find((d) => d.slug === slug)?.title ?? "帮助"} · OpenStrm 帮助` };
}

export default async function DocPage({ params }: Props) {
  const { slug } = await params;
  return <DocView key={slug} slug={slug} />;
}
