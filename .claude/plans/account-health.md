# 账号状态：登录失效在「账户」页和全站看得见

<!-- 不写 cookie / 令牌 / 口令 -->

## 起因（2026-12-14）

用户问：账号过期的情况下，状态有没有在前端页面共享、有没有在账户页提示。按代码查下来两样都没有：

- 账户页只有「账户名称 / 账户类型 / 认证信息 / 操作」四列；`GET /api/account` 只回掩码后的凭据，`accounts` 表也只有名称、类型、凭据和时间。后端没有任何地方记「这个账号现在坏了」。
- 侧栏只有「整理」和新版本两个角标，没有横幅，前端也没有跨页面的推送，全靠各页轮询自己的数据。
- 后端认「登录失效」的规则是统一的（`drive/errors.ts` 的 `accountIssueOf`），但认出来以后各功能只记在自己那里：

| 在哪撞上 | 后端怎么处理 | 用户在哪看到 |
|---|---|---|
| 同步任务起不来（拉目录树就失败） | 写一条失败的执行记录，只存文字；发 Telegram | 任务列表「上次运行」的红字、历史页 |
| 同步中途整轮停 | 失败分类成「登录失效」 | 日志页，带「查看账号」按钮 |
| 网盘监控 | lastError + Telegram | 网盘监控页「最近错误」 |
| 追更 | 订阅进出错状态 + Telegram | 追更页每条订阅各写一遍 |
| 收藏夹建索引 | 暂停，记 indexError | 收藏夹页对应条目 |
| 整理 | 记成「网盘拒绝」 | 整理页、侧栏整理角标，看不出是账号的问题 |
| 元数据上传 | 停下，「网盘登录失效」 | 任务卡片上的上传状态 |
| Emby 302 取直链 | 只写日志 | 看不到 |

由此带出来的问题：

1. 所有提示都把人指到账户页（Telegram「请到「账户」页更新」、日志页「查看账号」、`download/failure.ts` 风控的建议写着「看「账户」页的状态」），账户页本身却什么都不说。
2. 没配 Telegram 就只能自己碰上：同一次失效散在六七个页面，各写各的，没有地方汇总。
3. 任务起不来时「是登录失效」这个判断只交给了通知，执行记录里只存文字（`task/runner.ts` 的 `recordFailedStart`）。
4. 网盘监控只在启动时给每个账号起一次（`life/monitor.ts` 的 `doStart`）：启动时 cookie 已经失效的账号，换完 cookie 不会自己起，要去监控页手动重启。
5. 保存时只查 115 网页版 cookie 的形状、CD2 有「检查连接」；115、夸克、OpenList 贴一份过期的 cookie 也能存上。
6. OpenList 改了密码：`openlistLogin` 被拒时抛 `OpenList 登录失败：password is incorrect`（code 400），`classifyError` 和文案兜底都认不成登录失效，各分类器都当普通错误。
7. 整理页的提示写「到「账号」页」（`lib/organize.ts`），侧栏叫「账户」。

2026-12-14 用户让按分析里的推荐做（下面第 1～6 节全做）。

## 方案

### 1. 账号状态记录（后端，新文件 `services/drive/account-health.ts`）

每个账号按「在哪撞上的」（area）分开记：

| area | 界面叫法 |
|---|---|
| `task` | 同步任务 |
| `monitor` | 网盘监控 |
| `follow` | 追更 |
| `library` | 收藏夹 |
| `upload` | 元数据上传 |
| `check` | 检测 |

一条记录：`{ area, issue: "auth" | "blocked", source?, message, since, at }`。source 是那一处的具体对象（任务的「源 → 目标」、订阅名），message 是网盘回的原话（截 300 字），since / at 是第一次 / 最近一次撞上的时间（毫秒）。

**为什么按 area 分**：只记一条的话，一处成功就把另一处的失败抹掉。115 网页版 cookie 就是这样：监控走 webapi 能成，同步走 proapi 报「请重新登录」，只记一条会两边来回翻。按 area 分，每处只清自己的。

- `recordAccountIssue(account, issue, area, { message, source })`：issue 不是 auth / blocked 的直接忽略，调用方把 `accountIssueOf` 的结果原样传进来就行。
- `noteAccountOk(account, area)`：这一处又成了，清掉这一处的记录；`check`（手动检测通过）清掉全部。顺带记「最近一次访问成功」的时间和 area，只放内存不落库：监控每轮都成功一次，每次写库不值。
- `clearAccountHealth(account)`：换了凭据、删了账号时清空。
- `accountHealth(account)` 给 `{ status, entries, okAt?, okArea? }`：有 auth 是「登录失效」；只有 blocked 是「被风控」；都没有但内存里有成功记录是「正常」；什么都没有是「未知」（重启后还没用到这个账号）。
- 落库：kv `account.health`（`Record<账号名, 条目[]>`，`db/keys.ts` 新增 `account.*` 命名空间），有变化才写。进程重启后失效记录还在，「正常」要等下一次访问。

记和清的地方（判断一律用 `accountIssueOf(provider, err)`，和两个失败分类器同一份规则）：

| area | 文件 | 什么时候记 | 什么时候清 |
|---|---|---|---|
| task | `task/runner.ts` | 起不来（拉目录树就失败）；同步中途整轮停（`failOne` 里 auth / blocked） | 拉到目录树 |
| monitor | `life/monitor.ts` | 门禁没过；一轮失败 | 门禁过了；一轮成了 |
| follow | `follow/service.ts` | 现在发账号告警的两处；转存失败 | 转存成功（见实施记录） |
| library | `library/indexer.ts` | `attempt` 里账号问题暂停 | `share.info` 成功（见实施记录） |
| upload | `meta-sync/uploader.ts` | 登录失效 / 被限制停下的两处 | 传成一个 |
| check | 检测接口（第 3 节） | 检测撞上 | 检测通过（清全部） |

`loadRemoteEntries` 现在只用 `provider.classifyError`，改成 `accountIssueOf`（多了结构化的登录码和接口文案兜底）；启动失败的通知跟着用同一个判断。

### 2. 换凭据

- `PUT /api/account`：凭据真变了就 `clearAccountHealth`，并在 `services/events.ts` 登记、发 `account.credentials` 事件。「真变了」= cookie、password、apiToken、OpenList 用户名（account）、CD2 用户名（username）、地址（url）任一样和库里的不同；编辑表单把掩码原样交回的不算（`unmaskAccountPatch` 之后再比）。判断放 `drive/credentials.ts` 的 `credentialsChanged(before, after)`，按字段比、不按类型分叉。OpenList 的 token / expiresAt 是任务写回的，不算。
- `DELETE /api/account`：清掉那个账号的记录。
- 网盘监控听这个事件：这个账号当初没起来（门禁没过）就再起一次；在跑但在退避就 `nudge` 一轮，不用等最多 10 分钟的退避。

### 3. 接口

- `GET /api/account`：每个账号多一个 `health`。
- `GET /api/account/health`：只回有问题的账号 `{ accounts: [{ name, accountType, health }] }`，全站轮询用，不带凭据。
- `POST /api/account/check { name }`：用这份凭据真访问一次网盘。回 200：`{ ok: true, health }` 或 `{ ok: false, issue, message, health }`；issue 为 null 是网络这类不是账号的问题，不记。账号不存在 404。

检测怎么访问：`DriveProvider` 加可选的 `probe(signal)`——发一次最便宜的、要登录态的请求，失败原样抛：

- 115：根目录列表带 fresh。不带的话会碰上进程内 5 分钟的目录缓存，刚换的 cookie 可能根本没碰网盘就「通过」了。
- 夸克：列根目录（夸克没有自己的目录缓存）。
- OpenList / CD2：列根目录，**不带 refresh**。OpenList 的 refresh 要写权限，只读账号会回 403「Refresh without permission」，被 `classifyError` 当成登录失效。
- 没实现 `probe` 的（FakeDrive）用 `listDir(rootId)` 兜底。

115 另外按 `credentialProblem` 查形状：网页版 cookie 列得了目录、跑不了任务，检测要说出来（记 auth，文案用 `WEB_COOKIE_MESSAGE`）。

### 4. OpenList 登录被拒认成登录失效

`openlistLogin` 里 OpenList 明确回了失败（`code !== 200`）时抛 `OpenlistLoginError`（`OpenlistError` 的子类）；登录请求本身连不上的标 transport。`OpenlistProvider.classifyError`：登录被拒且不是 transport → auth；429（登录失败太多次）→ blocked。

### 5. 界面

- **全站共享**：`components/account-health.tsx` 的 `AccountHealthProvider` 放在 `LayoutWrapper` 里包住侧栏和内容，60 秒轮询 `/api/account/health`（`usePolling`，标签页在后台不拉），切页面时也拉一次；`useAccountHealth()` 给消费方 `problems`（按账号名）和 `refresh()`。
- **侧栏「账户」**：有问题的账号数，红色角标（和「整理」角标同一个 `SidebarMenuBadge`）。
- **账户页**：
  - 新的「状态」列，手机卡片里同样一行：登录失效（红）/ 被风控（黄）/ 正常（绿，悬停看最近一次访问成功的时间和来源）/ 未检测（灰）。有问题的下面一行写「同步任务 · 3 分钟前」和网盘原话（截断，悬停看全文），多处出错的加「还有 2 处」。
  - 失效的那一行给「重新扫码」（115）/「更新 cookie」（夸克）/「更新密码」（OpenList）/「更新令牌」（CD2）按钮，打开编辑框。
  - 每行加「检测」按钮；保存账号后自动检测一次，结果 toast。
  - 列表 60 秒静默刷新一次。
- **任务页**：任务行的账号徽标，账号有问题时变红、带警告图标，点了去账户页，title 写清原因。
- **日志页**：启动就失败、而且是账号问题的执行记录，`summary.stopped` 写上（复用 `TaskStopInfo`，reason = auth / blocked，remaining = 0），横幅显示「同步中止：账号登录失效（读取 115 网盘目录失败：请重新登录）」+ 建议；auth / blocked 的整轮停横幅加「去「账户」页」链接。
- `lib/organize.ts` 的「到「账号」页」改成「到「账户」页」。

### 6. 智能体

`overview` 的 accounts 每项有问题时多一个 `problem`（例如「登录失效：同步任务 3 分钟前报『请重新登录』，到「账户」页更新」）。不加新工具，工具列表不变。

### 通知

不变：Telegram 的账号告警还是原来那几处发，同一账号同一原因一小时一条。状态记录只记、不发。

### 不做

- **不改 Telegram 告警的来源和频率。** 这次解决的是界面上看不见；通知那边已经按账号去重。要统一成「记一处就发一条」另说。
- **整理、复制队列、Emby 302 代理这一轮不接。** 整理和复制有自己的失败界面（「网盘拒绝」、复制队列）。302 代理是单独的进程，API 进程内存里的记录看不到它，要接就得改成每次读库。同一个失效的 cookie，同步任务和监控一般更早撞上。
- **不做后台定时巡检账号。** 只靠各功能访问时顺带记，加上手动检测。定时去撞一个已经失效的 cookie，对 115 的风控没有好处。
- **不估 cookie 的到期时间。** 115 / 夸克的 cookie 没有可读的到期时间；OpenList 的 token / expiresAt 自动续，不展示。
- **不加迁移。** 状态放 kv；执行记录的 summary 是 JSON 列，加字段不用迁移。
- **手机顶栏不加红点。** 侧栏抽屉里有角标，任务页的账号徽标也会变红。

## 测试

单元（`*.test.ts`）：

- `drive/credentials.test.ts`：`credentialsChanged`——掩码原样交回不算、换 cookie 算、换地址算、只写回 OpenList token 不算。
- `drive/providers/openlist.test.ts`：登录被拒 → auth；登录 429 → blocked；登录连不上 → null。
- 前端 `lib/account-health.test.ts`：状态的文案和色调、「同步任务 · 3 分钟前」、「还有 2 处」、更新凭据按钮按类型的叫法。

