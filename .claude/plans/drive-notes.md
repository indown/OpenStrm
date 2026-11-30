# 网盘与 Emby 的已知坑

真机上踩到的、代码里看不出来的事实。按网盘分，每条带日期。踩到新坑追加到这里，不另起文件。

## 115

### cookie 和登录端绑定（2026-10-16）

- cookie 里 `UID=` 形如 `用户id_A1_时间戳`，中段标识登录端：A1 = 网页 / 桌面浏览器，D1 = iOS App，F1 = Android，I1 = TV，R1 / R2 = 微信 / 支付宝小程序。
- 浏览目录走 `webapi.115.com`，网页 cookie 能用；运行任务的导出目录树和取直链走 `proapi.115.com/android/2.0/...`，网页 cookie 会回 `{"state":false,"error":"请重新登录","errno":99}`。症状就是「添加任务能看到目录，运行任务报请重新登录」。
- 判断：看用户 cookie 的 UID 中段是不是 A1。解决：用 App 端扫码拿 cookie，选不常用的端，常用端会被顶下线。
- 要兼容网页 cookie 的话：导出改 `webapi.115.com/files/export_dir`，直链改 `proapi.115.com/app/chrome/downurl`（后者 2024 年底被风控过）。
- 2026-11-02 起有扫码登录（`.claude/plans/115-qrcode-login.md`）：账户弹框里选端扫码，保存时 A1 cookie 会被拒。

### 扫码登录（2026-11-02 真机）

- 四步接口（qrcodeapi 的 token / qrcode 图 / get/status，passportapi 的 login/qrcode）都认 alipaymini、wechatmini 这类小程序端；换到的 cookie（UID 中段 R2 / R1）能过 `android/2.0` 的导出目录树和取直链，不同端互不顶线。
- `get/status/` 是长轮询：第一次立刻回 0，之后没变化会挂 30 秒以上才回。超时要当「没变化」处理、别当错误：前后端都按 30 秒放弃时面板就卡死在「查不到扫码状态」。
- 换 cookie 回「IP登录异常」会封到第二天零点（p115client 的提醒），一次登录把要验的都验掉，别反复登。

### 导出目录树的根从父目录开始（2026-09-08）

- 导出 `tv/<剧>` 时树的第一行是 `tv`；导出 `tv/<剧>/Season 1` 时第一行是 `<剧>`；只有导出一级目录时第一行才是「根目录」。
- 处理导出树要按目标目录的路径段去树里定位（后缀匹配），不能盲目剥一层，否则分享转存、追更整目录会生成多一层的 strm。
- 导出会在网盘建一个临时 txt 再删掉，「只读」探测也算动了一下网盘。

### CDN 按文件限并发连接（2026-10-22）

- 同一文件上挂着一两个没读完的连接时，再来的请求一律 403：同一条直链、新取的直链、换 UA 取的直链都一样；同账号的另一个文件照常 206。按文件计，不按链接、不按账号。
- 连接全关掉后还要约 2 分钟才恢复（0 / 10 / 30 / 60 秒仍 403，120 秒 206）。
- 读一段就关、换偏移再连（拖动）不累积。直链 `t=` 约三天半过期；UA 绑定照旧。
- 302 模式下客户端直连 CDN，代理关不掉客户端留下的连接，清直链缓存、重新取链都没用。「某播放器退出再进 403、等两分钟就好」先怀疑客户端没关连接；让用户退出后立刻播同剧另一集就能验证。现成绕法：代理的播放路由规则按 UA 把那个播放器设成交给 Emby。
- 实验时连接别挂超过几十秒，测完放掉。

### 新建目录要等几分钟 `files/getid` 才认（2026-10-28）

经 OpenList 在 115 根下新建目录、传进文件后，按名字列目录（`resolvePath` → 列根目录）马上能看到，但按路径查 id 的 `files/getid` 要过 5～7 分钟才不再回 0。全量同步的 `listSubtree` 走的是 getid，所以刚建的任务目录同步会报「远端目录树里找不到源目录」，隔几分钟再跑就好；归档、复制、清理这些走 `resolvePath` 的不受影响。真机：17:03 建目录，17:04～17:09 每 30 秒重试都失败，17:09:58 成功。

