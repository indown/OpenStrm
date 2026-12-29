# 网盘与 Emby 的已知坑

真机上踩到的、代码里看不出来的事实。按网盘分，每条带日期。踩到新坑追加到这里，不另起文件。

## 115

### cookie 和登录端绑定（2026-10-16）

- cookie 里 `UID=` 形如 `用户id_A1_时间戳`，中段标识登录端：A1 = 网页 / 桌面浏览器，D1 = iOS App，F1 = Android，I1 = TV，R1 / R2 = 微信 / 支付宝小程序。
- 浏览目录走 `webapi.115.com`，网页 cookie 能用；运行任务的导出目录树和取直链走 `proapi.115.com/android/2.0/...`，网页 cookie 会回 `{"state":false,"error":"请重新登录","errno":99}`。症状就是「添加任务能看到目录，运行任务报请重新登录」。
- 判断：看用户 cookie 的 UID 中段是不是 A1。解决：用 App 端扫码拿 cookie，选不常用的端，常用端会被顶下线。
- 要兼容网页 cookie 的话：导出改 `webapi.115.com/files/export_dir`，直链改 `proapi.115.com/app/chrome/downurl`（后者 2024 年底被风控过）。
- 2026-11-02 起有扫码登录（`.claude/plans/115-qrcode-login.md`）：账户弹框里选端扫码，保存时 A1 cookie 会被拒。

### cookie 过期了，列分享照样成（2026-12-21 真机，夸克一样）

- 拿编的 cookie 试：115（`swsgklr3z1r`）、夸克（`afdc3900eced`）的分享都列得出来；碰自己的网盘才报登录失效——115 是 errno 990001（`/files/getid`），夸克是 31001「require login [guest]」。
- 所以「打开分享成了」不说明账号是好的（账号状态按 `list` / `receive` 分开记就是为这个），登录过期要到建目录、转存那一步才撞上。测试里用 `FakeDrive.loginExpired` 演；`failWith` 连分享都打不通，是风控的样子。

### 扫码登录（2026-11-02 真机）

- 四步接口（qrcodeapi 的 token / qrcode 图 / get/status，passportapi 的 login/qrcode）都认 alipaymini、wechatmini 这类小程序端；换到的 cookie（UID 中段 R2 / R1）能过 `android/2.0` 的导出目录树和取直链，不同端互不顶线。
- `get/status/` 是长轮询：第一次立刻回 0，之后没变化会挂 30 秒以上才回。超时要当「没变化」处理、别当错误：前后端都按 30 秒放弃时面板就卡死在「查不到扫码状态」。
- 换 cookie 回「IP登录异常」会封到第二天零点（p115client 的提醒），一次登录把要验的都验掉，别反复登。
- 2026-12-11 探测脚本扫码（支付宝小程序端），二维码出来后一直没扫：查状态的长轮询每次挂约 31 秒，回 `state` 为真、`data` 是空对象 `{}`（没有 `status`），连着 10 次都这样；5 分 13 秒起改成回 `state` 假、message「key invalid」，二维码就此作废，不是 10 分钟。
  - `cloud-115/qrcode.ts` 的 `poll`：前一种按 `Number(data.status)` 得 NaN，走 `default` 抛「认不出的状态」；后一种只认「过期 / 失效」，「key invalid」也抛错。`Qrcode115Panel.tsx` 收到错误就显示「出错了」并丢掉这张二维码。所以账户页扫码超过约 30 秒没扫就会失败。`QRCODE_SESSION_TTL_MS` 是 10 分钟，也比实际的 5 分钟左右长。2026-12-16 修了：空 `data` 当没变化，「key invalid」当过期；会话时长没动，到点 115 自己会回「key invalid」。同日真机验过：二维码放了 102 秒、115 空挂 3 次之后再扫，照样登录成功；一直不扫的空挂 10 次，320 秒变「已过期」。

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