集成（`*.itest.ts`）：

- `drive/account-health.itest.ts`：记 / 清；area 之间互不影响；check 清全部；落库后丢掉内存重读还在；okAt 不落库。
- `routes/account/health.itest.ts`（新）：列表带 health；`/api/account/health` 只回有问题的；PUT 换 cookie 清、PUT 掩码原样不清；DELETE 清；检测——FakeDrive 正常 → ok 并清掉旧记录、登录失效 → auth 并记上、网络错 → issue null 不记、账号不存在 404、115 网页版 cookie → auth。
- 同步任务：起不来记 task + `summary.stopped`；拉到目录树清掉；中途整轮停记上。
- 网盘监控：门禁没过记 monitor；发 `account.credentials` 后补起来并清掉。
- 追更 / 收藏夹 / 元数据上传：各一条，撞上登录失效记上。

浏览器冒烟（全新 scratch 库 + 假账号）：账户页四种状态、检测按钮、保存后自动检测、侧栏角标、任务页徽标、日志页横幅；浅色 / 深色、宽屏 / 390 窄屏。

真机清单（lab 库拷贝；只有列目录这类只读操作，不动网盘内容）：

1. lab 库里把 115 账号的 cookie 改坏 → 跑 lab 任务 → 账户页「登录失效 · 同步任务」、侧栏角标、任务页徽标、日志页横幅。
2. 账户页「检测」→ 登录失效；编辑换回好的 cookie → 自动检测通过 → 状态清掉、角标消失。
3. 网盘监控：坏 cookie 时启动 → 那个账号没起来；换好 cookie → 自动起来，监控页显示在跑。
4. 夸克同 1、2（有夸克账号的话）。
5. OpenList（本机 lab 容器）：改错密码 → 检测 / 任务 → 登录失效；改回 → 正常。

## 进度

- [x] 方案（2026-12-14）
- [x] 阶段 1：状态记录 + 接入点 + 接口 + 账户页 / 侧栏 / 任务页（2026-12-14）
- [x] 阶段 2：检测 + 保存后自动检测 + 监控补起 + OpenList 登录被拒（2026-12-14）
- [x] 阶段 3：执行记录 stopped + 日志页链接 + 智能体 overview + 叫法（2026-12-14）
- [x] 全量测试 + 浏览器冒烟（2026-12-14）
- [x] 真机（2026-12-14，两轮：115 / 夸克，OpenList 真容器、智能体、网页版 cookie）
- [x] 评审（2026-12-14，medium，5 条全修）

## 实施记录（2026-12-14）

按方案一次做完第 1～6 节（还没提交）。和方案不一样的地方：

- **追更的「清」放在转存成功之后，不是列到分享之后。** 列分享不一定要登录态，拿它当「账号是好的」会把转存撞上的登录失效抹掉（追更这一处自己来回翻）；转存一定要登录态。
- **收藏夹的「清」放在 `share.info` 成功之后，不在 `attempt` 里。** `attempt` 也包着 `share.open`，115 的 open 是空操作、不问网盘（registry 的 `observeShare` 也因此不把它算成功）。
- **检测只有 115 实现了 `probe`。** 夸克、OpenList、CD2 列根目录（不带 fresh）本来就会真问一次，用调用方的兜底就够了；只有 115 的进程内目录缓存会让「列一下」根本不碰网盘（缓存键里只有 cookie 前 20 个字符，同一个人换了 cookie 也会撞上旧的）。115 的 probe 列一条根目录、带 fresh。
- **网盘监控「按了停」之后不再自己起。** 一个账号都没起来时 `stopLifeMonitor` 原来直接回「未在运行」、不掐这次启动，换凭据的监听还挂着；加了：没在跑时也把监听摘掉。新的一次启动（`doStart`）换掉旧的一批之前也先摘。
- **OpenList 顺带修了一处：** 登录那一步的「user not found」原来会被 `isOpenlistMissing` 当成路径没了（同步会报「源目录不存在」），现在登录错误不算。登录请求连不上的标 transport（原来是 false，下载分类器当 unknown，整理当 transient，现在两边都按网络错误重试，结果一样）。
- **通知**：来源和频率没动。启动失败那条改用 `accountIssueOf` 之后认得更全——OpenList 改了密码起不来，Telegram 现在发的是「网盘账号需要处理」那种账号告警，以前是「任务启动失败」。

改动的文件：

- 后端新增 `services/drive/account-health.ts`（状态）、`services/drive/account-check.ts`（检测）；`db/keys.ts` 加 `account.health`；`services/events.ts` 登记 `account.credentials`。
- 接入：`task/runner.ts`（起不来记 + `summary.stopped`、中途整轮停记、拉到目录树清）、`life/monitor.ts`（门禁 / 一轮失败记、成功清、换凭据补起或插一轮）、`follow/service.ts`（三处记、转存成功清）、`library/indexer.ts`（暂停前记、`share.info` 成功清）、`meta-sync/uploader.ts`（两处记、传成一个清）。
- `routes/account/index.ts`：列表带 health、`GET /api/account/health`、`POST /api/account/check`、PUT 换了凭据清并发事件、DELETE 清、POST 新建也清（同名旧账号删之前那一轮撞上的）。
- `drive/credentials.ts` 的 `credentialsChanged`；`drive/errors.ts` 的 `accountIssueOfMessage`；`download/failure.ts` 的 `accountStopInfo`；`DriveProvider.probe?`；`openlist/client.ts` 的 `OpenlistLoginError`。
- 智能体：`overview` 的账号带 `problem`，工具说明里加了一句；工具列表不变。
- 前端：`lib/account-health.ts`（文案 / 色调 / 一句话说明）、`components/account-health.tsx`（全站共用的 Provider，放在 LayoutWrapper 里）、侧栏「账户」红色角标、账户页状态列 + 检测按钮 + 保存后自动检测 + 60 秒静默刷新、任务页账号徽标、日志页整轮停横幅的「去「账户」页」、`lib/organize.ts` 的叫法。

用例：

- 新文件：`drive/account-health.itest.ts`（7 条）、`routes/account/health.itest.ts`（9 条）、前端 `lib/account-health.test.ts`（6 条）。
- 追加：`credentials.test.ts`「credentialsChanged：…」；`openlist.test.ts`「classifyError：换 token 被拒是账号问题…」「isOpenlistMissing：登录那一步的「user not found」不算路径没了」；`cloud115.test.ts`「probe（账户页的检测）…」；`runner.itest.ts`「起不来是因为账号（OpenList 改了密码）…」「同步中途撞上登录失效（取直链 401）…」；`monitor.itest.ts`「门禁没过（登录失效）记进账号状态…」「一个账号都没起来时按了停…」「在跑的循环撞上登录失效记一笔…」；`follow/service.itest.ts`「cookie 失效记进账号状态的追更那一处…」；`library-index.itest.ts`「账号登录失效：暂停（带原因）并记进账号状态的收藏夹那一处…」；`meta-sync.itest.ts`「账号问题（登录失效）→ 整个停下…」加了状态的断言；`mcp.itest.ts`「总览和任务列表…」加了 problem 的断言。
- `monitor.itest.ts` 里原有的「来源报 warnings…」断言「日志里没有『轮询失败』」改成只看账号 A：日志环全文件共用，新加的 Q 账号用例留下的「轮询失败」会串进来。

全量（2026-12-14）：后端 `pnpm test` 1988 条全过（5 分 29 秒）；前端 61 条全过；`pnpm typecheck`、`pnpm lint`、`scripts/check-hygiene.sh` 都过。

### 浏览器冒烟（2026-12-14）

扩展没连上，用无头 Chrome + CDP 小脚本。全新 scratch 库，后端 4100（只听 127.0.0.1，`HTTPS_PROXY` 指到连不上的端口，出站 https 一律不通），前端 `next dev` 3223。预加载把 115 / 夸克账号换成 FakeDrive（cookie 带 BAD 当登录失效、带 BLOCK 当被风控，换掉标记就好）；OpenList 走真 Provider，连本机一个假 OpenList（密码 wrong 回 `code 400 password is incorrect`）；CD2 指向连不上的地址。建 5 个账号、4 个任务，各跑一次，状态全是从真代码路径上长出来的：

| 场景 | 结果 |
|---|---|
| 跑任务 | 主账号 500 issue auth、家里的OpenList 500 issue auth（登录被拒，以前认不出）、夸克小号 403 blocked、备用115 200；`/api/account/health` 回这三个，area 都是 task |
| 账户页（1440 浅色 / 暗色） | 状态列：登录失效（红）+「同步任务（/tv → tv） · 1 分钟前」+ 网盘原话 +「重新扫码」；OpenList 那行是「更新密码」；夸克小号「被风控」（黄）；CD2「未检测」；备用115「正常」。侧栏「账户」角标 3 |
| 390 窄屏卡片 | 状态一行在名字下面，原话折两行，底部「编辑 / 检测 / 删除」 |
| 任务页 | 三个有问题账号的任务徽标变红 / 黄、带警告图标，title 写在哪撞上的和原话；备用115 那个还是灰的 |
| 日志页（主账号那次执行） | 横幅「同步中止：账号登录失效（读取115 网盘目录失败：登录超时，请重新登录（errno 990001））」+ 建议 +「去「账户」页」 |
| OpenList 点「检测」 | toast「账号「家里的OpenList」登录失效：OpenList 登录失败：password is incorrect」 |
| 「更新密码」→ 改对 → 保存 | 「账号更新成功」+ 自动检测「能正常访问网盘」，那行变「正常」，角标 3 → 2 |
| 主账号「重新扫码」→ 编辑框（带扫码面板）→ 换 cookie → 保存 | 自动检测通过，变「正常」，角标 2 → 1 |
| CD2 点「检测」 | toast「没检测成（不像是账号的问题，多半是网络）：CD2 GetSubFiles 失败：连不上 …」，状态还是「未检测」 |
| 回任务页 | 只剩夸克小号的徽标是黄的 |
| 390 暗色、打开侧栏抽屉 | 「账户」角标 1，红色 |

冒烟和自查发现的问题（已修）：

- 账户页状态列的网盘原话被截在半截、没有省略号：表格单元格默认 `whitespace-nowrap`，`line-clamp-2` 不起作用。状态那一格加 `whitespace-normal`，复看折成两行。
- 侧栏「账户」角标在账户页（菜单项激活）和悬停时变成灰色，暗色下看不出是告警：shadcn 的 `SidebarMenuBadge` 在 `peer-hover` / `peer-data-[active=true]` 时把字色换成侧栏前景色。角标上把这两个变体也写成 `text-destructive`，复看是红的。（「整理」角标一直是这样，没动。）
- （自查，冒烟之前改的）保存后「刷新列表」和「自动检测」原来是一起发的，晚到的列表会把检测刚写上的状态盖回「未检测」：改成先等列表回来再检测。

日志：lab 后端日志里除了改口令前那条「仍在使用默认密码」之外没有告警和报错。收尾：后端、前端、假 OpenList、无头 Chrome 都停了，端口 3223 / 4100 / 4199 / 9333 都空了；scratch 库里只有假账号。

## 真机验证（2026-12-14）

**环境**：`config/openstrm.db` 用 sqlite backup 只读拷到会话 scratchpad 的 `lab1214/`（600 权限）。拷贝是旧库（只跑过 15 个迁移），lab 后端起来时一路迁到 0032，迁移顺带验了一次。消毒：Telegram / Emby / HDHive / TMDB 清空；监控不自启，监控账号只留「115」、latest；删掉 3 个生产任务和 1 条收藏夹；清掉云下载回执；管理口令换成临时的。后端 4100（只听 127.0.0.1），前端 `next dev` 3223，浏览器扩展没连上，用无头 Chrome + CDP 小脚本。账号就是拷贝里的两个：「115」（iOS 端 D1 cookie）和「kuake」（夸克）。原 cookie 整份存在 600 权限的 `secrets.json`，只拿来往表单里填回去，没进对话。lab 任务一个：「115」的 `/lab1214-health` → `lab1214-health`，网盘上故意没有这个目录（只验起不来，不同步任何东西）。全程没往网盘写东西。

