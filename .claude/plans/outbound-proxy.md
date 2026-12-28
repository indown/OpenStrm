# 设了 HTTPS_PROXY 还是连不上 TMDB（issue #15）

## 起因

2026-12-27 issue #15（飞牛 fnOS，Docker Compose，v2.34.0，镜像里 Node v24.24.0、axios 1.15.0）：

- compose 里设了 `HTTP_PROXY` / `HTTPS_PROXY`（大小写都设，指到一个支持 CONNECT 的 HTTP 代理），设置页 TMDB「检查连接」报「连不上 TMDB（ECONNRESET）。国内网络多半要走代理：给容器设 HTTPS_PROXY」。
- 再加 `NODE_USE_ENV_PROXY=1`，报错变成 `The property 'Host in options.headers' must match the request authority (PROXY_IP:7890). Received 'api.themoviedb.org'`。
- 同一个容器里 curl、Node 自己的 fetch 走代理都通；把 `dist/services/tmdb.js` 里的 axios 换成 `Axios.create({ proxy: false })` 再配 `NODE_USE_ENV_PROXY=1` 就好了。

2026-12-28 用户：「你分析一下是不是有这个 bug」。

## 分析：是 bug，文档里写的 HTTPS_PROXY 对常见的代理一直不管用

本机复现（会话临时目录里起一个只认 CONNECT 的小代理，把收到的请求首行记下来；Node v24.19.0、axios 1.15.0，请求的是 `https://api.themoviedb.org/3/authentication`，没带令牌，通了就是 401）：

| 配法 | axios 的结果 | 代理收到的 |
|---|---|---|
| 不设代理 | HTTP 401 | — |
| 只设 `HTTPS_PROXY` | `ECONNRESET`（socket hang up） | `GET https://api.themoviedb.org/3/authentication`（明文，不是 CONNECT） |
| 再加 `NODE_USE_ENV_PROXY=1` | `ERR_INVALID_ARG_VALUE`：Host in options.headers must match the request authority… | 什么都没收到 |
| `NODE_USE_ENV_PROXY=1` + axios `proxy: false` | HTTP 401 | `CONNECT api.themoviedb.org:443` |

和 issue 里三种现象一一对上。原因：

- axios 自己认 `HTTP(S)_PROXY`，但它对 https 地址的做法是把整条 URL 当路径、用明文 HTTP 发给代理，不向代理要 CONNECT 隧道。clash / mihomo / v2ray 这类代理的 HTTP 入口只认 CONNECT，收到这种请求就断开。能替客户端去连 https 的代理很少，所以照 `docs/config.md` 设了 `HTTPS_PROXY`，TMDB、Telegram、GitHub 更新检查这些 https 地址一样连不上。
- `NODE_USE_ENV_PROXY=1` 是让 Node 自己的全局 agent 走代理（会走 CONNECT）。axios 那边照样先把请求改成「发给代理」的样子，Node 再核对 Host 头，对不上。两套处理撞在一起。
- 后端里 axios 用得到处都是（20 个文件：115 / 夸克 / OpenList 客户端、TMDB、Telegram、PanSou、HDHive、更新检查……），没有哪一处自己配过代理或 agent，都受影响；不只是 TMDB。

## 方案

把「走代理」交给 Node 自带的实现，axios 不再自己处理（`apps/backend/src/lib/outbound-proxy.ts`）：

- 环境变量里设了代理（`HTTP_PROXY` / `HTTPS_PROXY`，大小写都认、小写优先；只设了 `ALL_PROXY` 的两种都走它）：给 axios 的默认配置装上带 `proxyEnv` 的 `http.Agent` / `https.Agent`（Node 24.5 起有：https 走 CONNECT 隧道、认 `NO_PROXY`、代理地址里的用户名密码会带上），同时 `proxy: false` 关掉 axios 自己的处理。agent 的参数照 Node 的全局 agent（keepAlive、空闲 5 秒关）。
- **只管 axios 发的请求**，和原来 axios 认代理的范围一样。fetch 发的（连本机 / 内网的 Emby、播放代理回源 Emby、115 上传、公网自检）照旧直连：让 fetch 也走代理的话，设了 `HTTP_PROXY`、又没把 Emby 写进 `NO_PROXY` 的人，播放代理就断了。所以没用 `http.setGlobalProxyFromEnv()`（它连 fetch 一起改）。
- 用户自己设了 `NODE_USE_ENV_PROXY=1` 的照样能用：axios 关了自己的处理，就不和 Node 打架了。
- 没设代理变量的什么都不动。Node 低于 24.5 的也不动（留着 axios 原来的处理，别把代理整个弄没了），启动日志里告警一句。只设了 socks 代理的同样告警（两边都不支持）。
- 装的时机：两个进程入口（`index.ts`、`proxy.ts`）的第一条 import 是 `lib/outbound-proxy.boot.ts`，赶在别的模块碰 axios 之前（`axios.create` 会把当时的默认值抄走；现在只有 Telegram 机器人一处，是运行时才建的）。API 进程的启动日志里写一行走的是哪个代理，地址里的用户名密码打码。
- 文档：`docs/config.md` 环境变量表那一行写清楚填 HTTP 代理的地址、不用再设别的变量、socks 不行。