### 分享链接是创建那一刻的快照（2026-11-27）

- 分享建好之后，往源文件夹里加的文件不会出现在这个链接里。`share/snap` 的 `shareinfo` 带 `snap_id`；建分享的 `share/send` 只收 `file_ids`，`share/updateshare` 只能改提取码 / 有效期 / 接收次数 / 取消，没有往已有分享里加文件的接口。
- 真机（只读、不带 cookie）：同一个分享者把同一个文件夹先后分享两次，两个链接里的目录 id 一模一样，同一天去列却是两份不同的内容。
  - `swzc5m83zrk`（2024-08-10 建）的 `Season 1` 是 343 项、114 集；`swhsc313zrk`（2024-10-19 建）是 371 项、124 集。两边目录 cid 都是 `2963248318692339233`，提取码都是 `8023`。新链接多出来的 29 项，时间全在旧链接创建之后；旧链接里目录自己的修改时间也停在 08-10，后来被换掉的一个 nfo 还列着。
  - `swz1i783zrk`（2024-08-03 建）和 `swz1ptm3zrk`（2024-08-05 建）同理：318 项对 340 项，08-04 才进文件夹的第 113 集只在后一个里。
- 列表里的 `fid` / `cid` 是分享者网盘里的真 id，`t` 是条目自己的修改时间，不是分享时间；同一个文件在几次分享里 id 相同。「条目时间都挤在分享创建前几秒」不是快照的证据，只说明分享者转存完马上就分享了（`swsgklr3z1r` 就是这样）。
- 资源频道的发法对得上：同一部剧每更一集发一个新分享码，常常只装新的那一集；没有哪个码跨集数复用。
- 只装一集的分享，根就是一个文件：`file_category` 是 1、`count` 是 1，分享标题就是文件名（`swwhu773w30`，提取码 `l1f0`）。
- `data.userinfo.user_id` 是分享者 id，同一个人的几次分享一致。分享码最后 4 位也跟着人走（`…3zrk` 两个码同一个 id，`…3w30` 两个码同一个 id）；后一条只有这两个人的样本，没有文档依据。
- 拿一个文件夹 id 当 `cid` 去列不含它的分享：回成功、`count` 0、空列表，不报错。
- 同一个人把文件夹搬了地方再分享：目录的 id 和名字会变，文件不变。08-05（`swz1ptm3zrk`）和 08-10（`swzc5m83zrk`）两份整份对过：剧目录从「凡人修仙传（2020）」改成了「凡人修仙传 (2020)」，两层目录的 cid 都不一样，113 个视频的 fid、sha1、名字一个没变（全部文件 354 个里 340 个 fid 相同）。**这一条原来写的是「65 个视频里只有 18 个 sha1 没变」，是错的**：那次各取前 200 项来比，两边取到的不是同一批文件（2026-11-27 真机更正）。跨链接判断「这一集有没有」仍然不能只看 sha1：别人发的同一集（`swwhu773w30`）文件完全不一样。
- 所以盯着同一个 115 分享码定时重列，等不到新增。追更对 115 的影响见 `share-follow.md` 末尾，改法见 `follow-115.md`。
- 旧分享的列表不一定完整：`swz1i783zrk` 发帖时写「更新至 112 集」，`file_size` 也是按 112 集算的，现在只列得出前 106 集（按名字排在最后的 20 项没有），原因不明。
- `share/snap` 不登录也能列，打得太密会封 IP。这次每次隔 3 秒、一共三十多次请求，没事。

### 过了有效期的分享照样能列，转存才被拒（2026-11-29）