| 场景 | 结果 |
|---|---|
| R1 基线 | 两个账号「未检测」。点「检测」：115（列一条根目录、带 fresh）、夸克（列根目录）都提示「能正常访问网盘」，变「正常」 |
| R2 编辑框把「115」的 cookie 换成随便拼的（假 UID）→ 保存 | 自动检测：「账号「115」登录失效：115：登录超时，请重新登录。（errno 990001，/files）」；状态「登录失效 · 检测 · 刚刚」+ 原话 +「重新扫码」；侧栏角标 1 |
| R3 任务页点 lab 任务「开始同步」 | 「读取115 网盘目录失败：登录超时，请重新登录。（errno 990001，/files/getid）」；执行记录 `stopped.reason = auth`，message 带原话，advice 指到账户页；日志页横幅 +「去「账户」页」；账户页「同步任务（/lab1214-health → lab1214-health） · 刚刚，还有 1 处」 |
| R4 cookie 还坏着，网盘监控页点「启动」 | 「115：115 生活事件不可用：115 behavior/detail error: 请重新登录，请检查 cookie」；115 没起来；账号状态三处 monitor / task / check 都是 auth，最前面「网盘监控 · 刚刚，还有 2 处」 |
| R5 状态格「重新扫码」→ 编辑框填回原 cookie → 保存 | 「账号更新成功」+ 自动检测「能正常访问网盘」，状态「正常」，角标没了。监控日志「账户页换了凭据，再启动一次」→「启动：来源 proapi，模式 latest，间隔 60s」，115 在跑，没去监控页手动重启；看完点「停止」 |
| R6 cookie 好了再跑 lab 任务 | 「远端目录树里找不到源目录：/lab1214-health 不存在或已改名…」，没算成账号问题；账号还是「正常」（悬停：最近一次访问网盘成功：刚刚（网盘监控）） |
| R7 「kuake」：编辑框换假 cookie → 保存；「更新 cookie」填回原来的 → 保存 | 「账号「kuake」登录失效：夸克 /file/sort 失败：require login [guest]」、角标 1；填回后「正常」、角标没了 |
| R8（修补后复跑）接口换假 cookie（不走界面、不自动检测）→ 任务页点开始 | 起不来之后 1.0 秒，行上的账号徽标变红，title「账号「115」登录失效（同步任务（/lab1214-health → lab1214-health） · 刚刚：…」；接口换回原 cookie，检测 ok |

**真机发现的问题（已修）**：

- 任务起不来之后，任务行上的账号徽标要等全站那份状态下一次轮询（最长 60 秒）才变红：任务页刷新任务列表时没顺带拉账号状态。修法：`home/page.tsx` 的 `fetchTasks` 每次顺带 `refreshAccountHealth()`（启动后、取消后、任务跑着时 5 秒一次的轮询都走它）。前端页面没有组件测试，靠 R8 复跑验：1.0 秒变红。

**没验**：

- OpenList 真容器的登录被拒：本机没有 openlist 镜像，要从 Docker Hub 拉，等用户定。现在只在后端用例（runner.itest 的假 OpenList 回 code 400）和冒烟的假 OpenList 上验过，OpenList 真回哪个 code（400 / 403 / 429）没对过。
- Telegram：lab 照规矩关了，「OpenList 改了密码起不来，按账号告警发」那一处没看到真消息。
- 智能体 overview 的 `problem`：只有 `mcp.itest` 的用例。
- 115 网页版 cookie（A1）的检测：手上没有 A1 cookie，只有用例。

日志：lab 后端日志里没有告警和报错（level ≥ 40 的 0 行）。

收尾：lab 后端、前端、无头 Chrome 都停了，端口 3223 / 4100 / 9333 空了，Chrome 的临时配置删了。网盘上没有留下东西（没写过）。R5 监控起来时，照例调了一次 115 生活事件的开关接口，和生产监控每次启动一样：打开「生活事件」记录，已经开着的不变。夸克请求里如果轮换了 `__puus`，只写回 lab 库。lab 目录 `lab1214/` 还在：库拷贝和 `secrets.json` 带着 115 / 夸克的 cookie，删不删等用户定。

## 真机验证（2026-12-14，第二轮）

用户说 lab 先留着（`lab1214/` 不删，后面测试接着用），接着测剩下的。用户点头后，从 Docker Hub 拉了 `openlistteam/openlist:latest`（arm64 压缩约 66 MB，解开 186 MB）。

**环境**：同一个 lab 库。另起实验 OpenList 容器 `openstrm-lab-openlist`（只听 127.0.0.1:5245，`PUID/PGID=0`，admin 临时口令走 `OPENLIST_ADMIN_PASSWORD`），数据目录和 `/media` 都 bind 在 `lab1214/` 下面；建了一个 Local 存储 `/lab` → `/media`，里面一个 `Show/` 放两个小文件。lab 库里加了：「lab-openlist」账号（指向这个容器）和它的 lab 任务 `/lab/Show` → `lab-ol`；直接写库加的假账号「web115」（UID 中段 A1 的形状，绕过保存时的检查，模拟老版本存进去的网页版 cookie）；为了验智能体临时打开 agent、建一个只读令牌。后端 / 前端 / 无头 Chrome 同第一轮。

**先直接问实验 OpenList**（不经过 OpenStrm）：密码错、用户不存在都是 HTTP 200 + `code 401`「Invalid username or password」，和方案里按老版本 AList 设想的 400「password is incorrect」不一样。连错 5 次后，第 6 次起回 `code 429`「Too many unsuccessful sign-in attempts have been made using an incorrect username or password, Try again later.」，这期间对的密码也回 429。分类器两样都认（401 → 登录失效，429 → 被风控），注释和用例按真话补上了。

| 场景 | 结果 |
|---|---|
| R9 接口建「lab-openlist」→ 账户页「检测」 | 「能正常访问网盘」，变「正常」；账号里存下了登录令牌（token / expiresAt） |
| R10 编辑框把密码改成 wrong → 保存 | 自动检测「登录失效：OpenList 登录失败：Invalid username or password」，角标 1，账号里的令牌清掉了（修补前会拿着旧令牌「通过」，见下） |
| R11 lab 任务点开始 | 「读取OpenList目录失败：OpenList 登录失败：Invalid username or password」；执行记录 `stopped.reason = auth`；行上徽标当场变红，title 指同步任务 |
| R13 智能体（只读令牌，MCP 调 `overview`） | lab-openlist 那项带 `problem`「登录失效：同步任务（/lab/Show → lab-ol） 2026-12-14 15:10:26 报「读取OpenList目录失败：…Invalid username or password」，另有 1 处；到「账户」页更新…」；别的账号没有这个字段。令牌用完收回了，agent 关回去 |
| R12 密码还错着连点「检测」 | 第 1～3 次「Invalid username or password」；第 4 次起 OpenList 回「Too many unsuccessful sign-in attempts…」，toast「被网盘风控：…」。状态标签还是「登录失效」：R11 记的同步任务那处是 auth，悬停看得到两处 |
| R12 这时把密码改对 → 保存 | 之前的记录清掉；自动检测还是 429，状态「被风控」+ 原话——OpenList 限制期内对的密码也拒，这样说是对的 |
| R12 OpenList 解封（重启容器清掉它内存里的计数；实际使用里等几分钟）→「检测」→ 跑 lab 任务 | 「能正常访问网盘」；任务「成功 2/2 个文件」，lab 的 `data/lab-ol/` 下是 `Show.S01E01.strm` 和 `Show.S01E01.nfo`；账号「正常」（最近成功：同步任务），没有记录，角标没了 |
| R14 「web115」（A1 形状）点「检测」 | 不碰网盘就报「登录失效：这是网页版登录的 cookie（UID 里的 A1），能看目录但跑不了同步任务。用「扫码登录」…」+「重新扫码」，角标 1；从界面删掉这个账号后角标没了，`/api/account/health` 为空 |

**真机发现的问题（已修）**：

- **改错的 OpenList 密码，检测照样「通过」**（老问题，新加的检测把它摆到了台面上）：OpenList 的登录令牌缓存在账号里（`token` / `expiresAt`，47 小时），和凭据没有绑定。用户在账户页改了密码，令牌还是旧的，检测直接拿它列目录——47 小时后任务才露馅。改了地址的话，还会把旧令牌发给新地址。修法：`PUT /api/account` 判断凭据真变了时，一并把账号里的 `token` / `expiresAt` 清掉（`drive/credentials.ts` 的 `staleSessionPatch`，按字段看，不按网盘分叉）。CD2 不用改：它的令牌缓存键里带着地址、用户名和口令的哈希。用例：`credentials.test.ts`「staleSessionPatch：…」、`health.itest.ts`「PUT 换了 OpenList 的密码：账号里存着的旧登录令牌一起作废…」；R10 就是修补后跑的。
- OpenList 登录被拒的注释和用例原来按老版本 AList 写（400「password is incorrect」），按上面核到的真话改了：`openlist/client.ts`、`providers/openlist.ts` 的注释，`openlist.test.ts` 加了 401 / 429 的原话。

**没验**：Telegram（lab 照规矩关着）。「OpenList 改了密码起不来，按账号告警发」这一句只有分类和用例，没看到真消息。

日志：lab 后端日志里没有告警和报错（第二轮 level ≥ 40 的 0 行）。

收尾：后端、前端、无头 Chrome 都停了，端口 3223 / 4100 / 5245 / 9333 都空了；实验 OpenList 容器 `docker rm -f` 了，它的数据目录（`lab1214/openlist-data`、`openlist-media`）和镜像留着，后面要用照同样的参数 `docker run` 就能接着用。lab 库里多了「lab-openlist」账号和两个 lab 任务；「web115」已删；agent 关回去了，令牌收回了。网盘上没有留下东西。lab 目录按用户说的留着。

## 评审与修补（2026-12-14）

`/code-review medium`，审的是工作区里的全部改动，5 条都是 important，逐条核实都成立，全部修完：

1. **网盘监控补起和启动 / 停止撞在一起，留下谁也停不掉的循环**。换凭据后的补起正在过门禁时，人在监控页点了启动或停止，补起的门禁结果晚到照样起来；起出来的循环不在 `monitors` 里，停不掉，点启动的话还和新的那条抢同一个账号的游标。修法：门禁过后再看一次，整次被停了、或者这个实例被 dispose 了（新的一次启动换掉 / 停止）就当取消；`doStart` 换代前先掐上一次的信号，停止时一个都没在跑也掐。回归：`monitor.itest`「换了凭据后的补起还在过门禁，人按了停…」「…人点了启动：只起新的那一条…」（去掉修补跑，两条都失败）。
2. **追更：列分享撞上的登录失效，之后列得到但没新集就一直挂着**（原来只在转存成功后清）。修法：记录多一个 `step`（list / receive）。列分享成了只清 list 记的——出过错之后 `serverSaysUnchanged` 一律回 false，下一轮一定会列；转存成了不论哪一步都清。转存撞上的不会被列分享成功抹掉（列分享不一定要登录态）。回归：`follow/service.itest`「追更：列分享撞上的失效，之后列得到（哪怕没有新集）就清…」、`account-health.itest`「带 step 记的，只有同一步又成了才清…」。
3. **OpenList：登录飞着的时候账户页换了凭据，这次登录换来的令牌照样写回**（保存时刚清掉的旧令牌又回来了，检测拿它「通过」）。修法：写回前对一下库里的地址、用户名、密码还是不是这次登录用的那份，不是就不写（`updateAccountWith` + `sameLogin`）。回归：新文件 `openlist/client.itest.ts`「登录飞着的时候账户页换了密码…」（去掉修补跑会失败）。
4. **115 检测只问了 webapi，通过后清掉全部记录，同步任务那边 proapi 撞上的登录失效也被清了**。修法：115 的 `probe` 再拿编出来的 pickcode 问一次 proapi 取直链。回文件层面的错算过：真机核过，目录的 pickcode 回 404「文件上传不完整」，编的回 50015「文件不存在或已删除」；会话不认回 errno 99「请重新登录」。回归：`cloud115.test`「probe（账户页的检测）：webapi … + proapi …」。
5. **元数据上传、网盘监控一轮失败的通知还在用 `provider.classifyError`**，和失败分类器（`accountIssueOf`）不是同一份判断。修法：都换成 `accountIssueOf`；追更的两处也一起换了，记录和判断用同一个结果。原有用例照过（`meta-sync.itest`「账号问题（登录失效）→ 整个停下…」、`follow/service.itest`「cookie 失效 / 封控：走账号告警…」）。

