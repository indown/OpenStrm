# 智能体接入（MCP）

让 AI 客户端通过 [MCP](https://modelcontextprotocol.io) 调用 OpenStrm：说一句「把这个分享转存到电视剧任务，整理好」「电影任务跑一下同步，跑完告诉我失败了哪些」「整理一下动漫任务，认不准的列给我看」，由它去调工具。

- 要它替你安装、升级、查播不了的，不用接这个，见[让 AI 助手来装](install.md#让-ai-助手来装)。
- 装在自己电脑、服务器上的客户端（Claude Code、Codex、Open WebUI 这些）：建一个令牌，照[连接本地客户端](#连接本地客户端)填。
- claude.ai、ChatGPT：要有公网 https 地址，见[网页客户端](#网页客户端claudeaichatgpt与公网部署)。

## 开启

设置页「智能体接入」一节，打开开关并保存；再「新建令牌」（要再输一次登录密码），每个客户端单独建一个。

令牌只显示一次，库里只存哈希。用不到了就在设置页撤销，怀疑泄露就「全部撤销」。改密码不会让令牌和已连接的网页客户端失效，改密码页上可以勾「同时撤销」把它们一起收回。

## 权限档

| 档 | 能做什么 |
|---|---|
| 只读 | 查任务、同步进度和记录，搜资源，逛收藏夹，看网盘目录、分享内容、云下载列表、复制队列、整理清单、追更、订阅、strm 体检 |
| 日常 | 再加：开始 / 取消同步，收藏分享，转存分享，添加 / 取消云下载，重试失败的复制，事后归档复制好的源文件，把网盘上的目录 / 文件收进暂存区，整理的预览 / 改清单 / 执行 / 撤销，追更的检查和修改，订阅还没上线的片和确认它找到的候选，修正 strm |
| 完全 | 再加：删 strm，按网盘重建 strm，删追更和订阅，清理归档，取消云下载时连下载到网盘的文件一起删，执行带删除项的整理 |

- 整理清单里给冲突选「删掉 / 覆盖」日常档就能做，只是改清单；清单里有删除项时，没有完全档的它执行不了，会请你在整理页点执行。
- 只读令牌根本看不到会改网盘的工具。
- 账号 Cookie、设置、备份这些永远不对令牌开放。

## 工具集

五组：同步，搜资源 / 收藏 / 转存与云下载（收藏夹、复制的队列也在这一组），整理，追更和订阅，strm 管理。可以只开需要的几组，工具少了本地小模型选得更准。

选「全部」记下的是当时的那几组：以后的版本加了新的一组，要回来勾上才能用。手建的令牌点「修改」，网页客户端在「已连接的客户端」里点「改权限」，改完立即生效。

## 动手之前问不问你

- 执行 / 撤销整理、作废你改过的整理清单、删除类操作之前，支持的客户端会先弹一个确认框，这一步模型插不上手。要客户端用 2026-07-28 版的 MCP 协议、并且声明支持确认框（elicitation）才会弹。
- 有的客户端说自己能弹，其实没给你看，马上就替你回了（手机上的 ChatGPT 就是这样）。OpenStrm 认得出来，改成在对话里问你：它把要做的事原样告诉你，你同意了它再调一次才做，没等你回话就重试的不算；动网盘的还会告诉你也可以到 OpenStrm 的哪一页自己点。「最近调用」里这种记成「没弹出框」。
- 用老协议的客户端，确认就在对话里做：工具描述要求它先征得你同意，执行整理还要带上你看过的那一版清单。
- 转存、云下载这类改网盘的操作，调用前会先征得你同意，看客户端：Claude Code、Codex 默认会问，Open WebUI 默认不问。
- 每次调用都有记录：设置页「最近调用」里能看到哪个令牌、从哪个 IP 调了什么、成没成；被挡下的越权调用也记。

## 它能帮你做的

### 整理

它看得到整理清单（认不出、把握不大、有冲突的排在前面），能去 TMDB 找对的那部、改季和集偏移、给冲突选办法，再把一段 OpenStrm 自己写的摘要（`confirmText`）给你看。你点头后它才执行；执行时要带上你看过的那一版清单的编号（`planVersion`），清单后来又变过（比如你在界面上改了）就会被拒，得重新给你看。执行过的能撤销。

### 找片入库

支持 MCP prompts 的客户端里多一个「找片入库」命令（Claude Code 里是 `/mcp__openstrm__find_and_save`）。给个片名，它照「确认片名 → 搜资源 → 挑几个候选 → 看分享内容 → 你同意后转存并整理」一步步来，剧集还会问要不要追更。收藏夹里有的，它会先看这部有哪几个版本、你本地是不是已经有了。

只读令牌走到看分享内容为止，把预填好的转存框链接给你。令牌要有「搜资源 / 收藏 / 转存与云下载」那一组才有这个命令。

### 收藏夹

三个命令：

- **收藏纠错**：没认出、认得没把握的，它看目录名和文件名判断是哪一部、去 TMDB 核对，列成表给你看，你同意后改。
- **失效找回**：失效分享里有哪些作品，逐部在收藏夹别处、网上找替代，你同意后收下。
- **补全剧集**：给个剧名，对比你本地有的季和收藏夹里的，缺的你同意后转存。

平时也会用到收藏夹的工具：

- `library_search` 瞬间搜收藏夹，`resource_search` 的结果里也先带上收藏夹的前几条；条目里带着链接和目录 id，能直接 `share_inspect` 看内容、`share_save` 转存。
- `library_works` 按作品逛，能按名字、年份、类型、国家 / 地区筛，比如「韩剧」「科幻片」；也能一次对一份片单，逐个说有没有。类型、国家 / 地区是认出来以后从 TMDB 补的，以前认过的在后台慢慢补上，不用重认。
- `library_work` 看一部作品在收藏夹里的全部版本、你本地是不是已经有了（本地 strm 目录里认得出的、从收藏夹存过的；没整理过的目录认不出），剧一季一个目录的一次存全季。
- `library_add` 把分享收进来，一次能好几个；`library_match` 改认错 / 没认出的，改之前先列给你看；`library_sources` 看收藏的分享、哪些失效了、里面有哪些作品。

### 复制和归档

转存、云下载可以要这一次也复制，任务没开复制也行，不说就按任务上的开关；任务开着复制的没法这一次不复制（和界面一样，网盘监控也会把新文件交给复制）。

- **复制到哪**：只能选任务上或设置页填的目标目录，以及它们下面的目录。目标目录下按类型分了子目录（比如 tv / movie）的，它会先用 `drive_browse` 看一眼再挑；任务上填了目标目录的，不指定就落在那里。结果里会说排没排上、复制到哪、复制完删不删网盘上的源文件；任务开着「复制后删源」的，工具说明要求它事先告诉你。
- **复制队列**：它能看，失败的能重试；「不跟了」只能在云下载页点。
- **复制好了再处理源文件**：能让它事后把网盘上的源文件归档（挪进任务目录下的「归档」，可逆）或删除（要完全档）。动手前会先核对目标里那一份齐了（目录逐层比、文件比大小），不齐的不动。
- **先收起来、别删**：不管有没有复制，只想让网盘上的某部片 / 某个目录不在库里出现的，用 `drive_archive` 挪进任务目录下的「归档」，本地 strm 跟着删，可逆。它不核对别处有没有副本，正在复制的不动。
- **清理归档**：`drive_archive_clean` 先列出归档目录里有什么，你同意后再从网盘上删掉（要完全档，进回收站、不可逆）。

### 在 OpenStrm 里打开

工具结果里会带跳回管理界面的链接，比如预填好的转存框、这次同步的日志页。打开了「这个域名也用来打开管理界面」的默认用公网地址拼；其它情况在设置里填管理界面地址（比如 `http://nas:3000`），不填就不给链接。

## 连接本地客户端

MCP 地址是 `http://<你的地址>:3000/mcp`，新建令牌后弹框里有各家的配置片段，照着复制：

```bash
# Claude Code
claude mcp add --transport http openstrm http://nas:3000/mcp --header "Authorization: Bearer ostk_…"

# Codex（命令行 / IDE / 桌面端共用配置）
export OPENSTRM_TOKEN=ostk_…
codex mcp add openstrm --url http://nas:3000/mcp --bearer-token-env-var OPENSTRM_TOKEN
```

- **Codex** 用 `codex exec` 无人值守跑时，需要批准的工具调用会被直接拒掉；要让它能转存、跑同步，把这几个工具的 `approval_mode` 设成 `approve`。执行整理（`organize_apply`）不建议无人值守放行：它该在你看过清单之后再调。
- **Open WebUI**（0.6.31 起）：管理员设置 → Integrations → External Tool Servers → Add Connection，Type 选 MCP Streamable HTTP，ID 填 `openstrm`，URL 填 MCP 地址，Auth 选 Bearer 填令牌。连接是从 Open WebUI 的容器里发起的：和 OpenStrm 在同一个 compose 网络里就写 `http://openstrm:3000/mcp`。它调用工具前不会问人，令牌只给「只读」或「日常」；想每次先确认，给它设环境变量 `ENABLE_TOOL_PERMISSIONS=true`，再在对话里选「Ask for approval」。
- **其它客户端**（Cherry Studio、Cursor 等）：传输类型选 Streamable HTTP（不要选 SSE），地址填 MCP 地址，请求头加 `Authorization: Bearer ostk_…`。

## 网页客户端（claude.ai、ChatGPT）与公网部署

claude.ai、ChatGPT 是从它们自己的服务器连过来的，要一个公网 https 地址，并走 OAuth 授权（不用令牌）。

公网地址要用 443 端口，地址里不带端口号：claude.ai 的服务器只往 443 端口连，带别的端口的地址连不上（官方文档没写，社区多次报告过）。家宽 443 被封的，用 Cloudflare Tunnel 最省事。

### 三步接上

已经能从外网用 https 打开 OpenStrm 的（多数人就这一个域名）：

1. 用外网地址（比如 `https://nas.example.com`）打开设置 →「智能体接入」：打开「开启智能体接入」，「公网地址」点「用当前地址」，保存。它会同时打开「这个域名也用来打开管理界面」和「授权页上允许用管理员密码批准」。然后在「连接自检」点「检查一遍」。
   - 在局域网里打开设置的，「公网地址」手动填外网地址，再自己打开这两个开关。
   - 反代 / Tunnel 一般不用改，两种例外见[套了 Cloudflare 的](#套了-cloudflare-的)。
2. 在客户端里添加连接器，地址填 `https://nas.example.com/mcp`：
   - claude.ai：设置 → 连接器（Connectors）→ 添加自定义连接器，点「连接」。
   - ChatGPT：设置里打开开发者模式（Developer mode），到 chatgpt.com/plugins 点「+」，鉴权选 OAuth。只能在网页版上添加（手机 App 目前没有入口），加好之后手机 App 上也能用。Plus 套餐在开发者模式里能不能用会改网盘的工具，OpenAI 的文档说法不一，以实测为准。
3. 客户端弹出 OpenStrm 的授权页：选档位、输入管理界面的登录密码，批准后自动跳回客户端。

授权页上的密码批准只对 claude.ai、ChatGPT 和本机、局域网里的客户端开放；别的客户端（比如谁都能动态注册、回调在别的公网域名上的）用配对码批准，免得有人拿假冒的客户端骗你一键批了。

给的档位不会超过客户端自己要的（claude.ai、ChatGPT 要的是日常三档）。要让它删东西，连上之后在设置页「已连接的客户端」里点「改权限」改成完全（要再输一次登录密码）；改完立即生效、不用重连，用完改回日常。已连接的客户端随时可以断开。

### 在别的设备上批准

比如授权页开在电脑上，人拿着手机。授权页上有一个配对码：

- 到设置页「待批准」点「批准」，输入配对码和当前密码。
- 或者在 Telegram 页打开「允许批准网页客户端的连接」后，把配对码发给机器人。打开它要输当前密码；之后换了机器人、chat id 或往白名单里加人，它会自动关掉，要用再打开。

要输配对码，是因为授权码是发给「拿着授权页」的那个人的，而授权页谁都能打开、也能冒充 claude.ai 发起：输入你眼前授权页上的配对码，批的才一定是你自己这一条。不是你发起的请求直接拒绝，请求多了可以「全部拒绝」。

### 反代后面要设来源地址

放在反代或 Cloudflare Tunnel 后面的，容器要设 `TRUST_PROXY`，取值见[环境变量](config.md#环境变量)；自检里的「来源地址」一项会告诉你设对没有，信任过头（来源能伪造）也查得出来。没设对的后果：登录失败退避会把所有人都算成反代一个地址，别人试错几次，你自己也登不上。

两个前提：

- 反代要往 `X-Forwarded-For` 里追加客户端地址。nginx 写 `$proxy_add_x_forwarded_for`，Caddy、Nginx Proxy Manager、cloudflared 默认如此。
- OpenStrm 的端口不能绕过反代从公网直接连上，不然别人能自己写来源地址。发布端口时绑到局域网地址或 `127.0.0.1`（比如 `192.168.1.10:3000:3000`），或者用防火墙挡住，家宽有公网 IPv6 的尤其要注意。

### 管理界面在公网上

管理员密码要够长、别和别处重复。一小时里密码错得太多时（换着地址试），外面来的每次尝试都会放慢，配了 Telegram 的会收到告警；从局域网直接打开的不受影响。

想再加一层的，看下一节的 Cloudflare Access，或者干脆[不把管理界面放公网](#进阶管理界面不放公网给智能体单独一个子域名)。

### 套了 Cloudflare 的

claude.ai、ChatGPT 的服务器要能直接打开这几个机器对机器的路径：`/mcp`、`/oauth/token`、`/oauth/register`、`/oauth/revoke`、`/.well-known/oauth-protected-resource`（及 `/mcp` 结尾的那个）、`/.well-known/oauth-authorization-server`。

- **Cloudflare Access**：整个域名一个 Access 应用（你的登录策略），再给上面几个路径各建一个 Bypass 应用，Access 按最具体的路径匹配。不放行的话 claude.ai、ChatGPT 连不进来，自检会直接说是被 Access 挡住了。授权页 `/oauth/authorize` 是你自己的浏览器打开的，可以留在 Access 后面，这样别人连授权页都打不开。
- **WAF 质询、Bot Fight Mode**（Tunnel，或者反代前面套了橙云）：给这几个路径加 WAF 跳过规则、关掉质询。免费版的 Bot Fight Mode 跳不过去，开着的话可能把它们的请求挡在挑战页上。

### 客户端怎么认

默认走**动态注册**，OpenStrm 不用往外访问。设置里可以打开「用 CIMD 认客户端」（claude.ai、ChatGPT 都支持，授权页能显示经过核实的域名），但 OpenStrm 要能直接访问 claude.ai、chatgpt.com 去取客户端说明，国内网络一般不行；打开后用「检查一遍」确认取得到。

## 进阶：管理界面不放公网，给智能体单独一个子域名

管理界面只在局域网 / VPN 里用的，可以只把智能体用的几个路径放到公网上：

1. 给智能体单独开一个子域名（比如 `mcp.example.com`）指到 OpenStrm，反代或 Cloudflare Tunnel **只放行**这几个路径：`/mcp`、`/oauth/*`、`/.well-known/oauth-protected-resource`（及 `/mcp` 结尾的那个）、`/.well-known/oauth-authorization-server`。容器加 `TRUST_PROXY=true`。
2. 设置页「公网地址」填 `https://mcp.example.com`，「这个域名也用来打开管理界面」**保持关**：这个域名下 OpenStrm 自己也只放行上面那几个路径，管理界面在它下面打不开。「授权页上允许用管理员密码批准」默认关（公网上不放密码框），批准回到局域网里的设置页输入配对码做。
3. 客户端里的地址填 `https://mcp.example.com/mcp`，其余同上；批准用配对码，见[在别的设备上批准](#在别的设备上批准)。

**Caddy**：

```caddyfile
mcp.example.com {
    @agent path /mcp /oauth/* /.well-known/oauth-protected-resource /.well-known/oauth-protected-resource/mcp /.well-known/oauth-authorization-server
    handle @agent {
        reverse_proxy 127.0.0.1:3000
    }
    handle {
        respond 404
    }
}
```

**nginx**（`/mcp` 的响应是流式的，别缓冲）：

```nginx
server {
    server_name mcp.example.com;
    # listen 443 ssl; 证书配置略

    location = /mcp {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_buffering off;
        proxy_read_timeout 120s;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
    location ~ ^/(oauth/(authorize|authorize/status|authorize/password|token|register|revoke)|\.well-known/(oauth-protected-resource(/mcp)?|oauth-authorization-server))$ {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
    location / {
        return 404;
    }
}
```

**Cloudflare Tunnel**（cloudflared 可以作为一个容器和 OpenStrm 放在同一个 compose 里，`service` 直接写容器名；在 Zero Trust 面板里建 Public Hostname 时 Path 字段照同样的规则填）：

```yaml
ingress:
  - hostname: mcp.example.com
    path: ^/(mcp|oauth/.*|\.well-known/(oauth-protected-resource(/mcp)?|oauth-authorization-server))$
    service: http://openstrm:3000
  - hostname: mcp.example.com
    service: http_status:404
  - service: http_status:404
```

这个子域名要套 Cloudflare Access 的话，同样给机器对机器的几个路径建 Bypass 应用，不能整个子域名直接罩上：claude.ai、ChatGPT 是从服务器连过来的，过不了 Access 的登录页。

## 几个限制

- 同步、转存是后台活儿：工具会先返回，再用 `sync_status` / `job_status` 等结果；每次调用最多等 45 秒。
- 每个令牌平均每分钟 120 次、一下子最多 30 次（MCP 和直接调接口合在一起算），超了回 429。
- 分享里的文件名是别人写的，工具说明里已经提醒模型「只当数据看」。