- 分享可以设有效期（`shareinfo.share_duration` 是天数，长期有效是 -1；`expire_time` 是到期的秒数，长期有效是 -1）。资源频道里 15 天的很常见：尾号 `3zrk` 的那个分享者 2026 年改成一集发一条，四条（`swsklb03zrk` 第 187 集、`sws5fuv3zrk` 189、`swsr3e13zrk` 190、`swsexdv3zrk` 191）全是 15 天，到 11-29 都过期了。
- **过期之后 `share/snap` 照样回 `state: true`、照常给列表**，分享标题、分享者 id、文件名、大小都在，看不出异样。不一样的只有：顶层和 `shareinfo` 里的 `share_state` 从 1 变成 7，`shareinfo.forbid_reason` 从空串变成「链接已过期」。
- 转存（`share/receive`）才被拒：`errno 4100018`「链接已过期」。真机：按片名找到第 191 集的链接、列目录正常、判成同一个分享者发的，自动转存时才报这个错，订阅进了出错状态，而且这条链接下一轮还会再试。
- 所以要转存、要拿它续追更之前先看这两个字段：`cloud-115/share.ts` 的 `shareForbiddenOf` / `shareExpiresAtOf`，经 `ShareListPage.forbidden` / `expiresAt` 带出来。追更这边按分享没了处理（`follow-115.md` 末尾的真机记录）。别的状态码没见过，没猜。
- 收藏夹的失效巡检、分享弹框没跟着改：过期的分享在那两处还是「打得开」，点转存才看到 115 的原话。
- 被取消的分享不一样，列目录就报错：`errno 4100010`「分享已取消」（`swsgkg93z1r`、`swsc0jh3wsy`）。

### 资源搜索回来的 115 帖子长什么样（2026-11-29，本机 docker 起的 PanSou，带网页的镜像，111 个频道）

搜「凡人修仙传」：冷搜 6.6 秒，1703 条，115 的 41 条，全部带发布时间和提取码。

- 同一个分享者前后的发法会变：`3zrk` 2024 年是整个文件夹一次次重新分享（标题「更新至 124 集 已刮削 4K」），2026 年是一集一条（标题「🎭 凡人修仙传 (2020) S01E191 ✨4K WEB-DL AAC」）。两年里分享者 id 没变，分享码后 4 位也没变。
- 标题里写集数的几种写法，只有前两种认成了标签（`pansou/tags.ts`）：「更新至 124 集」「1-191集」认得；「【更201集】」「第197集」「S01E191」（只认出「第 1 季」）「EP143」认不出。认不出的不影响对错，只是按片名找时没法凭标题跳过，要打开看一眼。
- 一帖几部剧的合集帖是真有的：`sww4s1n3w30`，标题「凡人修仙传 EP150，诡秘之主S01E03，云深不知梦S01E01-02｜均为高码版本」，一个分享里 4 个文件 3 部剧。每个文件名都写着自己的片名，所以只有凡人那一个会被要、另外 3 个记成「写着别的片名」。它的标签是从别的剧那半句里认出来的（「第 1 季」「1-2 集」），订阅追到第 2 集以后的会把这一帖当成没有新集跳过。
- 同一个分享码会从两个来源各回一次（频道和插件），归一化时按分享码去重了。
- 搜到的链接里有已经取消的、已经过期的，比例不低：这一次按片名找打开过的 17 条里，取消的 2 条、过期的 4 条。

## 夸克

### 目录指纹（2026-10-14）

| 操作 | 父目录 `updated_at` | 父目录 `include_items` |
|---|---|---|
| 新建 / 秒传进来 / 移入 | 刷新 | +1 |
| 原地改名 | 刷新 | 不变 |
| 移出 | 不变 | -1 |
| 删除 | 不变 | -1 |
| 孙辈变化 | 不变 | 不变 |

- 父目录刷新后约 5.5 秒内的变化不再刷新它；`include_items` 不受节流。监控的指纹 = `updated_at` + `include_items`，刚因变化列过的目录下一轮再列一次兜住节流。
- `update_view_at` / `operated_at` 是访问时间（取直链、播放就变），不能当变化信号。
- `POST /file/info/path_list` 一次最多 50 个路径，只回存在的目录（文件路径、大小写不对都直接不回）。
- 同一请求第一次发常要 2～7 秒，新进程的第一个请求可能卡满 30 秒；实验脚本开头先预热（列一次根目录、短超时、重试几次），计时别把它当限流差别。
- 造测试文件不碰原件：下载一个小文件算 md5 / sha1，`file/upload/pre` + `file/update/hash` 秒传。
- 点开头的目录别当「隐藏目录」用：2026-09-16 列目录时它不出现，2026-10-14 又出现了，行为不稳定。