受影响的用例文件一起跑：106 条全过；lint 过。

全量（修补后，2026-12-14）：后端 1995 条全过；前端 61 条全过；`pnpm typecheck`、`pnpm lint`、`scripts/check-hygiene.sh` 都过。

**修补后复跑真机**（同一个 lab 库，只走接口，实验 OpenList 容器用留着的数据目录重新起）：

| 场景 | 结果 |
|---|---|
| 「115」真 cookie 检测（webapi + proapi 编的 pickcode） | ok |
| 换假 cookie 再检测 | auth「115：登录超时，请重新登录。（errno 990001，/files）」 |
| 这时启动监控 | 400「115 生活事件不可用：115 behavior/detail error: 请重新登录…」，115 没起来 |
| 换回原 cookie | 2.5 秒后 115 自己起来（门禁后的新检查没挡住正常补起），检测 ok；停监控后不在跑 |
| 「lab-openlist」检测 | ok，令牌照常写回（凭据没变的写回不受影响） |
| 「kuake」检测 | ok |
| 有问题的账号 | 空 |

lab 后端日志没有告警和报错；容器又 `docker rm -f` 了，监控自启还是关着；lab 目录照旧留着。

## 发布（2026-12-14）

**v2.30.0-rc.2**（预发布，`main` 没动，仍是 192bf7a v2.29.0）：

- 提交：4792ae4 `feat(account)` + dad0121 `docs(plans)`（顺带 rc.1 之后 iOS 端 cookie 上传的记录）+ ad227a0 `chore(release): v2.30.0-rc.2`；tag 注释 `v2.30.0-rc.2`，范围 7dac4dc..ad227a0。
- 发前：改好版本号之后跑了 typecheck / lint / 前端 61 / 前端生产构建 / 后端全量 1995。
- 21:00 UTC `git push origin v2 v2.30.0-rc.2`；21:12 UTC Release 四作业 + CI@v2 全绿（12 分钟）。Docker Hub `v2.30.0-rc.2` = 80b196a9e1f4（amd64 + arm64），`latest` 还是 1737ea0eae86（v2.29.0）；GitHub Release 是 prerelease。
- 没有迁移（账号状态存在 settings 表的 `account.health` 键里），没有新设置项。
- 升级说明交给用户手动贴，要点：账户页「状态」列、「检测」、保存后自动检测、修复按钮；侧栏角标、任务页账号徽标、日志页链接、智能体 overview 的 `problem`；换好凭据后网盘监控自己补起。行为变化：OpenList 登录被拒算登录失效、429 算被风控（任务起不来时 Telegram 改发账号告警）；账户页改了 OpenList 的凭据会作废缓存的登录令牌；115 的检测多一次 App 接口的只读请求。
- 转正前：维护者在服务器上用一段时间，重点看账号失效时的提示和监控补起。

## 监控：启动时没起来的自己再试，单独启停一个账号（2026-12-28）

### 起因

2026-12-28 用户：「网盘监控里的账号单独重启或者停止一个账号吗？现在夸克网盘最近错误：网盘不可用：，请检查 cookie，只要重启一下就恢复了，但是一直显示已停止」。

照代码查下来是三件事：

- **那句错误中间是空的**：夸克监控的门禁是列一次根目录。域名解析出几个地址（v4 + v6）、一个都连不上时，Node 抛的是 `AggregateError`，`message` 是空串，axios 原样带出来（本机 `axios.get("http://localhost:9")` 复现：`message: ""`、`code: "ECONNREFUSED"`）。拼出来就是「网盘不可用：，请检查 cookie」。是网络的事（容器刚起来网络还没通、接口抖了一下），不是 cookie 的事。
- **起不来就一直停着**：`AccountMonitor.start` 过不了门禁就记下原因、收工，只有账户页换了凭据才会再起一次（2026-12-14 做的）。在跑的循环连着失败会退避重试（最长十分钟），起步时失败的反而没人管。所以「重启一下就恢复了，但是一直显示已停止」。
- **没法只动一个账号**：启停是整体的，为了夸克把监控重启一遍，115 的循环也跟着断一次。

### 方案

1. **没起来的隔一阵自己再试**：门禁没过（不管是网络还是 cookie）排一次再试，从半分钟起每次翻倍、封顶十分钟（和在跑的循环连着失败的退避同一个上限）。整次停了、被新的一次启动换掉了、人单独停了的不再试。账号不在了、不支持监控、cookie 和别的账号重复的不试（等多久都一样）。状态里多 `retryAt`。cookie 真失效的也照试：十分钟一次、一次一个请求，别处把它修好了不用再来点。告警照旧走账号告警的节流（同一个原因一小时一条），网络的事不告警、不记进账号状态。
2. **单独启停**：`startLifeMonitorAccount` / `stopLifeMonitorAccount`，接口 `POST /api/life/monitor/account { account, action }`。只在监控整体开着的时候能用；在跑的再启动就是重启（先停干净再起，同一个账号不能有两条循环）；别的账号的循环不动。单独停掉的（状态里 `stopped`）不自动再试、换了凭据也不自己起来，点它的「启动」或者整体重启才再带上。不改设置：进程重启以后照配置里的账号全起。每个账号自己一个中止信号（和整次启动的合在一起），停一个不用等它那一轮跑完。
3. **状态里多 `active`**：监控开着（启动过、还没停）。一个账号都没起来、都在等再试的时候 `running` 是 false，界面要靠 `active` 给「停止」和每个账号的按钮，不然没法让它别再试了。
4. **错误说人话**：`lib/errors.ts` 的 `messageOf` 遇到空的 message 取错误码；夸克、115 的门禁遇到连不上 / 没回应的说「网盘不可用：连不上网盘接口（ECONNREFUSED）」，不再接「请检查 cookie」，也不当成账号问题去告警。
5. **界面**（监控页）：账号多一种状态「等重试」，错误后面写「（N 秒后自己再试）」；状态表每行、手机上每张卡片有这个账号自己的「启动 / 重启」「停止」；监控开着但没有账号在跑时顶上写「没有账号在跑」，「停止」「重启」照给。

### 不做

- 单独停掉的不落库：重启进程、整体重启都会再带上它。真不想监控某个账号，在配置里取消勾选（原来就有）。
- Telegram、智能体不加单账号启停的入口；智能体总览里的 `monitor` 多两种说法（没起来会自己再试 / 已单独停掉）。

### 实施记录（2026-12-28）

工作区里，没提交。

- `services/life/monitor.ts`：`AccountMonitor` 多自己的中止信号、`retryAt` / `stopped`、`scheduleRetry` / `halt`；`restartAfterCredentials` 改叫 `restart`，换凭据和自动再试共用；`startLifeMonitorAccount` / `stopLifeMonitorAccount`（连点两下共用同一次启动；整体启动还在过门禁时等它出结果）；状态多 `active`、`retryAt`、`stopped`。
- `services/life/sources/quark.ts`、`cloud115.ts`：门禁的说法。`lib/errors.ts`：`messageOf`、连不上的码里加 `ERR_NETWORK`。
- `routes/life/index.ts`：`POST /api/life/monitor/account`。
- 前端：`lib/life.ts`（新，纯函数：状态、能点什么、那句提示）+ `lib/life.test.ts`；`app/life/page.tsx` 的按钮和状态；`lib/api.ts` 的类型和接口。
- 文档：`docs/accounts.md`「网盘监控」加一段。
- 用例（`life/monitor.itest.ts`，原 25 条，现 32 条）：「启动那一刻网盘连不上（错误没有 message）…」「没起来的在等自动再试时整体按了停…」「cookie 失效起不来的也隔一阵再试…」「单独停一个账号…」「单独启动：没起来的不用等自动再试…」「单独启停要监控整体开着…」「正在过门禁的时候单独停它…」。把排再试的那一行去掉，头三条里有三条失败（变异核对）。前端 `lib/life.test.ts` 4 条。

### 冒烟和真机（2026-12-28）

**浏览器冒烟**（`db --empty`、`up --fake`、`web`；临时的预加载让两个假账号能被监控，夸克的门禁按一个开关文件装成连不上）：

| 场景 | 结果 |
|---|---|
| 启动监控，夸克的门禁过不了 | 回「网盘监控已启动（账号 lab115）；labquark 未启动：网盘不可用：连不上网盘接口（ECONNREFUSED）」；状态表里 labquark 是「等重试」，下面一行红字「最近错误：…（18 秒后自己再试）」，右边「启动」「停止」 |
| 点 lab115 的「停止」 | 提示「已停止监控账号 lab115」，它变「已停止」，下面写「单独停掉了：点「启动」再起来；重启整个监控也会带上它」；labquark 照旧在等重试 |
| 开关拿掉，点 labquark 的「启动」；再点 lab115 的「启动」 | 两个都「运行中」，按钮换成「重启」「停止」 |
| 390 宽深色 | 一个账号一张卡片，按钮在卡片底下占满一行，没有横向滚动 |

冒烟里改的一处：头一版把按钮放成表格的第十列，九列已经把这张表占满了，按钮被挤出去一半（截图上看出来的）。改成每个账号下面多一行：左边是那句提示，右边是它的按钮，和上面那行不画分隔线。

**真机**（只读。`scripts/lab.mjs db` 的隔离库，真的夸克账号 kuake；后端的 https 请求经会话临时目录里一个只认 CONNECT 的本机代理出去，停掉它就是「网络不通」。只带夸克一个账号：115 的门禁会去开生活事件的开关，这次不碰）：

| 场景 | 结果 |
|---|---|
| 代理停着，启动监控 | 回 400「kuake：网盘不可用：连不上网盘接口（ECONNREFUSED）」（原来是「网盘不可用：，请检查 cookie」）；状态 `active: true`、`running: false`，30 秒后再试 |
| 代理起回来，不去点 | 25 秒时自己起来了：日志「没起来，30 秒后自己再试一次」→「自动再启动一次（第 1 次）」→「启动：来源 snapshot，模式 latest，间隔 60s」；代理收到 `CONNECT drive.quark.cn:443` |
| 单独停、单独启动、在跑的再点一次 | 「已停止监控账号 kuake」→ `stopped: true`；「已启动监控账号 kuake」（1.5 秒）；再点 0.4 秒重启完 |

lab 后端日志 0 条告警和报错。网盘上什么都没动（监控只列目录，lab 任务都在 115 上，夸克这边没有要比对的目录）。

**评审（2026-12-28，中等强度）**：和订阅补集、代理那两处一起做的 `/code-review medium`，监控这一块没有发现。评审之前自查改的一处：单独停一个正在过门禁的账号时，先把那次门禁掐掉再等它收尾（原来是干等门禁出结果）；`halt` 连着调两次只办一次。

收尾：lab 目录 `scripts/lab.mjs rm` 删了，没有留下带凭据的拷贝；网盘上什么都没动。

**发布（2026-12-28）**：随 v2.35.0-rc.1 发出（`472f526` feat(life)，发布提交 `0568a2a`）。发后拿镜像验过：连不上的账号是「等重试」、单独停掉 / 启动都对。发布记录在 subscribe.md 末尾「发布（v2.35.0-rc.1）」。