经 OpenList 在 115 根下新建目录、传进文件后，按名字列目录（`resolvePath` → 列根目录）马上能看到，但按路径查 id 的 `files/getid` 要过 5～7 分钟才不再回 0。全量同步的 `listSubtree` 走的是 getid，所以刚建的任务目录同步会报「远端目录树里找不到源目录」，隔几分钟再跑就好；归档、复制、清理这些走 `resolvePath` 的不受影响。真机：17:03 建目录，17:04～17:09 每 30 秒重试都失败，17:09:58 成功。2026-12-16 又建了一次，1 分半以后同步就认了，长短不一定。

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

### 网页端上传、同名文件、递归搜索（2026-12-11 真机）

为元数据双向同步（issue #13）做的探测：在根下建 `/lab1211`、传 3 个测试文件，看完把整个目录删进回收站。cookie 是这次扫码拿的支付宝小程序端（UID 中段 R2）；iOS 端 2026-12-14 验过也行（见本节末条），安卓端没验。

- **网页端上传认 App 端 cookie**：`POST uplb.115.com/3.0/sampleinitupload.php`，表单 `filename`、`path`（空）、`target=U_1_<目录 cid>`，回 `host / object / accessid / policy / signature / callback / expire`。再把这几项连文件 multipart POST 到 `host`（这次是 `fhnfile.oss-cn-shenzhen.aliyuncs.com`，不带 cookie），回的是 115 回调的结果：`state`，`data` 里有 `file_id`、`file_name`、`file_size`、`sha1`、`cid`、`file_ptime`、`pick_code`。一个文件两个请求，不用先算 sha1，不能秒传；1～2 KB 的文件每个 1 秒多（头一个要建连接，慢些）。
- **同名上传两份并存**：同一目录再传一个同名的 `probe.nfo`，不覆盖、不报错，也不改名成 `(1)`；列目录出来两个同名文件，`fid`、大小、sha1 各不相同。所以替换要「传新的 + 按 fid 删旧的」；重试前不先列一次目录，就会传出重复文件。
- **递归搜索**：`webapi.115.com/files?cid=<目录>&suffix=nfo`（不给 `cur`）搜的是这个目录的整棵子树，只回子树里的；传完两秒内就搜得到，没看到索引延迟。`type=2` 搜图片（jpg、png 都在里面），`show_dir=0` 列出子树里的所有文件。`suffix` 一次只能给一个，写成 `nfo,jpg` 回 `errno 20021`「后缀名不正确，请重新输入」。结果里只有父目录的 `cid`，没有路径。`limit=1` 也照样回总数 `count`。每次 0.3～0.6 秒，一页最多 1150 条。
- **时间字段**：刚传的文件 `te` = `tp` = `tu` = 上传时间（秒），`t` 是北京时间的「年-月-日 时:分」字符串，`to` 是 0。目录的 `tp` 是建目录的时间，往里传文件后 `te`、`tu`（还有 `t`）跟着变成最后一次传入的时间。上传时不能指定修改时间。
- **改名、移动之后（同日第二轮，`files/batch_rename`、`files/move`，和整理用的同一套）**：改名后 `fid`、`tp` 不变，`te`、`tu`、`t` 变成改名的时间；移动后 `fid`、`tp`、`te`、`t` 不变，`tu` 变成移动的时间。115 的文件不能原地改，内容变了就是新传一份，所以要知道「内容什么时候变的」只能看 `tp`；拿 `te` 比，改过名的旧文件会显得比别处新。移进文件的目录 `te`、`tu`、`t` 变成移入的时间，`tp` 不变。目录的 `t` 是 unix 秒的字符串，文件的 `t` 是「年-月-日 时:分」。递归搜索的结果马上就是移动后的新父目录。
- **连续上传**：按默认限流的节奏（要凭证的请求每秒最多 2 个，同时传 2 个），50 个 80 字节的 nfo 37.8 秒全部成功，每秒 1.32 个，单个中位 1.4 秒、最慢 3.2 秒（含排队），没见到频率限制一类的错。样本只有 50 个，几千个连着传会怎样没试过。
- **递归搜索翻页**：`show_dir=0` 在 1452 个文件的目录上，`offset` 0 和 1150 两页分别 1150、302 条，合起来 1452 个、没有重叠，`count` 两页都是 1452。
- **网页端上传会把扩展名改成小写（同日第三轮）**：传 `case-upper.JPG`、`case-mixed.Jpg`、`case-upper.NFO`，存下来是 `case-upper.jpg`、`case-mixed.jpg`、`case-upper.nfo`，上传回调里的 `file_name` 已经是小写，`ico` 也是小写。这几个测试文件的主体都是小写，主体里有大写会不会也被改没验。所以本地 `Poster.JPG` 传上去就成了 `Poster.jpg`，按原名对照会一直以为网盘上没有。
- **后缀搜索不分大小写**：`suffix=jpg`、`JPG`、`Jpg` 搜出来都是那 3 个，`nfo`、`NFO` 都是 2 个。
- **上传回的不是 JSON，文件却进了 115（2026-12-14 真机，`/lab1211-meta`）**：同一个会话里 11 次上传有 1 次，对象存储那一步回的 HTTP 状态是 2xx，响应体却不是 JSON，产品代码当时只报「上传到 115 之后回的不是 JSON」，没记状态码和响应里的 Code；几秒后列目录，那个文件已经在了，内容对。那一次是在同目录刚把同名旧文件删进回收站之后马上传的，同样的「先删后传」在同步里做过一次是好的，看不出必然关系。推断是阿里云对象存储收下文件、回调 115 没成功时回的 `203` + XML `CallbackFailed`（文档写的行为），没抓到原文、没复现。现在的处理：文件交给对象存储之后拿不到结果（这种 2xx 非 JSON、连接断、超时）都算「不知道传没传上」，绕开缓存列父目录，按同名（不分大小写）+ sha1 + 上传时间不早于这次开始去找，隔 0 / 2 / 4 秒看三次，找到就按传上去算，找不到才算失败或重试；错误信息带上状态码和 XML 里的 Code / Message。以后再碰到，看日志里「上传的结果没拿到」（找到了）或「元数据上传失败」（没找到）那条带的状态码和 Code，补到这里。
- **iOS 端 cookie 也能走网页端上传（2026-12-14 真机，`/lab1214-ios`，v2.30.0-rc.1 的代码）**：cookie 是维护者从 iPhone 115 App 抓包来的（UID 中段 D1，和手机上的 App 是同一个登录，用它不会把谁挤下线）。产品的 `write.upload` 传 3 个种子文件，每个 1～3 秒，sha1 都对；一轮双向同步又传了 5 个元数据（含大写扩展名的 `.JPG`，存成 `.jpg`），按后缀搜索马上都搜得到；第二轮什么都不传。8 次上传没碰到「回的不是 JSON」。安卓端（F1）的 cookie 还没验。

