---
name: openstrm
description: 安装、升级、排查 OpenStrm（自部署工具：把 115、夸克、OpenList、CloudDrive2 上的影视目录生成 strm，给 Emby 播放）。用户说「装 OpenStrm」「搭一套 115 + Emby」「升级 OpenStrm」「strm 播不了」「Emby 提示没有兼容的流」「忘了 OpenStrm 的密码」「把 OpenStrm 接到 AI 客户端」时用。日常的搜资源、转存、整理、同步不归它，用 OpenStrm 的 MCP 工具。
license: MIT
compatibility: 要能在装 OpenStrm 的那台机器上运行命令（就在本机，或者 SSH 已经通了），那台机器上有 Docker 和 compose。
---

# 安装、升级、排查 OpenStrm

OpenStrm 把网盘上的影视目录变成本地的 `.strm` 给 Emby 播。一个容器，两个端口：3000 是管理界面；8091 是播放代理，播放器连它，115 的片子才走直链。

机器上的事你来做：看环境、放 compose、起容器、改挂载、看日志。网页上的事用户自己做：设密码、扫码、选目录、填 Emby 账号。装好以后管理界面有一步步的引导，把用户带到那里就行。

这里写的是顺序和分寸，细节在[文档](#文档)里。命令按 Linux、按默认端口写，别的系统、换过端口的照着换。

## 规矩

- **密码、Cookie、密钥、令牌不经过你。** 不问用户要，不替他填，别让它们出现在对话里。
  - 管理密码由用户在网页上设。`POST /api/auth/setup` 不用登录就能设，别调：设了他就登不上了。
  - `config/openstrm.db` 里有网盘 Cookie，别打开，也别拷到别的机器上。
  - 看别的容器用 `docker inspect --format` 只取要的几项。整份打出来会带上环境变量里的口令。
- **已经在跑的东西，先问再动。** 用户的 Emby、挂载、反代、别的容器：说清楚改哪个文件的哪一行、要重启谁、正在看片的会断，他答应了再做。改之前把原文件拷一份。
- **不删东西。** 不用 `down -v`、`prune`，不删 `config`、`data` 和 Emby 的目录，不替人删容器重建。
- **不顺手多做。** 端口被占就换一个端口，别去停占着它的程序。115 不用挂载网盘，别装 rclone、CloudDrive2、OpenList。防火墙、路由器端口、公网访问都不动，用户要才做。
- **镜像只用 compose 里写的那几个。** 拉不动就说清楚是连不上镜像仓库，让用户选走代理还是配镜像加速，别自己换成别处的镜像。

## 安装

### 1. 先看，别动手

装在 NAS、服务器上的，先确认 SSH 通，下面的命令都在那台机器上跑。

```bash
docker version --format '{{.Server.Version}}'; docker compose version --short
docker ps -a --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}'
(ss -ltn 2>/dev/null || netstat -an | grep LISTEN) | grep -E '[:.](3000|8091|8096)[^0-9]'
curl -s -m 3 http://127.0.0.1:8096/System/Info/Public
mount | grep -i -E 'rclone|clouddrive|cloudfs|fuse\.'
id; uname -sm; df -h .
```

看出这几件事：

- **装过没有**：有用 `indown/openstrm` 镜像的容器，就是装过了，去看[升级](#升级)或者[播不了](#播不了)，别再装一份。
- **有没有 Emby**：容器里的、直接装在系统里的都算。Jellyfin 也用 8096，上面那个接口回的 `ProductName` 写着 Jellyfin 的不是 Emby。
- **哪几个端口被占了**，网盘挂没挂载、挂在哪。
- **Docker 能不能用**：没装的，或者提示没权限要 `sudo` 的，告诉用户，由他决定怎么办。

### 2. 定下来，说给用户听

| 机器上 | 用哪一份 compose |
|---|---|
| 没有 Emby | `deploy/docker-compose.yml`，OpenStrm 和 Emby 一起装 |
| 已经有 Emby | `docker-compose.yml`，只装 OpenStrm |
| 用 Jellyfin、Plex | `docker-compose.yml`。先告诉用户：它们没有 115 直链，要把网盘挂载给它们才能播 |

要问用户的只有这几样，他说过的不再问，别的用默认：

- **片子在哪家网盘**。115 以外的要 OpenList 或者挂载，照 `Readme.md`「先看你要装什么」那张表说给他听，他选。
- **装在哪个目录**。生成的 strm、配置都在这个目录里面，不用另外问。
- **要不要连按片名搜资源（PanSou）一起装**。只有 `deploy/` 那份带着它，装另一份的不问。

家里的机器在路由器后面，装好就是局域网里都能打开、外面打不开，这个不用问。云服务器那种自己就有公网 IP 的（`ip -4 addr` 里看得到）不一样：管理界面的第一屏、刚装好的 Emby，都是谁先打开谁设密码，Docker 映射出来的端口又常常不受 ufw 管。照 `docs/install.md` 的「机器有公网 IP 的」，先把 3000 和 8096 只绑在本机再起，用户走 SSH 隧道进去设好，之后开不开由他定。

动手之前用几句话说清楚：装哪几样、在哪个目录、用哪几个端口、动不动他已经有的东西。他说行再往下。

### 3. 装

上一步选的是哪一份，就下载哪一份，存下来都叫 `docker-compose.yml`：

- 连 Emby 一起装：https://raw.githubusercontent.com/indown/OpenStrm/main/deploy/docker-compose.yml
- 只装 OpenStrm：https://raw.githubusercontent.com/indown/OpenStrm/main/docker-compose.yml

```bash
mkdir -p ~/openstrm && cd ~/openstrm && ls -A       # 要是空的。有东西就停下来看看是什么，别盖掉
curl -fsSLO <上面的地址>
docker compose config -q && docker compose up -d    # 要改端口、用户的，改好再跑这一行
```

- compose 文件用下载的原样，别凭记忆写一份。
- `deploy/` 那份要改的写进同目录的 `.env`，能写哪些在文件开头列着：端口、`PUID` / `PGID`、`COMPOSE_PROFILES=search`（连 PanSou 一起装）。
- 根目录那份不读 `.env`，写了也不起作用，都直接改文件：端口改 `ports`，`PUID` / `PGID` 那两行去掉 `#` 再填。8091 换成了别的，环境变量再加一条 `PLAYER_PORT=换成的端口`。
- NAS 上写 `PUID` / `PGID`，用管文件的那个用户的。用户自己有 Emby 的，填 Emby 用的那个，nfo、海报才写得进去。查它只取这几个变量：
  ```bash
  docker inspect <容器> --format '{{range .Config.Env}}{{println .}}{{end}}' | grep -E '^P?[UG]ID=.'
  ```
- 连不上 raw.githubusercontent.com 的，请用户用浏览器打开那个地址，把内容贴过来。

### 4. 看起没起来

```bash
docker compose ps                              # 都在跑，openstrm 是 healthy（头半分钟是 starting）
curl -s http://127.0.0.1:3000/api/health       # {"status":"ok","version":"…"}
curl -s http://127.0.0.1:3000/api/auth/setup   # "pending":true 是还没设管理密码
```

没起来的看 `docker compose logs openstrm`。

### 5. 交给引导

告诉用户打开 `http://<机器的局域网 IP>:3000`，别给 localhost、也别给 172 开头的容器地址。让他现在就去：第一屏设管理密码，然后跟着走，扫码登 115、选片库目录、接 Emby、在播放器里放一部。接 Emby 的时候，他自己原来的那台用他的 Emby 管理员账号登录，一起装的那台是新的、在这里给它建一个。

引导里要在机器上动手的只有一样：用户自己的 Emby 看不到 strm 目录，或者读不到网盘的挂载。页面会给出要加的那一行，让他贴给你，然后：

1. 找到 Emby 的 compose 文件和现有的挂载：
   ```bash
   docker inspect <容器> --format '{{index .Config.Labels "com.docker.compose.project.config_files"}}{{range .Mounts}}{{println}}{{.Source}} -> {{.Destination}}{{end}}'
   ```
2. 说清楚加哪一行、要重启 Emby，他答应了再改。看文件只看 `volumes` 那一段，别处常写着口令。网盘的挂载目录末尾要带 `:rslave`，漏了的话网盘重新挂载以后 Emby 跟不上；strm 目录不用带。
3. `docker compose up -d <服务名>`，再 `docker exec <容器> ls <容器里的路径>` 看一眼。页面自己会往下走。

第一行是空的，说明它不是用 compose 起的（NAS 界面里建的、`docker run` 的），加挂载要重建容器：让用户在原来建它的地方加。

播放器里的服务器地址填 `http://<机器 IP>:8091`，不是 8096。片子放出来才算装完；日志里有 `302 到 115 直链`，说明走的是直链。

## 升级

1. `curl -s http://127.0.0.1:3000/api/health` 看现在是哪一版，到 https://github.com/indown/OpenStrm/releases 看中间改了什么，要用户动手的先告诉他。v2.0.0 以前的目录名和配置都变过，先看 `docs/install.md` 的「从 v2.0.0 以前升级」。
2. 在 compose 那个目录里：
   ```bash
   docker compose pull openstrm &&
   docker compose stop openstrm &&
   cp -a config "config.bak-$(date +%F-%H%M%S)" &&
   docker compose up -d openstrm
   ```
   - 带上服务名。不带的话一起装的 Emby 也会升级。
   - 先停再拷：库开着的时候拷，可能拷到一半。
   - 这几条要连着，备份没成就别往下走：新版一起来就会改库，没有备份就退不回去了。没成的用 `docker compose start openstrm` 把旧的起回来（别用 `up`，那会起新的），再看是磁盘满了还是没权限。
3. 再看一次 `/api/health`。起不来的看日志，要退回去按 `docs/install.md` 的「回滚」，库要跟着一起退。

镜像写死了版本号的，先问用户是不是故意的。不是用 compose 起的，让他在原来建它的地方换镜像版本，挂到 `/app/config`、`/app/data` 的两个目录照旧。

## 播不了

先请用户做一次**播放体检**：管理界面「设置」→「Emby」→「播放体检」。它把网盘、片库目录、Emby、播放器四处查一遍，断在哪一处会标红，旁边写着怎么修。让他把标红的那处念给你听：网页上能点的他点，要动机器的你来。

同时你能在机器上看的，在 compose 那个目录里跑：

```bash
docker ps -a --filter name=openstrm --format '{{.Status}}'
curl -s http://127.0.0.1:8091/System/Info/Public      # 回 Emby 的版本：代理和 Emby 都通。回 500 加 ECONNREFUSED：代理在，连不上 Emby
find data -name '*.strm' | head -3                    # 生成了没有。cat 一个看里面写的是什么路径
docker exec <Emby 容器> ls /strm                       # Emby 看不看得到同一个目录
docker logs --since 10m openstrm 2>&1 | grep -E '直链|直连|回源|连不上'    # 请用户先放一次再看
docker exec openstrm netstat -tn | grep ':8091 '      # 请用户点开片子的那会儿跑：播放器连没连到 8091
```

| 放一次，日志里 | 多半是 | 怎么办 |
|---|---|---|
| 什么都没有，也没有播放器连着 8091 | 播放器连的是 Emby 的 8096，或者防火墙没放行 8091 | 改播放器里的服务器地址。防火墙先问用户 |
| 什么都没有，可是有播放器连着 8091 | strm 里写的路径对不上任务现在的前缀（换过前缀，旧的没跟着改）；任务没开 302；播放路由规则把这个播放器交给了 Emby | 前一种到「strm 管理」的「工具」里「修正」；后两种看任务的开关、「设置」→「Emby」的规则表 |
| 只有 `PlaybackInfo 已改写为直连` | 播放器没来取流。v2.31.0 以前的版本取走了也常常不记，分不出来，先升级再看 | 换一个播放器试，能放就是那个播放器的问题 |
| `未取到直链，回源` | 看后面的 `reason`：`not-found` 是网盘上没有这个文件了，`no-account` 是任务用的账号不在了，`no-url` 是 115 没给地址 | 前一种跑一次同步，后两种看「账户」页 |
| `302 解析失败，回源` | 访问 115 出错，看后面的 `err`。写着 `ECONNREFUSED`、`ETIMEDOUT`、`ENOTFOUND` 这类的，是这台机器连不上 115；别的多半是登录失效或者被限制了 | 连不上的查这台机器的网络、DNS 和代理；登录失效的「账户」页会标出来，让用户重新扫码 |
| `302 到 115 直链`，还是放不了 | 播放器解不了这个格式。直链放的是原片，不转码 | 换播放器，或者照 `docs/emby.md` 把网盘挂载给 Emby 让它转码 |

片子是夸克或者别的网盘的、任务关着 302 的，不走直链，靠 Emby 自己读文件：看 strm 里写的路径在 Emby 容器里打不打得开。

修完请用户再放一次，以放出来为准。

## 别的

- **忘了管理密码**：`docker exec openstrm reset-password`。它把新密码打在终端上，所以让用户自己跑，别由你跑。
- **同步失败**：「任务」页按原因归了类，每一类写着下一步。
- **接到 AI 客户端**：让用户在「设置」→「智能体接入」打开开关、新建令牌，弹框里有各家现成的命令，他自己粘到终端里运行，令牌不用给你。接好以后搜资源、转存、整理、同步都用那些工具。

## 文档

| 查什么 | 文件 |
|---|---|
| 按网盘和播放器分，该装哪几样 | `Readme.md` |
| 两份 compose、`.env`、升级、回滚 | `docs/install.md` |
| 播放器连哪个地址、302、挂载、播不了 | `docs/emby.md` |
| 账号、任务怎么填、网盘监控、同步失败 | `docs/accounts.md` |
| 环境变量、备份恢复、反向代理、管理密码 | `docs/config.md` |
| 接到 AI 客户端、放到公网 | `docs/agent.md` |
| 找片转存和追更、整理、Telegram | `docs/find.md`、`docs/organize.md`、`docs/telegram.md` |

地址是 `https://raw.githubusercontent.com/indown/OpenStrm/<版本>/<文件>`。还没装的，`<版本>` 写 `main`；装好的写它自己的版本，`/api/health` 里看到 `2.31.0` 就写 `v2.31.0`，说法才对得上。v2.31.0 以前没有 `docs/`，内容都在 `Readme.md` 里。连不上 GitHub 就从容器里读，是同样的几篇：`docker exec openstrm cat /app/docs/install.md`（v2.31.1 和更早的镜像里没有这个目录）。管理界面的「帮助」也是它们，要登录才看得到，那是给用户看的。