**转正（2026-12-28）**：随 v2.35.0 正式版发布（发布提交 `f85887f`，`main` 已快进）。记录在 subscribe.md 末尾「发布（v2.35.0 正式版）」。

## 夸克监控起不来的根因：Node 给每个地址只留 250 毫秒建连接（2026-12-28）

### 起因

v2.35.0 发出后把服务器上的 openstrm 从 v2.34.0 升上来。启动日志里夸克的监控还是没起来，上一节的「自己再试」到第 4 次（启动后 7 分半）才把它带起来：

```
23:21:45 网盘监控已启动（账号 115）；kuake 未启动：网盘不可用：网盘接口 30 秒没有回应
23:22:12 [kuake] 自动再启动一次（第 1 次）  →  还是没起来
23:23:12 [kuake] 自动再启动一次（第 2 次）  →  还是没起来
23:25:12 [kuake] 自动再启动一次（第 3 次）  →  还是没起来
23:29:13 [kuake] 自动再启动一次（第 4 次）  →  启动：来源 snapshot，模式 latest，间隔 60s
```

两处不对：每次都是当秒就失败，说的却是「30 秒没有回应」；上一节只把「一直停着」变成了「过一阵能起来」，为什么连不上没有查。

### 量出来的（服务器，只读：在 openstrm 容器里用 node 发不带 cookie 的请求）

| 量什么 | 结果 |
|---|---|
| `drive.quark.cn` 解析出来的地址 | 一个 IPv4、一个 IPv6。机器没有 IPv6 的默认路由，容器网络也没开 IPv6 |
| 到那个 IPv4 建 TCP 连接 | 262 毫秒（ping 往返 234～238 毫秒） |
| 到那个 IPv6 | 2 毫秒回 `ENETUNREACH` |
| `proapi.115.com`、`webapi.115.com` | 各只有一个 IPv4，建连接 229～237 毫秒 |
| 默认设置发 https 请求，每次新开连接 | 夸克：`node:https` 4 次失败 3 次，axios 12 次失败 4 次，都在 255 毫秒上下失败。115 两个域名 8 次全成 |
| 失败的那个错误到 axios 手里的样子 | `isAxiosError`，`name` 是 `AggregateError`，`code` 是 `ETIMEDOUT`，`message` 是空串，`config.timeout` 30000；`cause.errors` 两条：`ETIMEDOUT/connect`、`ENETUNREACH/connect` |
| 传 `autoSelectFamily: false` | 成 |
| 传 `autoSelectFamilyAttemptTimeout: 2000`，或者先调 `net.setDefaultAutoSelectFamilyAttemptTimeout(2000)` | axios 12 次全成，`fetch` 6 次全成 |

### 原因

域名解析出不止一个地址时，Node（20 起默认开着 `autoSelectFamily`）一个一个地址试：每个只等 250 毫秒（`autoSelectFamilyAttemptTimeout`），到点就丢掉这一个换下一个，排在最后的那个不限时；全都不成抛一个 `AggregateError`，`message` 是空的。250 这个数是照 Happy Eyeballs 里「隔 250 毫秒起下一个」取的，但那边前一个接着等、几个一起赛，这里是到点就不要前一个了。

服务器到夸克接口的往返延迟 236 毫秒上下，握手正好卡在 250 毫秒这条线上：排在前面的 IPv4 时成时不成，排在后面的 IPv6 根本不通，请求当场失败。115 的域名只解析出一个地址，不走这一套，所以同一台机器上 115 一直是好的。

连带看清的几件事：

- 不只是启动门禁。全局 agent 的空闲连接 5 秒就关，监控一分钟一轮，每一轮都要新开连接、都要过这一关；同步、转存、取直链也一样，都会偶发失败。
- 最早那句「网盘不可用：，请检查 cookie」里空着的，就是这个 `AggregateError` 的 `message`。v2.35.0 改成空了就取错误码，码是 `ETIMEDOUT`，于是被当成 axios 的超时，套上了配置里的 30 秒。
- 不只是这台机器、不只是夸克：到接口延迟高、域名又解析出几个地址的，都会这样。Node 那边的 issue 是 nodejs/node#54359，默认值到 24 也没改。

### 方案

1. 进程一启动就把每个地址的等待放宽到 2 秒（`net.setDefaultAutoSelectFamilyAttemptTimeout`），API 和 Emby 代理两个进程都做。这是 `net` 模块的默认值，axios、`fetch`、别的库都从它拿。
   - 取 2 秒：够一次握手再加一次 SYN 重传（Linux 上头一次重传在 1 秒后），延迟高的线路往往也丢包。
   - 代价：排在前面的地址要是发过去没人理（不回拒绝，比如半坏的 IPv6），原来 250 毫秒换下一个，现在要等满 2 秒。回了拒绝的（`ENETUNREACH`、`ECONNREFUSED`）照旧马上换。
   - 启动 Node 时自己用 `--network-family-autoselection-attempt-timeout` 设了更大的，听他的。
2. 报错的说法：系统给的 `ETIMEDOUT`（连接没建起来、不是 axios 的计时到点）说「连不上网盘接口（ETIMEDOUT）」，不再套 axios 的超时秒数。`isTimeoutError` 不动，115 扫码的长轮询靠它把超时当成「没变化」。
3. 监控里直接取 `err.message` 的几处改用 `networkErrorText` / `messageOf`。夸克监控起来以后的十分钟里，服务器的日志有三条「[kuake] /tv 列目录失败：」，冒号后面是空的——同一个错误，这一处没走 `messageOf`。一起改的还有两家「试拉」的失败提示、启动时门禁之外出错的那句。

### 不做

- 不关 `autoSelectFamily`：关了只连解析结果里的头一个地址，IPv6 坏着又排在前面的机器会干等到 axios 超时。
- 不给门禁加「失败了马上再连一次」：根因修掉以后用不着，而且别的请求一样会遇到。
- 不加设置项：要调的用 Node 自己的参数。

### 实施记录（2026-12-28）

- `lib/connect-attempt.ts`（新）：`CONNECT_ATTEMPT_TIMEOUT_MS = 2000`、`raiseConnectAttemptTimeout()`，现有的值更大就不动。`lib/connect-attempt.boot.ts`（新）：一载入就调一次。`index.ts`、`proxy.ts` 各加一行 import，紧跟在代理那一行后面。
- `lib/errors.ts`：`networkErrorText` 里，码是 `ETIMEDOUT`、`message` 里又没有 timeout 字样的，归到「连不上网盘接口（ETIMEDOUT）」；axios 自己计时到点的（`ECONNABORTED`，或者开了 `clarifyTimeoutError` 的 `ETIMEDOUT` + `timeout of …ms exceeded`）照旧说秒数。`isTimeoutError` 没动。
- `services/life/sources/quark.ts`：「列目录失败：」后面和「试拉」的失败提示；`sources/cloud115.ts`：「试拉」的失败提示；`monitor.ts`：启动时门禁之外出错的那句。
- 用例：
  - `test/network-errors.ts`（新）`connectTimedOut()`：用 `AxiosError.from` 包一个空 `message` 的 `AggregateError`，造出来的和服务器上抓到的一样（`errors.test.ts` 里核对了 name / code / message / timeout 四项）。
  - `lib/connect-attempt.test.ts`（新，4 条）：放宽到 2 秒；已经更大的不动；boot 文件一载入就生效；两个入口文件里都有那行 import。
  - `lib/errors.test.ts`：多一条「连接没建起来的 ETIMEDOUT 是连不上，不套 axios 的超时秒数」；原来拿 `connect ETIMEDOUT` 断言「没有回应」的那一行换成了真正的 axios 超时。
  - `life/monitor.itest.ts`：`unreachable()` 原来造的是 `ECONNREFUSED`（猜的），换成抓到的样子，两处断言跟着改成 `ETIMEDOUT`。
  - `life/sources/quark.itest.ts`：多两条，两种走法各跑一遍——「这一轮连不上网盘：warning 里写明是连不上，快照不动，下一轮照常比出变化」「试拉时连不上网盘」。
- 先红后绿：改代码之前，`errors.test.ts` 新的那条、`monitor.itest.ts` 两条、`quark.itest.ts` 四条（两条 × 两种走法）都失败，拿到的正是生产上的样子（`'/kk 列目录失败：'`、`message: ''`）。变异核对：去掉 `proxy.ts` 的 import、把函数改成什么都不做、把 `networkErrorText` 那一行去掉，对应的用例各自失败，改回来都过。
- 没有做成自动用例的：「排在前面的地址握手超过 250 毫秒」本身。本机回环上造不出慢握手，这一条靠下面的实测。

### 验证（2026-12-28）

**服务器，只读**（openstrm 容器里 `docker exec … node`，不带 cookie，没有动正在跑的服务）：数字在上面「量出来的」那张表里。放宽的做法和代码里的是同一个调用（`net.setDefaultAutoSelectFamilyAttemptTimeout(2000)`），axios 12 次从成 8 次到全成。

**用仓库里的模块复现**（会话临时目录里的 `.mts` 脚本，`import` 仓库的 `connect-attempt.boot.ts`；给请求传一个 `lookup`，回「真的 IPv4 + 一个不通的 IPv6」，造出和服务器上一样的情形）：

| | 结果 |
|---|---|
| Node 默认（每个地址 250 毫秒），axios 12 次，每次新开连接 | 成 3 次；9 次 `AggregateError`、`code` ETIMEDOUT、`message` 空串，里面是 `ETIMEDOUT`、`EHOSTUNREACH` |
| 载入仓库的 boot 文件之后（2000 毫秒），同样 12 次 | 全成，中位 1.3 秒 |

**服务器上跑着的 v2.35.0 佐证了「不只是启动门禁」**：监控 23:29 起来以后，到 23:40 的十轮左右里有三轮「列目录失败：」（23:31:39、23:33:50、23:34:52），都是这个错误；下一轮自己补上了，没有丢事件。

没验的：修好的版本还没有在服务器上跑过（要发版再升级）。升上去以后看三样——启动日志里夸克第一次就起来、之后没有「列目录失败」、镜像里 `dist/index.js` 和 `dist/proxy.js` 都带着那行 import。

**全量**：`pnpm typecheck`、`pnpm lint`、`scripts/check-hygiene.sh` 都过；`pnpm test` 后端 2419 条（2416 过、3 跳过）、前端 140 条，exit 0（原来后端 2410 条，多的 9 条是 `connect-attempt.test.ts` 4 条、`errors.test.ts` 1 条、`quark.itest.ts` 4 条）。改过的文件扫过不可见字符，0 处。

Node 自己的代码也对了一遍（本机 24.19 的 `net` 模块源码）：`internalConnectMultiple` 里只有 `current < addresses.length - 1` 时才挂那个计时器，到点 `handle.close()` 再试下一个，全试完抛 `NodeAggregateError`——上面「每个只等 250 毫秒、最后一个不限时、到点就不要前一个了」三句都对得上。

### 服务器升级到 v2.35.0（2026-12-28）

按 `skills/openstrm/SKILL.md`「升级」那几步做的：先拉镜像（digest 和发版时记的一样）→ 停容器 → 整个 `config` 目录拷一份备份 → compose 里的版本号从 v2.34.0 改成 v2.35.0 → 起新容器。中断 7 秒。升完核对：`/api/health` 是 2.35.0、容器 healthy、迁移 38 条、`share_follows.from_season` 在、页面和 8091 都回 200、从容器里连 PanSou 搜得到。PanSou 的镜像和远端 `latest` 是同一个 digest（上游 10 月 12 日之后没有新提交），没有动。备份留在服务器上，删不删由用户定。

### 评审与修补（2026-12-28，`/code-review medium`）

三条，逐条对着代码核实过。