### 分享与追更接口（2026-09-09）

- Cookie 模式 host `drive-pc.quark.cn`，都带 `?pr=ucpro&fr=pc`。分享转存三步（token → detail 翻页 → save，再轮询 task）在 `services/quark/share.ts`，改字段先看那里。
- `share/sharepage/detail` 回的 `share_fid_token` 跟着 `stoken` 一起过期，缓存要一起失效。
- 服务端追更：`share/inc_update_list` 带 `{pwd_id, stoken, page, page_size}`，403 code 41040 = 分享没有更新、41043 = 没转存过；自己转存过且没新增回 200 空列表。`share/update_list` 缺一个叫 `shareReadStaues` 的参数，试了十几种拼法都不认，先放弃。
- 没有任何操作日志 / 事件流接口，网盘监控只能定时对比。
- 没有整树导出，路径转 id 只有 `path_list`，大库同步靠逐目录翻页，cron 别设太密。

### 分享跟着文件夹走（2026-11-27）

- 分享的是文件夹本身：分享建好之后放进去的文件，在同一个链接里直接看得到。和 115 相反，见上面 115 一节「分享链接是创建那一刻的快照」。
- `share/sharepage/detail` 带 `_fetch_share=1` 时多回一个 `share` 对象，里面有 `created_at` / `updated_at` / `share_update_flag` / `file_num`；条目有自己的 `created_at`（毫秒）。拿条目的 `created_at` 和分享的 `created_at` 比，就看得出哪些是分享之后才加的。
- 真机（只读；换 stoken 和列分享不带 cookie 也行）：`448196738b7b` 2026-11-18 建，里面 18 集，最新一集是 11-27 才放进去的（建分享 9 天半之后），`share.updated_at` 跟着变了。`f84897c5f2ff`、`277f9713cb92` 一样。
- 资源频道里同一个链接从「更至 EP11」一路发到「更至 EP18」。链接也会死：分享者取消了的，换 stoken 时回 HTTP 404、code 41012「好友已取消了分享」，然后换个新链接接着发。这次探的 5 个链接里有 2 个（`efb4aae49812`、`2e614e82f41c`）是这样。
- 41012 当时认不成「分享没了」：不在 `services/quark/share.ts` 的 `SHARE_GONE_CODES` 里，「好友已取消了分享」这句也对不上 `SHARE_GONE_MESSAGE`（它要「分享」在「取消」前面），追更碰上会一直按普通错误退避重试、不会转成已失效。同日修了（`follow-115.md` 的第 0 步）：码加进去，正则补上「取消」在前的写法。

### 302 的路（2026-09-16）

- Cookie 模式的直链取文件必须带 Cookie + Referer + 同一 UA，所以原片不能 302，只能代理中转；转码流（`file/v2/play/project`）可以 302 但画质有损。
- TV 端接口的下载链接不带请求头，是唯一可能原片 302 的路，但要做扫码登录；未验证。开放平台 OAuth 那条路本地刷不了 token，不要选。

## OpenList

- 在 OpenList 之外建 / 改名的目录要先对父目录 `fs/list` 带 `refresh: true`，不然子目录「object not found」、`fs/put` 报「该目录名称已存在」。
- 容器 v4.1 之后不是 root 跑：`docker run … -e PUID=0 -e PGID=0`，bind 进去的 data / media 目录 `chmod 777`，不然起来就退出。
- `/d/` 直链免签名要把 `sign_all` 设成 false；guest 列目录仍 401，Emby 只需要 `/d/`。
- 上传测试文件 `PUT /api/fs/put`（`File-Path` 头要 URL 编码、`As-Task: false`）；删实验目录 `POST /api/fs/remove {dir, names}`（115 进回收站）。
- 容器的库里存着挂进去的网盘 cookie，用完 `docker rm -f` 连数据目录一起删。
- v4.2.9（2026-11-11）首次启动不再自动建 admin：库里只有 guest，`./openlist admin set` 什么都不说就退了（命令行的日志默认只写 `data/log/log.log`，加 `--log-std` 才看得到「failed get admin user: record not found」），登录一直 401。起容器时带 `-e OPENLIST_ADMIN_PASSWORD=<口令>` 才会建 admin。

