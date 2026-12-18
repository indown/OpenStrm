# 安装和升级

## 用哪一份 compose

只是部署的话不用克隆仓库，一个 `docker-compose.yml` 就够了。按有没有 Emby 选一份：

| 你的情况 | 用哪一份 | 装什么 |
|---|---|---|
| 还没有 Emby | [deploy/docker-compose.yml](../deploy/docker-compose.yml) | OpenStrm 和 Emby，要的话连资源搜索（PanSou）一起 |
| 已经有 Emby | [docker-compose.yml](../docker-compose.yml) | 只装 OpenStrm |

两份用的目录名相同，以后想换另一份，替换这个文件再 `docker compose up -d` 就行，数据都在。

镜像是 `indown/openstrm:latest`，支持 linux/amd64 和 linux/arm64。

机器上连不上 `raw.githubusercontent.com` 的，下面的 `curl` 换成用浏览器打开上面的链接，内容存成 `docker-compose.yml` 放进同一个目录。NAS 自带的 Docker 管理界面能新建 compose 项目的，把内容粘进去也一样。

## 连 Emby 一起装

```bash
mkdir openstrm && cd openstrm
curl -fsSLO https://raw.githubusercontent.com/indown/OpenStrm/main/deploy/docker-compose.yml
docker compose up -d
```

打开 `http://<机器 IP>:3000` 跟着页面走。Emby 不用先去它自己的网页里设置：走到 Emby 那一步，填一个用户名和密码，管理员就建好了；strm 目录也已经挂给它。

要改下面这些，在同一个目录建一个叫 `.env` 的文本文件，写上要改的那几行，再 `docker compose up -d` 一次，不用动 compose 文件：

| 变量 | 不写是 | 说明 |
|---|---|---|
| `OPENSTRM_PORT` | `3000` | 管理界面的端口 |
| `PLAYER_PORT` | `8091` | 播放器连的端口 |
| `EMBY_PORT` | `8096` | Emby 自己的网页 |
| `TZ` | `Asia/Shanghai` | 时区，定时任务按它算 |
| `PUID` / `PGID` | root | 用哪个用户跑，NAS 上填自己的（运行 `id` 能看到）。Emby 用同一个，nfo、海报才写得进 strm 旁边 |
| `COMPOSE_PROFILES` | 不装 | 写 `search`，连资源搜索（PanSou）一起装 |
| `PANSOU_PROXY` | 不走 | PanSou 用的代理，比如 `socks5://192.168.1.10:7890`。国内搜 TG 频道要用 |

端口前面可以带地址：写成 `127.0.0.1:3000`，就只有这台机器自己打得开。

网盘挂载在这台机器上的，把挂载目录也给 Emby：文件里 `emby` 那一段有一行写好的注释，去掉 `#`、改成自己的目录。末尾的 `rslave` 别漏，不然网盘重新挂载以后 Emby 那边跟不上。

### 机器有公网 IP 的

云服务器这类机器，装好的那一刻外面就打得开。管理界面的第一屏、刚装好的 Emby，都是谁先打开谁设密码，而 Docker 映射出来的端口常常不受 ufw 管。起之前先在 `.env` 里把这两个端口只绑在本机：

```
OPENSTRM_PORT=127.0.0.1:3000
EMBY_PORT=127.0.0.1:8096
```

在自己电脑上开一条 SSH 隧道，再打开 `http://localhost:3000` 跟着页面走：

```bash
ssh -L 3000:127.0.0.1:3000 -L 8096:127.0.0.1:8096 <服务器>
```