1. **115 客户端记日志还是老说法**（`cloud-115/client.ts`）：请求没等到回话时一律记「115 接口 30 秒没有回应」，连接没建起来的也这么记——正是这次在 `networkErrorText` 里改掉的那种错报。修：那一句换成 `noAnswerLogLine()`，里面用的就是 `networkErrorText`，不另写一套判断。用例 `client.test.ts`「请求没等到回话时记的那一句…」。
2. **「连不上」判宽了**（`lib/errors.ts`）：头一版是「码是 ETIMEDOUT、message 里没有 timeout 字样」就算连不上，连接建起来之后才超时的（`read ETIMEDOUT`）也被算进去——那种请求多半已经到了网盘那头，转存、删除可能已经生效，不能说成连不上。修：加 `isConnectTimeout()`，只认 connect 那一步的（`cause.syscall` 是 connect，或者 `cause` 是带 `errors` 的 AggregateError，或者 message 以 `connect ETIMEDOUT` 开头）；别的 `ETIMEDOUT` 照旧说「没有回应」。顺手改的一处：秒数只在 axios 自己计时到点时才报，系统给的超时等了多久不是配置里那个数。用例在 `errors.test.ts` 同一条里补了 `read ETIMEDOUT` 和四种错误各自算不算。
3. **放宽以后，前一个地址不回话的网络里要多等**：这是方案里写了的代价，评审点了三处预算只有 3 秒的调用。核实：
   - `setup/play.ts` 问的是 `127.0.0.1`（或 `BACKEND_HOST` 那个地址），写 IP 的只有一个地址，不走这一套，不受影响。
   - `emby/check.ts`、`pansou/search.ts` 的「自动查找」（各 3 秒，候选里有主机名）会受影响。本机量的（一个发过去没人理的地址排在前面，后面是本机的服务，3 秒预算）：

     | 每个地址等多久 | 服务 0 毫秒回 | 500 毫秒 | 900 毫秒 | 1.5 秒 | 2.5 秒 |
     |---|---|---|---|---|---|
     | 250 毫秒（Node 默认） | 0.28 秒找到 | 0.76 秒 | 1.16 秒 | 1.76 秒 | 2.76 秒 |
     | 1 秒 | 1.01 秒 | 1.51 秒 | 1.91 秒 | 2.51 秒 | 没找到 |
     | 2 秒（现在的） | 2.01 秒 | 2.51 秒 | 2.91 秒 | 没找到 | 没找到 |

   - 另一头的数（服务器到夸克那个 IPv4 建 200 次连接）：最小 223、中位 243、九成 268、最大 279 毫秒；超过 250 毫秒的 80 次（40%），超过 300 毫秒的 0 次，没有碰到重传。
   - 定的：**留 2 秒，不改那两处的预算**。理由：要同时满足「前一个地址不回话」和「服务回话慢过 0.9 秒」才找不到，找不到也只是自动查找落空、手填地址再点检查（预算 8 秒 / 5 秒）照样行；反过来 1 秒接不住丢包——只有一个地址连得上的域名（服务器连夸克就是）丢一个 SYN，这次请求当场失败，高峰期会回到「偶尔列目录失败、偶尔取不到直链」。把两处预算加到 5 秒也不划算：候选里有发过去没人理的地址时（用公网域名访问、端口没放行的），每点一次自动查找都要多等 2 秒。
   - 这一条是取舍，报给用户定：要改成 1 秒，或者要加那两处的预算，都是一两行的事。

修完重跑：`pnpm typecheck`、`pnpm lint`、`scripts/check-hygiene.sh` 都过；`pnpm test` 后端 2420 条（2417 过、3 跳过）、前端 140 条，exit 0。变异核对：把 `isConnectTimeout` 那一行换回头一版的判断，`errors.test.ts` 里 `read ETIMEDOUT` 那句失败；把 `noAnswerLogLine` 换回写死的那句，`client.test.ts` 新的那条失败；改回来都过。

评审之后服务器上又看了一次（v2.35.0 跑了 42 分钟）：夸克监控起来后的 35 轮里 9 轮「列目录失败」，没有别的告警。

### 发布：v2.35.1-rc.1（2026-12-29，时间都是 UTC）

用户「提交发版吧」（问的是：提交、发 rc.1、把服务器升到 rc 验证夸克监控）。

- 提交：`f3e3208` fix(http)（代码和用例）、`f821ec9` chore(repo)（设置页的占位符、注释里的示例主机名、lab 的 Emby 默认镜像）、`3db5af4` docs(plans)（这份记录）、`ce2e213` docs(plans)（方案里对测试环境的描述换成通用写法，模板不再要提取码）；发布提交 `243e3c3` chore(release): v2.35.1-rc.1，带注释的 tag `v2.35.1-rc.1`。
- 没有迁移，没有新设置键，没有新依赖。
- 发之前：`f3e3208` 单独检出，过了 typecheck、lint 和它的六个测试文件（100 条）；发布提交上全量后端 2420 条（2417 过、3 跳过）、前端 140 条，exit 0。
- 先只推 `v2`，CI 绿了（02:22 → 02:31）再推 tag；Release 四个作业全绿（02:35 → 02:47）。
- Docker Hub `v2.35.1-rc.1` 是 `sha256:bd520295b66c…`（amd64 + arm64）；`latest` 没动（还是 v2.35.0 的 `aa6138d2d94f`）；`main` 没动；GitHub Release 是预发布，仓库最新的正式版还是 v2.35.0。
- 发后拿镜像做的检查（arm64，摘要对得上）：
  - 全新实例 23 项全过。这一版多看两样：`dist/index.js` 和 `dist/proxy.js` 里都有那行 import；在容器里载入 `dist/lib/connect-attempt.boot.js`，默认值从 250 变成 2000。
  - v2.35.0 新装 → 换成 rc → 换回 v2.35.0，35 项全过：口令、令牌、设置、账号和任务都在，迁移数一直是 38。
  - 容器和拉下来的两个镜像都删了。

### 服务器上的验证（2026-12-29，v2.35.1-rc.1，时间都是 UTC）

升级照旧按 skill 的那几步（拉镜像、核对摘要 → 停 → 拷 config → 改 compose 里的版本号 → 起），中断 10 秒。

| | v2.35.0（升级前） | v2.35.1-rc.1 |
|---|---|---|
| 启动时夸克的监控 | 没起来，自动再试到第 4 次（7 分半后）才起来 | 和 115 一起，第一次就起来 |
| 起来以后的「列目录失败」 | 182 分钟里有 73 分钟出现 | 21 分钟里 0 次 |
| 别的告警 | Telegram 轮询连着失败过一阵（4 条） | 没有 |

- 监控在没变化的一轮不写日志，光看「没有告警」分不清是好了还是没在跑。所以另外在容器里盯了 150 秒的出站连接：到夸克接口的连接一分钟一次（三轮都看到了），到 115 接口的半分钟一次；日志里也没有「已退出网盘监控」。它确实在跑。
- 在跑着的容器里用镜像带的模块发 40 次连接，每次都新开，40 次全成（v2.35.0 上同样的做法 12 次成 8 次）。
- 迁移 38 条，追更 4 条、订阅 6 条、账号 3 个、任务 4 个，和升级前一样；页面和 8091 都回 200。
- 升级前的 config 备份留在服务器上（这次一份，升 v2.35.0 那次一份），删不删由用户定。

没验的：别的线路（延迟更高的、会丢包的）；「排在前面的地址不回话」的网络只在本机模拟过。转正等用户说。

### rc 在服务器上跑了 141 分钟（2026-12-29，转正前看的，时间都是 UTC）

02:49:40 → 05:10:11，整个容器的日志：

- 这次修的那种失败（当秒失败，原因是空的或者 `ETIMEDOUT`）0 次；没有「已退出网盘监控」，没有 Telegram 轮询失败。
- 另有 3 条告警，落在两分钟里：04:36:11 两条、04:37:43 一条，都是夸克账号的「列目录失败：网盘接口 30 秒没有回应」。这是 axios 自己计时到点，真等满了 30 秒，和这次修的不是一回事：放宽的只是排在前面那个地址建连接等多久（最多 2 秒），最后一个地址本来就不限时，所以这种 30 秒的卡顿不是放宽带来的。连着两轮没等到回话，下一轮起自己好了，后面 32 分钟没有再出现。
- 原因没查到。当时机器上在做的：十几分钟前一次整理执行完（51 项、0 项失败），刚转存进来几个大文件的电影目录，Emby 在一批一批探测新入库条目的媒体流（每轮都把时间用满）。是不是这些挤了线路没有证据；同一段时间 115 的监控没有告警。
- 这两个多小时里 rc 是真在干活的：整理执行、转存、115 监控拉到事件生成 strm、通知 Emby 入库，都正常。

### 发布：v2.35.1（2026-12-29，时间都是 UTC）

用户「好的，继续」（问的是：发 v2.35.1 正式版、把 `main` 快进过去、再把服务器从 rc 换到正式版）。

- rc.1 之后多的提交：`dc5ebe4` fix(scripts)（lab 的 Emby 跟着本机的架构起；起因和验证记在 `lab-scripts.md` 末尾）、`1038e2c` docs(plans)。产品代码和 rc.1 一字不差，多的只有开发用的脚本，所以没有再发一个 rc。
- 发布提交 `f8b3553` chore(release): v2.35.1，带注释的 tag `v2.35.1`。范围 `v2.35.0..v2.35.1` 里动了代码的三个提交：`f3e3208` fix(http)、`f821ec9` chore(repo)、`dc5ebe4` fix(scripts)；其余是方案记录和两个版本号提交。
- 没有迁移（还是 38 条），没有新设置键，没有新依赖。
- 发之前，在发布提交的内容上：`pnpm typecheck`、`pnpm lint`、`scripts/check-hygiene.sh` 都过；`pnpm test` 后端 2420 条（2417 过、3 跳过）、前端 140 条，exit 0。
- 先只推 `v2`，CI 绿了（04:47 → 04:57）再推 tag 和 `main`（04:57）；Release 四个作业全绿（05:00 → 05:09），`main` 上的 CI 也绿。
- Docker Hub `v2.35.1` 是 `sha256:8186aedcb4a4…`（amd64 + arm64），`latest` 是同一个摘要；`main` 从 v2.35.0 的 `f85887f` 快进到 `f8b3553`；GitHub Release 不是预发布，仓库最新的正式版是 v2.35.1。
- 发后拿镜像做的检查（arm64，摘要对得上）：
  - 全新实例 23 项全过（两个入口的那行 import、模块载入后 250 → 2000 都在）。
  - v2.35.0 新装 → 换成 v2.35.1 → 换回 v2.35.0，35 项全过：口令、令牌、设置、账号和任务都在，迁移数一直是 38。
  - 正式版镜像自己查一次更新：说自己就是最新的。
  - 容器和拉下来的两个镜像都删了。
- 升级说明交用户手动贴。

### 服务器换到正式版（2026-12-29，时间都是 UTC）

照旧那几步，中断 6 秒。换之前看过：界面和 Emby 代理上都没有连着的客户端，没有交互会话，日志里只有分批探测媒体流的那一行在走。

- `/api/health` 是 2.35.1，容器 healthy，跑着的镜像摘要对得上；页面回 200；Emby 代理的 `/System/Info/Public` 回 200，根路径回 302（Emby 自己把 `/` 转到网页端，跟过去是 200）；两个入口文件里都有那行 import；从容器里连得上 PanSou。
- 迁移 38 条，追更 4 条、订阅 6 条、账号 3 个、任务 4 个，和换之前一样。
- 启动日志：夸克和 115 的监控前后脚起来（05:10:24、05:10:25），「网盘监控已启动」里两个账号都在，没有告警。
- 监控确实在跑：在容器里盯了 190 秒的出站连接，到 115 接口的半分钟一次，到夸克接口的 64 秒一次（三轮都看到了）。头一遍只对上一条去夸克的连接：夸克接口的域名每次解析出来的地址不一样，拿「解析一次得到的地址」去认会漏。第二遍多解析几次、把没认出来的对端也列出来，才看全（记进了 `drive-notes.md`）。
- 换完头 11 分钟（05:10:19 → 05:21:08）的日志：没有告警，没有报错，「列目录失败」0 次。
- 升级前的 config 备份现在有三份留在服务器上（升 v2.35.0、升 rc、换正式版各一份），删不删由用户定。