### 不做

- 不加依赖（`https-proxy-agent` 之类）：Node 自带的够用。
- 不在设置页加「代理」一项：环境变量够了，issue 要的也是它。
- socks 代理不支持（原来也不支持）。

## 测试

- `lib/outbound-proxy.test.ts`（4 条）：环境变量怎么认（大小写、小写优先、没写协议的补上、`ALL_PROXY`、socks 不要）；日志里打码；装上 / 没设 / Node 太老 / 只有 socks 各自的结果，能恢复原样。
- `lib/outbound-proxy.itest.ts`（4 条）：对着本机一个假的代理真发请求——https 地址代理收到的是 `CONNECT host:443`，不是明文的 `GET https://…`；http 地址照旧经代理转；`NO_PROXY` 里的、只设了 `HTTPS_PROXY` 时的 http 地址不走代理；代理地址带用户名密码时 CONNECT 带 `Proxy-Authorization`。
- 真进程（见下）。

## 进度

- [x] 复现、分析
- [x] 实现、用例、文档
- [x] 真的后端进程走一遍（本机、假代理）
- [x] 评审（中等强度，这一块没有发现）
- [x] 提交、发 rc（2026-12-28，v2.35.0-rc.1）
- [ ] issue 上回复（草稿给了用户，手动贴）

## 实施记录（2026-12-28）

工作区里，没提交。新文件 `lib/outbound-proxy.ts`、`lib/outbound-proxy.boot.ts` 和两个用例文件；`index.ts`、`proxy.ts` 各加一条 import，`index.ts` 多一行启动日志；`docs/config.md` 一行。

修法先用临时脚本验过再写进仓库（同一个假代理）：大写变量、小写变量、另外还设了 `NODE_USE_ENV_PROXY=1`、`NO_PROXY` 命中、没设代理五种配法下，axios 的 https（TMDB 401）、跟着跳转的 https（GitHub releases/latest 200）、http、`axios.create` 出来的实例都对；fetch 只有用户自己设了 `NODE_USE_ENV_PROXY=1` 时才走代理。

## 真机验证（2026-12-28，本机）

**环境**：`scripts/lab.mjs db --empty` 的空库，`scripts/lab.mjs up` 起真的后端（127.0.0.1:4100，不是 `--fake`），启动时带 `HTTPS_PROXY` / `HTTP_PROXY`（大小写都设）指到会话临时目录里的假代理 `127.0.0.1:18990`（只认 CONNECT）。没有真账号、没有真令牌，不碰网盘。

| 场景 | 结果 |
|---|---|
| 启动日志 | 「出站请求按环境变量走代理：https 地址走 http://127.0.0.1:18990；http 地址走 http://127.0.0.1:18990；不走代理的：127.0.0.1,localhost」 |
| 设置页「检查连接」的接口（`POST /api/library/tmdb/check`，编的令牌） | 130 ms 回「令牌不对：TMDB 不认（HTTP 401）」——连上 TMDB 了；代理收到 `CONNECT api.themoviedb.org:443` |
| 同上，另外再设 `NODE_USE_ENV_PROXY=1`（issue 里的第二种配法） | 一样是 401，代理收到一条 CONNECT；没有 Host 头那个错 |

| 换成 `scripts/lab.mjs db` 的隔离库（带库里存的真 TMDB 令牌、真的夸克账号），只设 `HTTPS_PROXY` | 「检查连接」回「连上了，令牌可用」；网盘监控过门禁时代理收到 `CONNECT drive.quark.cn:443`，夸克的接口经代理是通的（细节在 account-health.md 2026-12-28 的真机一节） |

日志：几次启动后端日志里 0 条告警和报错。

没验的：真的 clash / mihomo（假代理的行为是照它们的写的：只认 CONNECT、收到明文的 https 请求就断）；Docker 镜像里跑；Telegram、GitHub 更新检查各自走一遍（和 TMDB 是同一个 axios 默认配置）。

收尾：lab 后端停了，假代理停了。lab 目录（中间换成过带凭据的隔离库）最后 `scripts/lab.mjs rm` 删了。

## 评审（2026-12-28，中等强度）

和订阅补集、监控那两处一起做的 `/code-review medium`：这一块没有发现。

## 发布（2026-12-28）

随 v2.35.0-rc.1 发出（`deb832f` fix(http)，发布提交 `0568a2a`，Docker Hub `640ce30d3b8f`）。发后拿镜像验过：镜像里是 Node v24.24.0（够 24.5），容器带 `HTTPS_PROXY` 启动时日志写了走哪个代理，夸克的请求确实去连代理了（代理端口没人听，回 ECONNREFUSED）。发布记录在 subscribe.md 末尾「发布（v2.35.0-rc.1）」。真的 clash / mihomo 没验，等 issue 里的人拿 rc 试。

随 v2.35.0 正式版发布（2026-12-28，发布提交 `f85887f`，Docker Hub `latest` = `aa6138d2d94f`）。记录在 subscribe.md 末尾「发布（v2.35.0 正式版）」。