## Emby 与播放

- `scripts/emby-lab.sh up|main|down` 起一次性 Emby 环境；本机常跑 8096 的话用 `EMBY_PORT=8097`。真 Emby 的响应形状（`MediaSource.Id` 的 `mediasource_` 前缀、strm 条目的 Container、PlaybackInfo 默认给 TranscodingUrl）假 Emby 验不出来。
- 用浏览器验播放前先查 `document.visibilityState`：后台 / 隐藏标签页里 Chrome 推迟加载媒体元素，播放器转圈、代理日志里没有流请求，不是代理的问题。hidden 时改用页面里 `fetch(url, {redirect: "manual"})` 看是否 302，再 `curl` 带浏览器 UA + Referer + `Sec-Fetch-Dest: video` 取直链。
- PlaybackInfo 要带 DeviceProfile 才能看出 `SupportsDirectPlay` / `DirectStreamUrl` 指向哪。

## 实验环境的通用做法

- 配置库只读拷贝：`sqlite3 "file:config/openstrm.db?mode=ro&immutable=1" ".backup <lab>/openstrm.db"`。
- 造超时：真网盘上等不来超时，可以给 lab 后端 `tsx --import` 一个预加载，往 axios 加拦截器按规则注入 `ECONNABORTED`，分「请求不发出去」和「请求照发但回话丢掉」两种（后者测「其实做成了」）。界面列目录会先把注入用掉；115 全量同步的导出树会调删除接口删临时文件，注入删除时别同时跑同步。
- 探测脚本错误只打 `name / code / message`；整个 axios 错误对象里有请求头，请求头里有 cookie。
- 磁盘：Docker 里删掉的文件要容器退了才释放；实验结束 `docker rm -f`，必要时 `docker system df` 看构建缓存。
- 只看界面、不碰真网盘：给 scratch 后端 `node --import tsx --import <预加载>` 一个预加载，里面 `setDriveProviderFactory` 把账号接到 `src/test/fake-drive.ts` 的 FakeDrive 上（树里预置好目录和文件），账号 cookie 随便填；同步、归档、清理、监控都能在假网盘上走（2026-10-28 清理归档的冒烟就是这么做的）。

### 直链 403 先查 UA（2026-11-05）

- 115 直链和取链时的 User-Agent 绑定：实验脚本里拿 `provider.downloadLink` 之后自己 `openRangeSource` 读，不带设置里的 `user-agent` 就一律 403，换文件、等两分钟都没用；带上就 206。看到 403 先查 UA，再怀疑同文件连接上限。

### CD2 lab 实例（2026-11-09）

- 镜像 `cloudnas/clouddrive2:latest`（2026-11-09 跑起来是 v1.1.3）：只挂 `-v …:/Config` 不够，还要 `-e CLOUDDRIVE_HOME=/Config`，不然登录状态 / 云盘授权 / API 令牌都留在容器层里，`docker rm` 就没了（这次的 lab 就是这样，收尾也就不用撤销令牌）。gRPC 是 19798 上的明文 h2c，浏览器登录页也在这个端口。
- API 令牌按权限勾：「读」才能列目录 / forceRefresh；复制引擎要「复制」+「查看传输任务」，少了后者 `GetCopyTasks` 回 `PERMISSION_DENIED 7（get transfer tasks permission required）`，队列会改按目标目录核对；`GetAllCloudApis` 又是另一项权限，没勾就读不到事件监听状态。
- CD2 对 115 开放平台自己会跟外部改动（撤销 11 秒后不刷新也列到了原名，多半是它的云盘事件监听），我们的 forceRefresh 对这种云盘多余但无害；对没有事件监听的云盘才有用，这次验不了。
- 复制时目标目录里先是 `<名字>.clfstmp` + `.progress`，最终名出现才算完；单文件任务的 uploadedFiles 只有 0 / 1，进度没有中间值。115 开放平台直链下到 NAS 二十多 MB/s。
- 2026-11-11：本机 Docker Desktop（Apple 芯片，镜像有 arm64）也能起：`-p 127.0.0.1:19798:19798 -e CLOUDDRIVE_HOME=/Config`，只挂 `/Config` 和一个当本地文件夹用的目录，不用 `--privileged`、不挂 FUSE。登录、115 开放平台扫码、本地文件夹、API 令牌、复制都正常；lab 后端在宿主机上，账号地址填 `http://127.0.0.1:19798`。