没验的和 rc 那时一样：别的线路；「排在前面的地址不回话」的网络只在本机模拟过。偶尔 30 秒没有回应的原因没查到。

### 正式版换上去以后又看到的：2 秒也有接不住的时候（2026-12-29，时间都是 UTC）

- 换完 21 分钟（05:10:19 → 05:31:00）：告警 1 条，05:26:22 夸克账号「列目录失败：连不上网盘接口（ETIMEDOUT）」。这就是这次修的那一类（排在前面的地址在限时内没连上），只是限时从 250 毫秒变成了 2 秒，那一次 2 秒也没连上。下一轮自己好了。上面「换完头 11 分钟没有告警」是 05:21 写的。
- 为了知道这有多常见，在容器里量了 300 次到夸克接口的握手（05:32 → 05:34；只握手，不发请求，不带 cookie，每次都重新解析域名）：

  | 握手用了多久 | 次数 |
  |---|---|
  | 250 毫秒以内 | 106 |
  | 250～900 毫秒 | 175 |
  | 0.9～2 秒（丢了一个包，内核 1 秒后重发；2 秒的等待接得住） | 18 |
  | 超过 2 秒（连丢两个，2.3 秒才连上；放在应用里就是一次「连不上」） | 1 |

  最小 224、中位 258、九成 283、最大 2307 毫秒。前一晚同样的量法 200 次全在 223～279 毫秒、没有重发，这天这条线路差得多。
- 换算（样本只有 300，看量级）：按这天的线路，Node 默认的 250 毫秒会让 65% 的新连接失败（194 / 300）；现在的 2 秒是 0.3%（1 / 300）；不限时的话 300 次都连得上。
- 容器里除了回环没有任何 IPv6 地址，IPv6 根本用不了，但域名解析照样回一个 IPv6，Node 就把它当成「有两个地址」，给排在前面的 IPv4 挂上那个限时。115 的域名只有一个地址，不挂限时，连丢两个包也只是慢两三秒。
- 可以接着做的（会改变行为，等用户定，这次没有动代码）：
  1. **本机没有可用的 IPv6 地址时只用 IPv4**（启动时看一眼网卡）。这样的机器上夸克就和 115 一样不挂限时，丢包只会慢、不会失败；Docker 默认的桥接网络都属于这一类。有 IPv6 的机器不变，还是每个地址 2 秒。代价：进程启动以后才配上 IPv6 的机器要重启才用得上 IPv6。
  2. 连接没建起来的请求立刻再试一次（请求没发出去，重试是安全的）。两类机器都管用；代价是真连不上的时候要多等一倍才报错，几处预算只有 3 秒的调用得排除在外。

  建议做 1，做完还有残留再考虑 2。

## 没有 IPv6 地址的机器：解析出来的公网 IPv6 地址不连（2026-12-29）

### 起因

v2.35.1 在服务器上跑了 14.8 小时（05:10:19 → 19:59:46 UTC，889 分钟），整个容器的日志：

| 夸克监控这一轮没成的原因 | 轮数 | |
|---|---|---|
| 连不上网盘接口（ETIMEDOUT）：排在前面的 IPv4 在 2 秒内没连上 | 10 | 都是孤零零一轮，下一轮自己好 |
| 网盘接口 30 秒没有回应 | 9 | 13 条告警，有两回是连着两轮 |
| 夸克自己回 inner error | 1 | |
| 域名解析失败（EAI_AGAIN） | 1 | |

- 夸克一共约 830 轮，没成的 21 轮。修之前是 182 分钟里有 73 分钟在失败。
- 「2 秒内没连上」约每 80 轮一次。上一节拿 300 次握手换算的 0.3% 偏低：样本小，这一类又是一阵一阵的（10 次全在 05:26～15:27，之后四个半小时一次没有）。
- 115 的监控有三段「30 秒没有回应」，共 12 轮（07:16～07:21 连续 4 轮、09:01～09:08 六轮、10:37～10:38 两轮）。那几段夸克的轮次是成的，所以不是整条线路断了。原因没查，不在这一节的范围里。

用户「好的，按照你的推荐制定计划开始吧」（问的是：做上一节末尾的第 1 条，照常先写方案和用例、在服务器上验、评审，再发 v2.35.2-rc.1）。这一节只管表里第一行。

### 为什么没有 IPv6 还解析出 IPv6 地址

Node 建连接之前解析域名时带着 `AI_ADDRCONFIG`（Windows 以外），本意就是「本机没配 IPv6 就别回 IPv6 地址」。管不管用看 C 库。同一个 Docker 默认网络里（网卡只有 IPv4，回环上有 `::1`），带这个标记解析：

| | Alpine（musl，官方镜像用的） | Debian（glibc） |
|---|---|---|
| `example.com` | 两个 IPv4、两个 IPv6 | 两个 IPv4 |
| 夸克接口的域名 | 一个 IPv4、一个 IPv6 | 一个 IPv4 |

用官方镜像、容器网络又没开 IPv6 的（Docker 默认就是），都会拿到用不上的 IPv6 地址。Node 把它排在最后，给前面的 IPv4 挂上限时。

顺带量到的两件事：

- Docker Desktop 自己会把 IPv6 记录滤掉：容器用默认的解析拿不到 IPv6 地址，要给容器指定一个解析器（`--dns`）才复现得出来。
- 同一个域名在不同解析器下回的不一样。夸克接口的域名有的回一个 IPv4 加一个 IPv6，有的回四个 IPv4。「一个域名有几个 IPv4 地址」不是少见的事，下面选做法时要顾到。

### 方案

axios 的请求解析域名这一步（`lookup`）换成自己的：照常解析，然后把这台机器用不上的地址去掉。

- **去掉什么**：解析结果里的公网 IPv6 地址（`2000::/3`，IANA 分出来做全球单播的只有这一段）。
- **什么时候去**：三条都满足才去，有一条不满足就原样返回。
  - 本机有 IPv4 地址（回环和 `169.254.*` 不算）。
  - 本机没有 IPv6 地址（回环和 `fe80::` 链路本地的不算）。内网地址 `fc00::/7` 算有：头一版只认公网地址，评审改的，见下面「评审与修补」。
  - 去掉以后结果里还有 IPv4 地址。
- **去掉以后**：Node 自己的规矩就对了。只剩一个地址的直接连，不挂限时，握手慢只是慢；剩几个 IPv4 的照旧逐个试，每个 2 秒，最后一个不限时。
- **每次解析时现看网卡**，不在启动时定死：结果里既有公网 IPv6 又有 IPv4 时才去读（量过，读一次 35～58 微秒）。启动以后才配上 IPv6 的机器不用重启。读网卡出错的当成「不知道」，原样返回。
- **调用方指定了只要哪一族的**（`family: 4 / 6`）不管。
- **装在哪**：`axios.defaults.lookup`，由 `connect-attempt.boot.ts` 装。两个进程入口本来就 import 它，排在别的模块用 axios 之前。单个请求自己带 `lookup` 的照旧用自己的（现在没有这样的 axios 请求；OAuth 取客户端信息那一处用的是 `https.request` 加自己的 `lookup`，不经 axios）。
- **启动日志说一声**（只在 API 进程）：「本机没有 IPv6 地址（链路本地的不算）：域名解析出来的公网 IPv6 地址不连，只连 IPv4」。有 IPv6 地址的机器不说。
- **范围**是 axios 发的请求：115、夸克、OpenList、TMDB、PanSou、HDHive、Telegram、检查更新、媒体探测都在里面。`fetch` 发的不动，见「不做」。

不变的：有 IPv6 地址的机器（公网的、内网的都算）；域名只解析出 IPv4 的；内网的 IPv6（`localhost` 的 `::1`、`fd00::` 之类）照样能连；上一节的「每个地址 2 秒」。

### 比过的别的做法

用户点头的说法是「没有 IPv6 时只用 IPv4」。最直接的实现是关掉 Node 的逐个地址尝试，核对下来代价比当时说的大，换成了上面这个：

| 做法 | 为什么没用 |
|---|---|
| 这类机器上关掉逐个尝试（`net.setDefaultAutoSelectFamily(false)`），只连解析结果的头一个 | 域名有几个 IPv4 地址时也只连头一个。几个地址里有连不上的（坏掉的节点、被拦的地址），现在等 2 秒就换下一个，关掉以后要干等到请求超时 |
| 这类机器上把每个地址的等待再加长（比如 10 秒） | 同一个毛病，轻一点：换下一个地址要等 10 秒，预算只有 3～8 秒的检查会落空 |
| 这类机器上让 IPv6 排在前面（`ipv6first`）：它一连就被拒，轮到的 IPv4 成了最后一个，不限时 | 只要一个地址的解析（没开逐个尝试的库、指定了本地地址的连接）会拿到那个用不上的 IPv6 |
| 改写 `dns.lookup` 本身，让进程里所有解析都滤一遍 | 动的是 Node 自带的模块，别的库怎么用它没法一一核对 |
| compose 里加 `sysctls` 把容器的 IPv6 整个关掉 | 要每个人改自己的 compose，不能当修复 |

### 不做

- `fetch` 那边不装：它连的是 Emby（本机 / 内网，延迟低）和 115 的上传地址，没见到这类失败；要管得换全局的 dispatcher，是另一套东西。
- 上一节末尾的第 2 条（连接没建起来的请求立刻再试一次）：先看这一条做完还剩多少。
- 「30 秒没有回应」那一类（夸克 9 轮、115 12 轮）：连接建起来了、等不到回话，和选哪个地址无关，原因还没查。
- 不加设置项。

### 测试

- `lib/connect-attempt.test.ts`：
  - 哪些地址算公网 IPv6；从网卡算出本机「有没有 IPv4、有没有 IPv6」（Docker 默认网络、只有链路本地、只有内网地址、有公网地址、只有 `169.254.*`）。
  - 去掉的规则：服务器上那种（一个 IPv4 加一个公网 IPv6）只剩 IPv4；几个 IPv4 夹着 IPv6 的，IPv4 都留着、顺序不变；只有 IPv6 的、`localhost`、内网 IPv6、本机有 IPv6 地址的、本机没有 IPv4 的，都原样。
  - `lookup`：要全部地址的和只要一个的两种调用；指定了哪一族的原样；解析出错原样传出去；读网卡出错原样返回。
  - 真发一次请求（本机起个服务，解析结果造成「回环的 IPv4 加一个公网 IPv6」）：没装时 Node 走的是逐个尝试（`socket.autoSelectFamilyAttemptedAddresses` 有值），装了以后是直接连（没有这个属性）。挂不挂限时就看走哪条路。
  - boot 文件载入后 `axios.defaults.lookup` 装上了，之后 `axios.create()` 出来的实例也带着。
- 做不成自动用例的：握手超过 2 秒。本机回环上造不出慢握手，靠实测：
  - 容器里用 `tc netem` 把出去的包拖住，同一个请求在 v2.35.1 的镜像里失败、换上新模块成功。
  - 到服务器的容器里只读地量一遍（另起一个 node 进程，不动正在跑的服务）。
  - rc 换上服务器以后，数「连不上网盘接口（ETIMEDOUT）」还有没有。

### 实施记录（2026-12-29）

- `lib/connect-attempt.ts` 下半个文件（新）：
  - `isGlobalIPv6()`、`localAddressFamilies()`、`dropUnreachableIPv6()` 三个纯函数。
  - `createReachableLookup({ resolve, interfaces })` 出一个 Node 的 `lookup` 函数，测试里把解析和网卡换成假的；`reachableLookup` 是用真的那个。
  - `installReachableLookup()` 装进 `axios.defaults.lookup`，返回给启动日志的那句话。