播放器连 `http://<公网 IP>:8091` 就够了，另外两个端口不用对外开。管理界面想从外面打开的，放到反代后面套上 https，见[放在反向代理后面](config.md#放在反向代理后面)。

只装 OpenStrm 的那份不读 `.env`，直接把文件里的 `3000:3000` 改成 `127.0.0.1:3000:3000`。

## 只装 OpenStrm

```bash
mkdir openstrm && cd openstrm
curl -fsSLO https://raw.githubusercontent.com/indown/OpenStrm/main/docker-compose.yml
docker compose up -d
```

时区默认 `Asia/Shanghai`。`PUID` / `PGID`、`LOG_LEVEL` 等可选项在文件里以注释写好了，要用就去掉 `#` 再 `docker compose up -d` 一次，各项说明见[环境变量](config.md#环境变量)。

再把 strm 目录挂给你的 Emby：给 Emby 的 compose 的 `volumes` 加一行，重启 Emby。左边是上面那个 `openstrm` 目录的完整路径：

```yaml
- /完整路径/openstrm/data:/strm
```

跟着页面走的话，这一行会写好给你抄。

## 不用 compose

```bash
docker run -d \
  --name openstrm \
  -p 3000:3000 \
  -p 8091:8091 \
  -e TZ=Asia/Shanghai \
  -v $(pwd)/data:/app/data \
  -v $(pwd)/config:/app/config \
  --add-host host.docker.internal:host-gateway \
  indown/openstrm:latest
```

## 让 AI 助手来装

Claude Code、Codex 这类能在你机器上跑命令的 AI 助手，可以替你装、替你升级，播不了的时候帮着查。把这句话发给它：

```
帮我装 OpenStrm，照这份说明做：https://raw.githubusercontent.com/indown/OpenStrm/main/skills/openstrm/SKILL.md
```

要升级、要查播不了，把前半句换掉就行。那份说明[打开就能看](../skills/openstrm/SKILL.md)，想先知道它会做什么的可以看一遍。装在 NAS、服务器上的，助手要能 SSH 过去，或者就在那台机器上跑。

- **它做的**：看机器上有什么、挑用哪一份 compose、起容器、给 Emby 加挂载、看日志。动手之前先说给你听，已经在跑的东西你答应了它才动。
- **你做的**：设管理密码、扫码、选目录、填 Emby 账号，都在网页上。Cookie、密码、令牌别发给它，它用不着。

装成 skill 的话，以后说一声「升级 OpenStrm」「这部片播不了」，它自己就知道去看哪份说明：

```bash
# 有 Node.js 的：它认得出你装了哪些助手，问过你再放
npx skills add indown/OpenStrm -g

# 没有的自己放。Claude Code 放在 ~/.claude/skills，Codex 放在 ~/.agents/skills
mkdir -p ~/.claude/skills/openstrm
curl -fsSL -o ~/.claude/skills/openstrm/SKILL.md https://raw.githubusercontent.com/indown/OpenStrm/main/skills/openstrm/SKILL.md
```

让它替你找片、转存、整理，走的是另一条路，见[智能体接入](agent.md)。

## 端口和目录

- `3000`：管理界面和 API
- `8091`：播放代理，播放器连这个端口，115 的片子才走直链
- `./data`：生成的 `.strm`，以及字幕、nfo 等随片下载的文件。Emby 挂的是同一个目录
- `./config`：只有一个 `openstrm.db`，账号、设置、任务、执行历史、登录凭据全在里面
- `./emby`、`./pansou`：一起装的 Emby 和 PanSou 自己的数据

日志走标准输出，`docker logs openstrm` 就能看，compose 里已经配了按大小轮转。镜像自带健康检查（`GET /api/health`，不用登录，返回状态、版本和运行时长），`docker ps` 能看到 healthy。

## 升级

升级前先在设置页点「下载备份」，然后：

```bash
docker compose pull
docker compose up -d
```

启动时会自动迁移数据库，不用手动操作。有没有新版本、改了什么，设置页最上面的「更新」一节能看到，见[检查更新](config.md#检查更新)。

## 回滚

`latest` 只跟正式版走。想用预发布版（`-rc.N`）或者退回旧版本，把 compose 里的镜像写成具体版本号，如 `indown/openstrm:v2.9.0`。

回滚要连库一起退：新版本可能已经改过库结构，按[备份与恢复](config.md#备份与恢复)换回升级前下载的那份备份。

## 从 v2.0.0 以前升级

- **先改目录名**：旧版 compose 用的是 `./strmData`。换用新文件前先 `mv strmData data`，否则容器会对着一个空目录，Emby 那边的媒体库也会跟着空掉。
- **配置要重新填**：v2 起配置存放在 SQLite，不再有 `config.json`，旧的不会自动导入。
- **302 的自定义规则**：v1 的 302 层是 nginx + emby2Alist，`constant.js` 里的配置不会自动导入。
  - `mediaPathMapping` 和 `routeRule` 在设置页「Emby」一节有对应的（[路径映射、播放路由规则](emby.md#两张规则表)），按 v2 的形式手动填一遍。
  - `clientSelfAlistRule` 解决的 Infuse 拖进度问题已经内置，不用配。
  - 其它规则（虚拟字幕、媒体库过滤、搜索增强、转码均衡等）没有对应的。
  - 挂载结构就是一个前缀对一个目录、用主流客户端播放的话，什么都不用填。
- **安全**：v0.2.4 及更早的版本用的 Next.js 有 [CVE-2025-66478](https://nextjs.org/blog/CVE-2025-66478)（React2Shell，CVSS 10.0，可导致远程代码执行），请尽快升级；那些版本若曾以未修复状态暴露在公网，建议轮换应用密钥。它影响的是使用 App Router 的 Next.js 15.x / 16.x，而且要有 Next.js 服务端在跑才能利用。v2 起生产镜像里没有 Next.js 服务进程（前端是静态导出，由后端直接托管），不受影响；锁定的 `next@15.4.8` 也是官方公告列出的 15.4.x 修复版本。
