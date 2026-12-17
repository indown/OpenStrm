/**
 * settings 表是一张按前缀分命名空间的 KV，所有键在这里集中定义。
 *
 * - `app.*`     应用设置。readAppSettings / patchAppSettings 只认这个前缀，
 *               GET /api/settings 返回的就是这一组，前端能看到、能改。
 * - `auth.*`    登录凭据：用户名、口令哈希、mustChangePassword（老库还在用默认口令）、setupPending（新库还没设过口令）。
 * - `system.*`  不该随任何响应体外发的机密：JWT 密钥、OAuth 令牌派生用的密钥。
 * - `life.*`    生活事件监控的运行状态：游标、接口降级状态，按账号各存一份。
 * - `meta.*`    元数据双向同步的运行状态，按任务各存一份。
 * - `offline.*` 云下载的回执：哪些 115 离线任务完成后要生成 strm。
 * - `copy.*`    「复制到 OpenList」的队列：哪些新文件等着 OpenList 复制走，复制到哪一步了。
 * - `subscribe.*` 订阅正在转存的剧集：先建好、还没转存完的追更。
 * - `emby.*`    Emby 侧的运行状态，目前只有入库通知的游标。
 * - `update.*`  检查更新的运行状态：上次查到的版本、时间、失败原因。
 * - `library.*` 影库索引的运行状态：搜索文本按哪一版规则算的（规则变了启动时就地重算，不用重抄网盘）。
 * - `setup.*`   首次使用引导：走没走完、第一次从 8091 播成是什么时候。
 * - `account.*` 账号状态：各功能撞上的登录失效 / 风控（services/drive/account-health.ts），重启后还在。
 * - 无前缀的标记键：任何前缀匹配都碰不到它，用来记「已初始化」这类一次性事实。
 */
export const KEY = {
  appPrefix: "app.",
  authPrefix: "auth.",
  jwtSecret: "system.jwt_secret",
  /** OAuth 刷新时由旧令牌派生新令牌用的 HMAC 密钥（宽限期内重试能拿回同一对令牌，见 repositories/oauth.ts） */
  oauthTokenKey: "system.oauth_token_key",
  /** 首次启动写入默认设置后落下的标记。名字是 v1 JSON 迁移时代留下的，改了老库就会被重新 seed */
  seededMarker: "__migrated_from_json__",
  lifeCursor: (account: string) => `life.cursor.${account}`,
  /** 双向同步一轮要删的太多时第一次碰到的时间（见 meta-sync/decide.ts 的 MASS_DELETE_CONFIRM_MS） */
  metaMassDelete: (taskId: string) => `meta.massDelete.${taskId}`,
  /** 网盘上没了、本地 strm 也已经清掉的视频（见 repositories/meta-sync.ts 的 readGoneStrm） */
  metaGoneStrm: (taskId: string) => `meta.goneStrm.${taskId}`,
  lifeAppFallback: (account: string) => `life.appFallback.${account}`,
  offlineFollowups: "offline.followups",
  /** 「复制到 OpenList」的队列；和回执一样是运行状态，不进 app. */
  copyQueue: "copy.queue",
  /** 订阅正在转存的剧集：订阅 id → 先建好的追更 id。转存完、没转存成都拿掉；启动时还在的就是进程半路没了 */
  subscribeInflight: "subscribe.inflight",
  embyNewCursor: "emby.newCursor",
  /** Emby 入库回填探测缓存的游标（和入库通知的游标分开：通知开关关着回填照跑） */
  embyProbeCursor: "emby.probeCursor",
  /** 入库时 Emby 还没分析流的条目：之后几轮再问（Emby 对 strm 要到首次播放才分析） */
  embyProbePending: "emby.probePending",
  /** 上一次检查更新的结果；不放 app. 前缀——它是运行状态，不是用户设置 */
  updateState: "update.state",
  /** 影库节点的 search_text 是按哪一版归一化规则算的（services/library/search-text.ts 的 SEARCH_TEXT_VERSION） */
  librarySearchTextVersion: "library.searchTextVersion",
  /** 影库的作品单元是按哪一版切的（services/library/units.ts 的 UNITS_VERSION） */
  libraryUnitsVersion: "library.unitsVersion",
  /** 影库的作品是按哪一版识别规则认的（services/library/identify.ts 的 IDENTIFY_VERSION） */
  libraryIdentifyVersion: "library.identifyVersion",
  /** 各账号撞上的登录失效 / 风控，按 area 各一条（services/drive/account-health.ts） */
  accountHealth: "account.health",
  /** 首次使用引导的状态（services/setup/state.ts）。新装的建库时就写 guide: open；没有这个键 = 老库，不给看引导 */
  setupState: "setup.state",
} as const;