- `lib/connect-attempt.boot.ts` 多调一次 `installReachableLookup()`，结果导出。`index.ts` 改成带名字的 import，在出站代理那行日志后面说一声；`proxy.ts` 只改了注释。
- 几处细节：
  - 不管 Node 要一个地址还是要全部，都先向系统问全部，再按调用方要的回。只要一个时，系统回的头一个可能正好是用不上的。
  - 读网卡放在「结果里有公网 IPv6、去掉以后还剩 IPv4」之后。只解析出 IPv4 的域名（115 这种）一次都不读。
  - 回调里不能抛（抛了是没人接的异常）：读网卡包了 try；一个地址都没有的（空主机名才会）交回系统按它的规矩回；解析没按要求回一串的原样传出去。
  - 启动日志那句话头一版是「…IPv6 地址不用，只连 IPv4」。内网的 IPv6 其实照连，改成了「…公网 IPv6 地址不连，只连 IPv4」；前半句评审以后又跟着规则改了一次。
- 用例：`connect-attempt.test.ts` 从 4 条到 20 条；`outbound-proxy.itest.ts` 多 1 条——装了代理又换了解析，目标的域名照样交给代理、不在本机解析（Node 的代理 agent 不用请求带的 `lookup`）。
- 先红后绿：实现之前整份用例文件载入失败（没有这些导出）。变异核对 16 处，每处都有用例失败，改回来全过：不去、不看还剩不剩 IPv4、不看本机有没有 IPv4、不看本机有没有 IPv6、所有 IPv6 都去、内网地址算公网、`169.254.*` 算数、回环算数、指定了哪一族也滤、只要一个时回系统的头一个、读网卡的错往外抛、不装进 axios、boot 不装、入口不记日志、代理进程少了 import、地址族丢了。

### 验证（2026-12-29）

**本机，两个容器。** 都是 v2.35.1 的官方镜像，Docker 默认网络。客户端容器出去的包用 `tc netem` 拖 2.5 秒；名字用 `--add-host` 配成「服务容器的 IPv4 加一个公网 IPv6」；新模块是工作区编出来的两个文件，挂进容器。每格发 3 次，每次新开连接：

| | 名字有 IPv4 和 IPv6 | 名字只有 IPv4 |
|---|---|---|
| v2.35.1 原样 | 3 次全败，2.0 秒：`AggregateError`、`ETIMEDOUT`、`message` 空串，里面是 `ETIMEDOUT/connect`、`ENETUNREACH/connect`，和服务器上抓到的一样 | 3 次全成，5.0 秒 |
| 换上新模块 | 3 次全成，5.0 秒，直接连 | 3 次全成，5.0 秒 |

**几个 IPv4 地址时坏一个还能换下一个。** 同一种容器，不拖包；名字回「一个不回话的 IPv4、一个好的 IPv4、一个公网 IPv6」：

| | 结果 |
|---|---|
| 关掉逐个尝试（比过没用的那种做法） | 8 秒超时失败 |
| 新的 lookup | 2.0 秒成，试了两个地址 |

**真解析。** 容器指定解析器：`example.com` 系统回两个 IPv4、两个 IPv6，新的 lookup 回两个 IPv4，照旧逐个试；夸克接口的域名系统回一个 IPv4、一个 IPv6，新的 lookup 回一个 IPv4，直接连。

**整套起一遍。** v2.35.1 的镜像，`dist` 换成工作区编出来的，全新配置目录：启动日志里有那一句（info，只一次），`/api/health` 正常，页面 200，两个进程都在。代理端口没配 Emby 时回 500，和没改的镜像一样。

**服务器，只读。** 在跑着的容器里另起一个 node 进程，新模块和探测脚本从标准输入喂进去，不写文件、不动服务（21:28 → 21:31 UTC）：

- 识别：本机有 IPv4、没有 IPv6 地址，启动日志那句会说。
- 夸克接口的域名解析 5 次：系统每次都是一个 IPv4、一个 IPv6，新的 lookup 每次只有 IPv4。
- 300 对握手交替着量（只握手，不发请求）：

  | | 成 | 败 | 最小 / 中位 / 九成 / 最大（毫秒） | 走的哪条路 |
  |---|---|---|---|---|
  | v2.35.1 的做法（2 秒限时） | 300 | 0 | 222 / 247 / 266 / 286 | 300 次都是逐个尝试 |
  | 新的 lookup | 300 | 0 | 220 / 243 / 266 / 698 | 300 次都是直接连 |

- 真的 axios 走 https 发 20 次（每次新开连接，不带 cookie）：20 次都有回话，20 次都是直接连。
- 这一段线路是好的，一次重发都没碰到，所以两边都没失败。它说明的是真容器里走的确实是不挂限时的那条路；失败少了多少它说明不了，要等 rc 换上服务器以后数日志。

没验的：别的线路；`fetch` 那边没动也没量；Windows 和不用 Docker 直接跑的没有试。

### 评审与修补（2026-12-29，`/code-review medium`）

两条，逐条核实过。

1. **靠地址转换上 IPv6 的机器被当成「没有 IPv6」**（`localAddressFamilies`）。头一版只把公网地址（`2000::/3`）算成「本机有 IPv6」。Docker 开了 IPv6 的网络给容器的是内网地址（`fd00::` 这一类），靠宿主机做地址转换上公网，那里的 IPv6 是通的。头一版会把那里解析出来的公网 IPv6 地址全去掉：域名的 IPv4 不通、IPv6 通的时候，原来 2 秒后换到 IPv6，改了以后就连不上了。
   - 修：本机有链路本地以外的 IPv6 地址就算有，原样返回。只剩「除了回环和链路本地一个 IPv6 地址都没有」的才去。那样的机器连公网 IPv6 只会当场被拒，去掉不丢任何连得上的路。
   - 代价：只有内网 IPv6 地址、其实又上不了公网 IPv6 的机器（路由器只发了内网前缀的局域网，又没用 Docker 的默认网络）不在这次修的范围里，和 v2.35.1 一样。要管它们得问内核有没有路（对着目标地址开一个 UDP 的 connect，不发包），每次解析多几个 socket，这次没做。
   - 真容器里对过：Docker 开了 IPv6 的网络（内网前缀）里，网卡上有 IPv4、`fd12::…`、`fe80::…`，判成有 IPv6，启动时不说那句话，`example.com` 解析出来的四个地址原样；默认网络里照旧只剩两个 IPv4。
   - 用例：只有内网地址的那几条从「去」挪到了「原样」；多了 `fe80::/10` 的边界和「链路本地以外的都算有」。
2. **IPv4 彻底不通时，报错从 2 秒变成等到请求自己的超时**。这是这次改动的另一面，头一版的方案里没写。
   - 评审担心没设超时的请求会干等内核的两分钟。逐个查过后端所有发 axios 请求的地方（二十多处，夸克和 115 是各自客户端里的公共配置），都带 `timeout`，没有这种路径。
   - 量的（容器，名字指到一个不回话的 IPv4，请求超时设 8 秒，每格 2 次）：

     | | 名字有 IPv4 和 IPv6 | 名字只有 IPv4 |
     |---|---|---|
     | v2.35.1 | 2.0 秒失败，`ETIMEDOUT`，提示是「连不上网盘接口」 | 8.0 秒失败，`timeout of 8000ms exceeded`，提示是「8 秒没有回应」 |
     | 这一版 | 8.0 秒失败，「8 秒没有回应」 | 8.0 秒失败，「8 秒没有回应」 |

   - 也就是说，没有 IPv6 的机器上，域名有两种地址的（夸克）以后和只有一种地址的（115）一个样：线路慢的等得到；线路断的要等满请求的超时（网盘接口是 30 秒）才报，报的是「没有回应」，不是「连不上」。
   - 这两种说法只用在提示和日志里。`networkErrorText` 的调用处都看过，没有哪段逻辑按「连不上」还是「没有回应」分叉。
   - 没改。这次要的就是不再提前放弃；线路断的时候早 28 秒知道也做不了什么，监控下一轮照样再试。想两头都要，得给所有请求加一个「建连接最多等多久」，是另一件事，列在下面。
   - 这一条会改变行为，报给用户。

连带要说清的一点：「起因」表里那 10 轮「2 秒内没连上」，换上这一版以后不会都变成成功。握手慢的（连丢两个包，两三秒才连上）会成；那一刻线路真断了的，会变成等满 30 秒的「没有回应」。各占多少要 rc 在服务器上跑了才知道。115 那三段「30 秒没有回应」很可能就是后一种：它只有一个地址，没有 2 秒的限时，线路断了只会这么报。

可以接着做的（没做，等用户定）：

- 给所有出站请求加「建连接最多等 N 秒」（比如 10 秒），到点报「连不上」。线路断了报得快、说法也准，115 一样受益；要动 agent，范围比这次大。
- 问内核有没有路，代替看网卡（上面第 1 条的代价）。

修完重跑：`pnpm typecheck`、`pnpm lint`、`scripts/check-hygiene.sh` 都过；`pnpm test` 后端 2437 条（2434 过、3 跳过）、前端 140 条，exit 0（v2.35.1 是后端 2420 条，多的 17 条是 `connect-attempt.test.ts` 16 条、`outbound-proxy.itest.ts` 1 条）。变异核对加到 19 处，多的三处是「只有公网地址才算有 IPv6」（评审改掉的那条规则）、「链路本地也算有」「`fe80::/10` 只认到 `fe80`」，每处都有用例失败。改过的文件扫过不可见字符，0 处。

容器里的几项和服务器上的只读探测用最终的代码重做了一遍，结果和「验证」里的一样。服务器那次是 21:51 → 21:52 UTC：100 对握手两边都是 100 成，新的 lookup 全是直接连；axios 10 次都有回话。

### 发布：v2.35.2-rc.1（2026-12-29，时间都是 UTC）

用户「好的，按照你的推荐制定计划开始吧」（问的是：做这个改动，照常先写方案和用例、在服务器上验、评审，再发 v2.35.2-rc.1）。

- 提交：`c118260` fix(http)（代码和用例）、`7064172` docs(plans)（这份记录和 drive-notes）；发布提交 `f8f4fa2` chore(release): v2.35.2-rc.1，带注释的 tag `v2.35.2-rc.1`。
- 没有迁移（还是 38 条），没有新设置键，没有新依赖。
- 发之前：typecheck、lint、check-hygiene 在改动提交的内容上过了；全量测试在发布提交上又跑了一遍，后端 2437 条（2434 过、3 跳过）、前端 140 条，exit 0。
- 先只推 `v2`（22:05），CI 绿了（22:05 → 22:14）再推 tag（22:15）；Release 四个作业全绿（22:17 → 22:29）。
- Docker Hub `v2.35.2-rc.1` 是 `sha256:4c98f6dcbb7e…`（amd64 + arm64）；`latest` 没动（还是 v2.35.1 的 `8186aedcb4a4`）；`main` 没动（`f8b3553`）；GitHub Release 是预发布，仓库最新的正式版还是 v2.35.1。
- 发后拿镜像做的检查（arm64，摘要对得上）：
  - 全新实例 25 项全过。这一版多看两样：在容器里载入模块以后，`axios.defaults.lookup` 和 `axios.create()` 出来的实例用的都是新的解析，拿「一个 IPv4 加一个公网 IPv6」去过只剩一个；启动日志里有那一句，info，只一次。头一遍这一项没过，是检查脚本里的期望值还写着评审前的字段名，改了脚本重跑全过，镜像没有问题。
  - v2.35.1 新装 → 换成 rc → 换回 v2.35.1，35 项全过，迁移数一直是 38。
  - 两个镜像各用自己的代码，在出去的包拖 2.5 秒的容器里对同一个「IPv4 加公网 IPv6」的名字各发 3 次：v2.35.1 三次都在 2.0 秒失败，rc 三次都成（5.0～7.5 秒）；只有 IPv4 的名字两边都成。
  - 容器和拉下来的镜像都删了。
- 服务器还在 v2.35.1，没有动，换不换 rc 等用户说。换上去以后要数的：「连不上网盘接口（ETIMEDOUT）」还有没有，「30 秒没有回应」多了多少。
- 升级说明转正的时候交用户手动贴。