### 生活事件：删除事件的 parent_id 一律是 "0"（2026-12-14 真机，`/lab1211-meta`）

元数据双向同步的真机里在 lab 库开了 115 监控（只处理开起来之后的事件，15 秒一轮）看到的：

- **删除事件（type 22）的 `parent_id` 一律是 `"0"`**：直接拉原始事件看了 18 条，子目录里删的文件（替换时 `files/delete` 删的旧 nfo）和根目录里的临时文件都是 "0"。它不是真的父目录。删掉的文件在哪只能靠路径缓存按文件 id 查；原来查不到时拿这个 "0" 去还原，就成了根目录下的「/文件名」——同步根目录的任务可能删错本地同名文件。已改成删除事件只有给了真父目录（不是 0、不是空）才反推，否则跳过（`life/sources/cloud115.ts`）。
- **`life_events` 表的 `parent_id` 列不是原始值**：监控落库时一律写空串（`monitor.ts`）。要看原始事件得直接调 `pullLifeEvents`，别拿这一列下结论（这次头一回就是被它误导，以为删除事件的 parent_id 是空串，第一版修补只挡了空串，真机复跑才发现）。
- 我们自己删的文件（`write.remove`）会顺手清掉它的路径缓存，所以自己删的那条删除事件一定查不到路径，只能跳过。
- 每轮同步导出目录树会在根目录生成一个「根目录<年月日时分秒>_目录树.txt」再删掉，它的删除事件在缓存里也查不到，现在一样跳过（「无法确定 … 的路径，跳过删除」）。
- 网页端上传的文件，事件是新增：图片 type 1，nfo、字幕 type 2，带真的 parent_id；上传后十几到二十几秒就处理到了（含 15 秒的轮询间隔），文件名是 115 存下来的那个（扩展名已经是小写）。
- 2026-12-16 又看到的（`/lab1216`，监控 10 秒一轮，操作后 1～11 秒就处理到）：
  - 一次选中几个一起删，是一个文件一条删除事件；删一个目录只有目录自己那一条，里面的文件没有。
  - 网页接口改名（`files/batch_rename`）是 type 24，移动（`files/move`）是 type 6，从分享转存进来是 type 14，建目录是 type 17。
  - **同名的两份里删掉一份，事件里只有文件 id 不一样，名字、路径看不出删的是哪份。**「先传新版本再删旧版本」时按路径去删本地就错了，要看这个路径上还有没有别的 id 活着（`life/sources/cloud115.ts` 的 `twinRemains`）。
  - 测监控的删除，别用产品自己的 `write.remove`（上面说的，会清缓存）：另起一个进程、用自己的库直接调接口，才和人在 App 里删一样。

