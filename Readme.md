<div align="center">
  <img src="apps/frontend/public/logo.png" alt="OpenStrm Logo" width="200" height="200">
</div>

# OpenStrm

一个开源的 **Strm 生成工具**：把 115、夸克、OpenList、CloudDrive2 上的影视目录同步成本地 `.strm`，交给 Emby 这类媒体服务器播放；115 的不用挂载网盘，播放时直接 302 到网盘直链。

> 还在用 v0.2.4 或更早版本的请尽快升级：当时用的 Next.js 有可远程执行代码的漏洞（CVE-2025-66478），v2 起不受影响。详见[安装和升级](docs/install.md#从-v200-以前升级)。

## 📦 安装

### 先看你要装什么

| 你的情况 | 要装的 | 播放器连哪 |
|---|---|---|
| 115 + Emby | OpenStrm、Emby，**不用挂载网盘** | OpenStrm 的 8091 |
| 夸克或别的网盘 + Emby | 再加 OpenList（strm 写它的 `/d/` 地址），或者用 CloudDrive2 / rclone 挂载 | Emby 自己的端口 |
| 已经用 CloudDrive2 / rclone 挂好了 | 只加 OpenStrm，挂载不用动 | 115 要走直链的连 8091，别的照旧 |
| Jellyfin、Plex | 挂载，或者 OpenList。302 直链按 Emby 的接口做的，没在它们上面验过 | 各自的端口 |

### 用 Docker 装

不用克隆仓库，一个 `docker-compose.yml` 就够了。

**还没有 Emby：连 Emby 一起装**

```bash
mkdir openstrm && cd openstrm
curl -fsSLO https://raw.githubusercontent.com/indown/OpenStrm/main/deploy/docker-compose.yml
docker compose up -d
```

**已经有 Emby：只装 OpenStrm**

```bash
mkdir openstrm && cd openstrm
curl -fsSLO https://raw.githubusercontent.com/indown/OpenStrm/main/docker-compose.yml
docker compose up -d
```

**让 AI 助手来装**：用着 Claude Code、Codex 这类能跑命令的助手的，把这句话发给它

```
帮我装 OpenStrm，照这份说明做：https://raw.githubusercontent.com/indown/OpenStrm/main/skills/openstrm/SKILL.md
```

它看机器、挑上面的一份、起容器，动手之前先说给你听；设密码、扫码还是你自己在网页上做。装好以后要升级、播不了，也可以找它，见[让 AI 助手来装](docs/install.md#让-ai-助手来装)。

改端口、时区，用自己的用户身份跑（NAS 上常要），连资源搜索一起装，连不上 GitHub 时怎么拿到文件，升级和回滚，都在[安装和升级](docs/install.md)。镜像是 `indown/openstrm:latest`，支持 linux/amd64 和 linux/arm64。

### 第一次用

打开 `http://<机器 IP>:3000`，跟着页面走：先设一个管理密码，再把网盘、片库目录、Emby、播放器四处挨个接通，直到第一部片放出来。

- 115 直接扫码，登录成功自己往下走。Emby 的地址会自己找，用管理员账号登录一次就换好密钥，账号密码不保存；刚装好、还没设过的 Emby，直接在这里给它建管理员。
- 网盘挂没挂载都行：115 默认让播放器直接从网盘取，不用挂载；已经用 rclone、CloudDrive2、OpenList 挂好的，选「我已经把网盘挂载给 Emby 了」，填错了目录它会去 Emby 那边帮你找。
- 要给 Emby 加挂载的时候，页面上会给出那一行，改好 compose 重启 Emby，不用回来点。
- 做到一半可以关掉，再打开接着做。点「先不接，进管理界面」跳过的，任务页上有「接着接」。

**播不了的时候**，设置页 Emby 一节的「播放体检」（或者 ⌘K 搜「体检」）把这四处重新查一遍，断在哪一处会标红，旁边是修的办法。

不想跟着走、要自己配的，见[网盘账号和同步任务](docs/accounts.md#新建任务)。

## 🚀 能做什么

- **同步**：网盘目录生成本地 strm，字幕、nfo、海报直接下到本地；手动跑或按 cron 定时，115 和夸克还能盯着网盘的变化随时补上。见[网盘账号和同步任务](docs/accounts.md)
- **115 不挂载也能播**：播放器连 OpenStrm 的播放代理，302 到 115 直链，流量不经过这台机器。见 [Emby 和播放](docs/emby.md)
- **找片和转存**：贴分享链接看内容、转存、追更；接上 PanSou 按片名搜网盘分享和磁力；收藏夹给收藏的分享建索引，几百部的大包也能搜到每一部；还没上线的片先订上，上线后自动入库；115 云下载。见[找片、转存和追更](docs/find.md)
- **整理与命名**：按 TMDB 识别，在网盘上改名、归到媒体服务器认的目录，本地 strm 跟着挪；先预览再执行，做过的能撤销。见[整理与命名](docs/organize.md)
- **元数据双向同步**（115）：Emby 写在本地的 nfo、海报、字幕传上网盘，不再被当成多余的删掉
- **复制到本地硬盘**：经 OpenList 或 CloudDrive2，把网盘上的片子复制到别的存储
- **失败说清楚**：同步失败按原因归类，每一类写着下一步；整轮都会失败的直接停下
- **Telegram 机器人**：通知，发链接就下载、转存，搜资源，订阅。见 [Telegram 机器人](docs/telegram.md)
- **智能体接入（MCP）**：Claude Code、Codex、claude.ai、ChatGPT 这些 AI 客户端能查任务、搜资源、转存、整理；分权限档，每次调用都有记录。见[智能体接入](docs/agent.md)
- **轻量**：一个容器、一个 SQLite 库文件；默认不联网，检查更新要自己打开

## 📖 文档

- [安装和升级](docs/install.md)
- [网盘账号和同步任务](docs/accounts.md)
- [Emby 和播放](docs/emby.md)
- [找片、转存和追更](docs/find.md)
- [整理与命名](docs/organize.md)
- [Telegram 机器人](docs/telegram.md)
- [智能体接入（MCP）](docs/agent.md)
- [配置和维护](docs/config.md)

装好以后，管理界面侧栏底部的「帮助」打开的就是这几篇，和装的版本对得上，连不上 GitHub 也能看。

## ✨ 为什么做这个软件

希望此项目能帮助大家更简单地建自己的 strm 库。目标是：**开放、简洁、可改造**。

本项目参考或依赖以下项目：

- [p115client](https://github.com/ChenyangGao/p115client/)
- [Alist](https://github.com/alist-org/alist)
- [Openlist](https://github.com/OpenListTeam/OpenList)
- [embyExternalUrl](https://github.com/bpking1/embyExternalUrl)
- [rclone](https://github.com/rclone/rclone)
- [PanSou](https://github.com/fish2018/pansou)（资源搜索，可选）

## 📄 许可证

本项目采用 [MIT License](LICENSE) 许可证。

界面自带的等宽字体不在 MIT 的范围内：`apps/frontend/public/fonts/` 下的 `jetbrains-mono-latin-*.woff2` 是 JetBrains Mono，按 SIL Open Font License 1.1 分发，许可证原文和字体放在一起（[OFL.txt](apps/frontend/public/fonts/OFL.txt)）。

## 💬 交流群组

欢迎加入我们的 Telegram 群组进行交流讨论：

[![Telegram Group](https://img.shields.io/badge/Telegram-OpenStrm%20Group-blue?style=for-the-badge&logo=telegram)](https://t.me/OpenStrmGroup)

## 🤝 贡献

欢迎提交 Issue 和 Pull Request。本地开发、从源码构建镜像、测试分层、方案文件、评审和真机测试的规范在 [CONTRIBUTING.md](CONTRIBUTING.md)；用 AI 助手写代码的话，它会先读 [CLAUDE.md](CLAUDE.md)。

## ⚠️ 免责声明

本项目仅供学习和研究使用。请确保你遵守相关的法律法规和服务条款。
