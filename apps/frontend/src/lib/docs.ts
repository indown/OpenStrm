/**
 * 帮助文档：仓库根目录 docs/ 下的几篇 Markdown。在 GitHub 上直接能读，构建时也打进前端的 /docs，
 * 和装的版本对得上，连不上 GitHub 也能看。界面里的帮助链接都指到这里。
 *
 * 标题的锚点按 GitHub 的算法生成，同一个 #锚点 两边都能跳。用到的锚点登记在 DOC_LINKS，docs.test.ts 逐个核对还在不在。
 */

const REPO_URL = "https://github.com/indown/OpenStrm";

export interface DocEntry {
  slug: string;
  title: string;
  /** 目录页上的一句话 */
  summary: string;
}

/** 顺序就是目录的顺序 */
export const DOCS: readonly DocEntry[] = [
  { slug: "install", title: "安装和升级", summary: "用哪一份 compose、.env 里能改什么、升级和回滚" },
  { slug: "accounts", title: "网盘账号和同步任务", summary: "四种账号能做什么、任务怎么填、网盘监控、strm 管理" },
  { slug: "emby", title: "Emby 和播放", summary: "播放器连哪个地址、302 直链、挂载、播不了怎么查" },
  { slug: "find", title: "找片、转存和追更", summary: "资源搜索、追更、订阅、收藏夹、云下载、复制" },
  { slug: "organize", title: "整理与命名", summary: "按 TMDB 在网盘上改名归档、命名模板、探测编码" },
  { slug: "telegram", title: "Telegram 机器人", summary: "通知、发链接下载转存、命令" },
  { slug: "agent", title: "智能体接入（MCP）", summary: "令牌和权限档、各家客户端怎么连、放到公网" },
  { slug: "config", title: "配置和维护", summary: "管理密码、设置页、环境变量、备份、反向代理" },
];

/** 界面里指到文档某一节的地方：哪一篇、哪个标题 */
export const DOC_LINKS = {
  env: ["config", "环境变量"],
  emby302: ["emby", "115 的 302 直链"],
  playback: ["emby", "播不了怎么查"],
  otherServers: ["emby", "Jellyfin、Plex、Kodi"],
  webClients: ["agent", "网页客户端（claude.ai、ChatGPT）与公网部署"],
  agentSubdomain: ["agent", "进阶：管理界面不放公网，给智能体单独一个子域名"],
} as const satisfies Record<string, readonly [string, string]>;

export type DocSection = keyof typeof DOC_LINKS;

/**
 * GitHub 给标题生成锚点的规则：小写，去掉字母、数字、连接符、连字符、空格以外的字符，空格换成连字符。
 * 重名的由 headingSlugs 往后加 -1、-2
 */
export const slugOf = (heading: string): string =>
  heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "")
    .replace(/ /g, "-");

/** 一篇里所有标题的锚点，按出现的顺序 */
export function headingSlugs(headings: string[]): string[] {
  const seen = new Map<string, number>();
  return headings.map((h) => {
    const slug = slugOf(h);
    const n = seen.get(slug) ?? 0;
    seen.set(slug, n + 1);
    return n === 0 ? slug : `${slug}-${n}`;
  });
}

export const docHref = (section: DocSection): string => {
  const [slug, heading] = DOC_LINKS[section];
  return `/docs/${slug}#${slugOf(heading)}`;
};

/** 仓库里的文件跟着装的版本走；自己构建的版本号是 dev，没有对应的 tag，指到 main */
export function repoFileUrl(file: string, version = process.env.NEXT_PUBLIC_APP_VERSION ?? ""): string {
  const ref = /^\d+\.\d+\.\d+/.test(version) ? `v${version}` : "main";
  return `${REPO_URL}/blob/${ref}/${file}`;
}

/**
 * 文档里的链接换成界面里的地址：别的篇 → /docs/篇名，仓库里的文件 → GitHub 上对应版本的那一份，外面的原样。
 * external 的在新标签页打开
 */
export function docTarget(href: string, version?: string): { href: string; external: boolean } {
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return { href, external: true };
  if (href.startsWith("#")) return { href, external: false };
  const [file = "", hash = ""] = href.split("#");
  const doc = /^(?:\.\/)?([a-z0-9-]+)\.md$/.exec(file);
  if (doc) return { href: `/docs/${doc[1]}${hash ? `#${hash}` : ""}`, external: false };
  // docs/ 下的相对路径换成仓库根目录下的
  const repoPath = new URL(file, "https://repo.invalid/docs/").pathname.replace(/^\//, "");
  return { href: repoFileUrl(repoPath, version) + (hash ? `#${hash}` : ""), external: true };
}