### 问一个已经没有的目录，回的是根目录（2026-12-16 真机）

- `webapi.115.com/files?cid=<已经删掉的目录>` 不报错，`state: true`、`errNo: 0`，**当成根目录来答**：列出来的是根目录的内容，带 `suffix` 时搜的是整个网盘，`path`（祖先链）只有根。编的 id、拿文件 id 当目录也一样。
- 认得出来：目录在的时候，响应里的 `cid` 就是问的那个（字符串）；没了是数字 `0`。空目录、搜不到东西时 `cid` 照样是问的那个。
- 为什么会问到没有的目录：路径 → id（`files/getid`）有 10 分钟进程内缓存，这期间在 App 里删掉的，我们还以为在。
- 以前没防，后果看调用方：「清理归档」把根目录里的东西当成归档里的（`openlist-copy.md` 末尾）；监控展开一个刚存进来又删掉的文件夹，会把整个网盘当成它的子目录走一遍；生活事件的父目录没了，路径还原成「/」。
- 现在在最底下挡：`cloud-115/client.ts` 的 `assertAnsweredDir`（列目录、按后缀搜）抛 `RemoteDirNotFoundError`，顺手清掉目录缓存；`cloud-115/life.ts` 的 `fetchAncestors` 回 null。调用方按「目录没了」收场：监控不展开、元数据上传算跳过、strm 校验记「目录不在了」、看同名另一份还在不在的算不在。用例 `cloud-115/gone-dir.itest.ts`，里面那个假 115 就是照这个脾气做的。
- **没验的**：往一个已经没有的目录里写（转存、上传、建目录、移动）115 会怎样、东西落到哪。要试就得在网盘上留东西，没试。

### 转存完马上列目录，看到的是旧的（2026-12-28 真机，`/lab1228`）

- 不是 115 慢，是我们自己的缓存：`cloud-115/client.ts` 里目录内容按目录 id 在进程里缓存 5 分钟（`filesListCache`），建目录 / 改名 / 移动 / 删除会整个清掉（`invalidate115Caches`），**分享转存不清**。
- 真机上的样子：转存第 5 集 → 补第 4 集，补之前看过一眼落点（那一下把「只有第 5 集」记进了缓存），补完马上用「浏览远程目录」的接口列，20 毫秒回来、只有第 5 集；过了 5 分钟再列（1.3 秒，真问了网盘）才是两集。
- 核对落点别信刚转存完那一下：看响应时间（几十毫秒就是缓存），等 5 分钟，或者用带 `fresh` 的路。
- 产品里要按「网盘上现在有什么」做决定的地方得带 `fresh`：转存前看落点有没有同名文件的 `fileNamesAt` 原来走缓存，这一次改了（用例见 subscribe.md 的真机记录）。「浏览远程目录」给人看的那份没动，转存后五分钟内打开还是旧的。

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