### CD2 的 gRPC 接口在真机上的表现（2026-11-10，lab 实例，115 开放平台和本地文件夹存储都试过，两边一样）

- **失败走 gRPC 状态码**，不是 `FileOperationResult.success=false`：路径不存在 NOT_FOUND(5)（`find by path: "…" not found under "…"`，列目录、FindFileByPath、改名 / 移动 / 删除的源、移动的目标目录都是它），改名撞名 ALREADY_EXISTS(6)（`rename error: "x" already exists in "…"`），对目录取下载地址 INVALID_ARGUMENT(3)，缺权限 PERMISSION_DENIED(7)（`… permission required`）。
- **MoveFile 带 conflictPolicy=Skip**：撞名的原地不动、同一批里别的照挪、整个调用回成功；`resultFilePaths` 永远是空的，挪成了的也不在里面。想知道哪些挪成了只能看目录——看源还在不在，别看目标（撞名时目标里本来就有同名的）。
- **CD2 自己动过之后它的目录缓存当场就是新的**：改名 / 移动 / 删除之后不带 forceRefresh 列出来就对。核对自己的操作用缓存就行。
- **CreateFolder 是递归且幂等的**：目录已经在回成功；父目录不在会连父目录一起建。探测脚本「在不存在的父目录下建」那一条会真的建出东西来。
- **DeleteFile 对非空目录也照删**，连里面的一起。「空了才删」得自己先列一遍。
- **FindFileByPath** 的两个参数怎么拆都认：（父目录, 名字）、（/, 相对路径）、（"", 完整路径）、（完整路径, ""）。
- **GetDownloadUrlPath** 回的是带占位符的路径 `/static/{SCHEME}/{HOST}/{PREVIEW}/<整条路径 URL 编码>?token=…&cloudname=…&membership=…`；换完占位符直接 GET，不用另带 `authorization`，支持 Range。
- **GetApiTokenInfo 只给带「令牌管理」权限的令牌**：普通令牌问自己的权限表回 PERMISSION_DENIED（`token management permission required`）。别指望靠它在检查时列出缺哪项权限，也别建议用户为这个去勾「令牌管理」。
- **令牌权限在界面上的叫法**（生成令牌那一页）：列出文件、读取文件、创建文件夹、重命名、移动、复制、删除、获取传输任务、令牌管理。文案里照这个写；上面 2026-11-09 那条记的「读」「查看传输任务」是当时的转述，和界面对不上。界面文案在 `clouddrive_web_bg.wasm` 里，不登录也能取到。
- 这次的 lab 带了 `-e CLOUDDRIVE_HOME=/Config`：登录状态、115 授权、API 令牌都落在挂出来的配置目录里，收尾要连那个目录一起删。
- 从 macOS 往服务器送测试文件别直接 `tar | ssh`：会多带一堆 `._` 开头的扩展属性文件。打包时加 `COPYFILE_DISABLE=1`（或 `tar --no-mac-metadata`）。往网盘传的时候按文件点名，别整目录复制。
- 和用户说话别把测试样本叫「种子文件」：在这个项目的语境里那是 BT 种子，用户会问「什么种子文件」。
