/**
 * 界面里指到 README 某一节的链接。
 *
 * 装的是哪一版就看哪一版的说明。用到的锚点都登记在这里，readme.test.ts 逐个核对 Readme.md 里还有没有：
 * 以前文案只写一句「见 README」，README 删掉了 PanSou 那段 compose，设置页还让人去那里找。
 */
const REPO_URL = "https://github.com/indown/OpenStrm";

export const README_ANCHORS = {
  env: "环境变量",
  emby302: "-emby-302-直链",
  webClients: "网页客户端claudeaichatgpt与公网部署",
  agentSubdomain: "进阶管理界面不放公网给智能体单独一个子域名",
} as const;

export type ReadmeSection = keyof typeof README_ANCHORS;

export function readmeUrl(section: ReadmeSection, version = process.env.NEXT_PUBLIC_APP_VERSION ?? ""): string {
  // 自己构建的镜像版本号是 dev，没有对应的 tag
  const ref = /^\d+\.\d+\.\d+/.test(version) ? `v${version}` : "main";
  return `${REPO_URL}/blob/${ref}/Readme.md#${encodeURIComponent(README_ANCHORS[section])}`;
}