### 发分享的人被封：41031，HTTP 403（2026-12-21 真机）

- 订阅找备用网盘时，资源频道里一条夸克分享（`487b0aea9b87`，帖子「末日地堡 第三季」）换 stoken 回 HTTP 403、code 41031「分享者用户封禁链接查看受限」。是这条分享不能看了，和我们的账号没关系；同一轮里别的分享照样打得开。
- 当时认错了：41031 不在 `SHARE_GONE_CODES` 里，这句话也对不上 `SHARE_GONE_MESSAGE`，于是还是带 403 的 `QuarkError`；`QuarkProvider.classifyError` 见 403 就回 `blocked`，整个夸克账号在账号状态里被标成「被风控」、发账号告警，订阅那一轮也停了。同日修了：码加进去，正则补上「分享者…封禁」「链接查看受限」（`share.itest.ts`「发分享的人被封了…」）。
- 教训：夸克的分享级错误码一律进 `SHARE_GONE_CODES`。漏一个就是 403 / 4xx 的普通错误，会被当成账号问题。

### 302 的路（2026-09-16）

- Cookie 模式的直链取文件必须带 Cookie + Referer + 同一 UA，所以原片不能 302，只能代理中转；转码流（`file/v2/play/project`）可以 302 但画质有损。
- TV 端接口的下载链接不带请求头，是唯一可能原片 302 的路，但要做扫码登录；未验证。开放平台 OAuth 那条路本地刷不了 token，不要选。

### 接口域名有两个地址，延迟高的机器上新连接当秒失败（2026-12-28，服务器）

- `drive.quark.cn` 解析出一个 IPv4 加一个 IPv6；115 的 `proapi` / `webapi` 各只有一个 IPv4。
- 域名有不止一个地址时，Node 一个一个试，每个只等 250 毫秒就丢掉换下一个（`autoSelectFamilyAttemptTimeout`，到 24 默认值也没改），全不成抛 `AggregateError`：`message` 是空串、`code` 是 `ETIMEDOUT`，axios 原样带出来。
- 服务器到夸克接口往返 236 毫秒、没有 IPv6：新开的连接三到七成在 255 毫秒上下失败，115 不受影响。表现是夸克监控启动时起不来、起来以后隔三差五一轮「列目录失败」，报错里原因那一截是空的，或者被说成「30 秒没有回应」。
- 修法是进程启动时把这个等待放宽到 2 秒（`lib/connect-attempt.ts`）。量的过程和数字在 account-health.md 末尾。
- 查这类问题：先看失败是不是「当秒」的、域名解析出几个地址、`cause.errors` 里每个地址各是什么码；在容器里用 `node -e` 发一个不带 cookie 的请求就能量，不用动服务。空闲连接 5 秒就关，所以隔得久的请求每次都是新连接。
- 换个环境复现：解析只回一个地址的机器上不出现，给 axios 传一个 `lookup` 回「真的 IPv4 + 一个不通的 IPv6」就能造出同样的情形（那台机器到接口的延迟也得在 250 毫秒上下）。

## OpenList

