import type { Metadata } from "next";
import { DocsIndex } from "@/components/docs/docs-index";

export const metadata: Metadata = { title: "OpenStrm 帮助" };

export default function DocsIndexPage() {
  return <DocsIndex />;
}