- 起一个实验用的：`scripts/lab.mjs openlist up`。建 admin、把本地目录挂成 `/lab`、关掉 `sign_all`、接到 lab 后端都在里面；下面几条是它为什么这么写。
- 在 OpenList 之外建 / 改名的目录要先对父目录 `fs/list` 带 `refresh: true`，不然子目录「object not found」、`fs/put` 报「该目录名称已存在」。
- 容器 v4.1 之后不是 root 跑：`docker run … -e PUID=0 -e PGID=0`，bind 进去的 data / media 目录 `chmod 777`，不然起来就退出。
- `/d/` 直链免签名要把 `sign_all` 设成 false；guest 列目录仍 401，Emby 只需要 `/d/`。
- 上传测试文件 `PUT /api/fs/put`（`File-Path` 头要 URL 编码、`As-Task: false`）；删实验目录 `POST /api/fs/remove {dir, names}`（115 进回收站）。
- 容器的库里存着挂进去的网盘 cookie，用完 `docker rm -f` 连数据目录一起删。
- v4.2.9（2026-11-11）首次启动不再自动建 admin：库里只有 guest，`./openlist admin set` 什么都不说就退了（命令行的日志默认只写 `data/log/log.log`，加 `--log-std` 才看得到「failed get admin user: record not found」），登录一直 401。起容器时带 `-e OPENLIST_ADMIN_PASSWORD=<口令>` 才会建 admin。
- 登录被拒长什么样（2026-12-14，`openlistteam/openlist:latest`，账号状态的真机第二轮）：密码错、用户不存在一个说法，HTTP 200 + `code 401`「Invalid username or password」（老版本 AList 是 400「password is incorrect」，也不区分用户不存在）。同一来源连错 5 次后，第 6 次起回 `code 429`「Too many unsuccessful sign-in attempts…」，这段时间里对的密码也回 429；计数在内存里，重启容器就清，不重启要等几分钟。
- OpenStrm 把换来的令牌存在账号里（`token` / `expiresAt`，47 小时），不跟凭据绑：账户页改了密码，旧令牌照样能列目录，改错了也要等它过期才露馅；改了地址会把旧令牌发给新地址。2026-12-14 起换凭据时一起清掉（`staleSessionPatch`）。CD2 没这个问题：令牌缓存键带着地址、用户名和口令的哈希。

## Emby 与播放

- `scripts/lab.mjs emby up|main|down` 起一次性 Emby 环境（转给 `scripts/emby-lab.sh`，端口换成 8097，不和自己常跑的 8096 撞）。真 Emby 的响应形状（`MediaSource.Id` 的 `mediasource_` 前缀、strm 条目的 Container、PlaybackInfo 默认给 TranscodingUrl）假 Emby 验不出来。
- 用浏览器验播放前先查 `document.visibilityState`：后台 / 隐藏标签页里 Chrome 推迟加载媒体元素，播放器转圈、代理日志里没有流请求，不是代理的问题。hidden 时改用页面里 `fetch(url, {redirect: "manual"})` 看是否 302，再 `curl` 带浏览器 UA + Referer + `Sec-Fetch-Dest: video` 取直链。
- PlaybackInfo 要带 DeviceProfile 才能看出 `SupportsDirectPlay` / `DirectStreamUrl` 指向哪。
- strm 指向 Emby 读不到的路径（2026-12-16，官方镜像 4.9.3，直链换成本机假 CDN）：走代理照样能播能拖，但 Emby 自己不知道片长，联网刮削、nfo 里的 `<runtime>` 都补不上。续播看播放器：`/Sessions/Playing/Progress` 里带 `RunTimeTicks` 的记得住，片长还会存到条目上，之后别的播放器也正常；只在开始 / 停止那条里带不算。**Emby 网页版一条都不带，一停就记成「已看完」**，拿它验续播会误以为谁都不行。strm 写成会 302 的 http 地址没有这个问题：ffprobe 跟着跳、探得出流和片长，客户端直连 Emby 端口也能播。
- Emby 服务端自己取 http strm 时**不带 User-Agent**，ffprobe 带的是 `Lavf/59…`（同上）。115 直链和 UA 绑定，不带 UA 的换出来能不能用还没在真 115 上验。
- 只凭 API Key 能做的（同上）：`/Environment/DirectoryContents` 列 Emby 那边的目录，`/Environment/ValidatePath` 看目录在不在（204 / 404），`POST /Library/VirtualFolders` 建媒体库。建库要自己把 `/Libraries/AvailableOptions` 里默认启用的刮削器填进 `TypeOptions`，不填就一个都不启用。

- Emby 的目录和媒体库接口（2026-12-16，官方镜像 4.9.3，API Key）：
  - `/Environment/Drives` 列出它那边所有挂载点（容器里就是 compose 里挂的那几个），要在 Emby 那边找目录先看它，别从 `/` 一层层列：里面挂着网盘的话，每列一层就是一次网盘请求。
  - `DirectoryContents` 对不存在的目录、对文件都回 404；名字带点开头的文件也列得出来。
  - 建库：目录不存在回 400「The specified path does not exist」；**重名不拦**，列表里会有两个一样的；混合类型是不带 `collectionType`。`AvailableOptions` 里有 `DefaultLibraryOptions`，`TypeOptions` 已经按默认勾好，直接拿来用；里面默认开着「Image Capture」，会为了截图去读片子。
  - 往已有的库里加目录（`/Library/VirtualFolders/Paths`）要传库的 Guid，只传名字回 500。
  - `POST /Users/AuthenticateByName` 密码错、没这个人都是 401，一个说法；登录换 `/Auth/Keys` 之后退掉会话，密钥照样能用。
  - `/Sessions` 里拿 API Key 发的请求也算一个会话，`DeviceId` 就是服务器自己的 Id。
  - 没起过名字的 Docker 版，`ServerName` 就是容器 id（12 位十六进制），别原样念给人听（2026-12-17）。
- Emby 的启动和设置向导（2026-12-17，官方镜像 4.9.3 和 4.10.3，两个版本一样）：
  - 启动中所有接口回 `503`，正文是「Emby Server is loading. Please try again shortly.」；更早有一小段是连不上或者空的 500。
  - 没设过的，`/Startup/*` 不用登录就能用；走完 `/Startup/Complete` 就要登录了（401）。看 `GET /Startup/Configuration` 通不通就知道设没设过。
  - `POST /Startup/Configuration` 只存 `UICulture`，刮削语言和地区写了也不存，要在建库时按库给。
  - **不调 `/Startup/RemoteAccess` 的话自动端口映射（`EnableUPnP`）是开的**，会去路由器上开端口。用接口走向导的要明着关。
  - `/Startup/User` 能反复调，以最后一次为准。
  - 官方镜像默认用 uid 2 跑，root 建的目录它读得到写不进。身份用环境变量 `UID` / `GID` / `GIDLIST` 给，它自己会改 `/config` 的归属。
- **纯三位数的文件名会被拆成「季 + 两位集号」**（2026-12-20，用户的 Emby，只读看的日志和 TMDB 缓存）：`Season 01/172 4K.mkv` 被当成第 1 季第 72 集，入库 34 秒后去 TMDB 查的就是 `season/1/episode/72`；161–171 整理前也被认成 61–71。整理成 `S01E172` 就对了。追更把原名新集放进已经整理好的季目录时最容易撞上。
- 本机常驻着别的 Emby（8096）时，OpenStrm 的自动查找和代理默认回源都会碰到它。实验前在进程里把 8096 转走：预加载里改 `net.Socket.prototype.connect`，比改 fetch 管用，代理回源用的不是 fetch。

## 实验环境的通用做法

- 环境用 `scripts/lab.mjs` 起（`help` 有全部用法）：隔离库、后端、前端、无头 Chrome、OpenList / PanSou / CD2 / Emby 的容器都在里面。下面是它没管、或者值得知道原因的。
- 只读拷配置库（2026-12-15 试出来的）：有进程开着库的时候，最近的改动还在 `-wal` 里，用 `immutable=1` 读不到，**也不报错**，拿到的就是旧值；没进程开着的时候，不带 `immutable=1` 去读，SQLite 又会在原库旁边留下 `-wal` / `-shm`。所以看旁边有没有非空的 `-wal` 再决定带不带，`lab.mjs db` 就是这么拷的。手工拷的话先停后端，再 `sqlite3 "file:config/openstrm.db?mode=ro&immutable=1" ".backup <目标>"`。
- SQLite 删掉的行还留在空闲页里（`secure_delete` 默认关）：要把库给别人看，或者指望「删了就没了」，得 `vacuum`。
- 切断出站网络：`HTTP_PROXY` / `HTTPS_PROXY` 指到一个没人听的端口，**大小写两种变量都要设**，axios 先看小写的；`fetch` 要另外给 `NODE_USE_ENV_PROXY=1` 才认代理。
- 造超时：真网盘上等不来超时，可以给 lab 后端 `tsx --import` 一个预加载，往 axios 加拦截器按规则注入 `ECONNABORTED`，分「请求不发出去」和「请求照发但回话丢掉」两种（后者测「其实做成了」）。界面列目录会先把注入用掉；115 全量同步的导出树会调删除接口删临时文件，注入删除时别同时跑同步。
- 探测脚本错误只打 `name / code / message`；整个 axios 错误对象里有请求头，请求头里有 cookie。
- 磁盘：Docker 里删掉的文件要容器退了才释放；实验结束 `docker rm -f`，必要时 `docker system df` 看构建缓存。
- 只看界面、不碰真网盘：`lab.mjs db --empty` 再 `up --fake`，预加载是 `apps/backend/src/test/lab/fake-world.ts`（FakeDrive 加一套配好的分享、TMDB、搜索结果、海报）。场景不够就往它的几张表里加；只这一次用的写个预加载，`up --fake --import <文件>`。
- 浏览器冒烟不用等扩展连上：`lab.mjs shot` 截一页，多步的引 `scripts/lab/browser.mjs`，用法和坑写在那个文件开头。扩展操作的窗口在后台时，定时器会变慢、点击常到不了页面，无头 Chrome 没这两样。
- 自己的 `next dev` 开着时别在同一份代码里跑 `pnpm build:frontend`：会盖掉它的 `.next`，页面全黑，只能重启 dev。

### macOS 的 Docker 里，本地名字的两种写法（2026-12-17）

- macOS 的盘不分大小写，也不分 é 的两种 Unicode 写法（合成的一个字符 / 字母加符号），名字留着先建的那种。Docker Desktop 的共享目录照搬这个行为，写法原样进出。
- 在容器里用另一种写法碰过一次**目录**（`stat`、`mkdir -p`、读写里面的文件都算），下一次用原名列它必报一次 `ENOENT`，再列就好。目录改名成带重音的新名字之后头一次列也是。目录改名成自己的另一种写法报 `EINVAL`，文件则是返回成功但什么都没变。
- 所以：从网盘的名字开本地文件要先过 `strm/local-names.ts`；列目录用 `lib/fs.ts` 的 `listDirents`。
- **宿主机上跑测试测不出这些**，只有容器挂 macOS 目录才有。动到本地文件名、列目录、改名的，按 unicode-names.md「测试」里的办法把用例在容器里再跑一遍。

### 直链 403 先查 UA（2026-11-05）

- 115 直链和取链时的 User-Agent 绑定：实验脚本里拿 `provider.downloadLink` 之后自己 `openRangeSource` 读，不带设置里的 `user-agent` 就一律 403，换文件、等两分钟都没用；带上就 206。看到 403 先查 UA，再怀疑同文件连接上限。

### PanSou lab（2026-12-15）

- `scripts/lab.mjs pansou up`，用纯接口版 `ghcr.io/fish2018/pansou:latest`（arm64 压缩后 13 MB，跑起来约 57 MB 内存）。镜像自己不带频道和插件，名单在上游仓库的 `docker-compose.yml` 里；脚本从那里取环境变量，容器自己起（只绑本机、不自启、不挂卷）。实测 111 个频道、71 个插件。
- 搜「末日地堡」：头一次 9.7 秒、456 条（115 的 15 条），十几秒后再搜 468 条，走缓存 0.1 秒。
- 频道、代理都是环境变量：改 lab 目录里的 `pansou/docker-compose.yml`，`pansou down` 再 `up`。

### CD2 lab 实例（2026-11-09）

- 起法在 `scripts/lab.mjs cd2 up` 里（照下面几条写的）；登录、扫码、生成令牌要在它的网页上手动做。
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
