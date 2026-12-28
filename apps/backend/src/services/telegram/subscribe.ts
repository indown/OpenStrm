/**
 * 订阅的 Telegram 入口：/sub 片名 订一部，/sub 看在等哪些，一条订阅的卡片上找一次、改日期、暂停、确认候选、删。
 * 方案 .claude/plans/subscribe.md「Telegram 入口」。
 *
 *   - 订一部是多步的（选哪一部 → 卡片上改 → 订）：状态在 session.ts，十分钟过期，只有发起的人能点；
 *   - 已有订阅的按钮里直接带订阅 id：昨天的消息今天还能点，重启了也能；
 *   - 要「允许转存分享」开着：订阅就是以后的一次转存。看、暂停、说「不是这个」不用。
 */
import type { AppSettings, SubscribePrepare, SubscriptionMediaType, SubscriptionMode, SubscriptionSummary, TaskDefinition } from "@openstrm/shared";
import { messageOf } from "../../lib/errors.js";
import { moduleLogger } from "../../lib/logger.js";
import { KIND_LABEL } from "../drive/registry.js";
import type { DriveKind } from "../drive/types.js";
import { notifyPrefs } from "../notify.js";
import { normalizeTitle, parseMediaName, trailingNumber } from "../organize/parse-name.js";
import { splitSeason } from "../pansou/tags.js";
import { airText, byUrgency, fallbackPreviewText, fallbackStatusText, hasLeftoverPicks, ownedNote, startText, stateOf } from "../subscribe/describe.js";
import { phaseAt, timingOf } from "../subscribe/schedule.js";
import {
  formatBytes,
  landingOf,
  nameOf,
  type CreateSubscriptionInput,
  type SubscribeCheckResult,
  type UpdateSubscriptionInput,
  type WorkCandidate,
} from "../subscribe/service.js";
import { suggestAir, suggestTarget } from "../subscribe/suggest.js";
import { edit, type BotLike, type InlineButton, type InlineKeyboard } from "./bot.js";
import { pressCalendar, renderCalendar, type CalendarState } from "./calendar.js";
import type { AccountBrief } from "./commands.js";
import { clamp, cutText, esc, relative, shortName } from "./format.js";
import { SUBSCRIBE_ACCEPT_ACTION, SUBSCRIBE_OPEN_ACTION, SUBSCRIBE_REJECT_ACTION, openSubscriptionButton } from "./notify.js";
import { createPending, peekPending, takePending, updatePending, type PendingAction, type SubscribeDraft } from "./session.js";

const log = moduleLogger("telegram");

/* ------------------------------- 依赖 ------------------------------- */

/** 订阅这一块要的；和别的一起收在 commands.ts 的 CommandDeps 里 */
export interface SubscribeBotDeps {
  tmdbConfigured(): boolean;
  /** 按片名在 TMDB 上找是哪一部 */
  searchWorks(query: string, year?: string): Promise<WorkCandidate[]>;
  prepareSubscribe(mediaType: SubscriptionMediaType, tmdbId: number): Promise<SubscribePrepare>;
  listSubscriptions(): SubscriptionSummary[];
  createSubscription(input: CreateSubscriptionInput): Promise<SubscriptionSummary>;
  updateSubscription(id: string, input: UpdateSubscriptionInput): SubscriptionSummary;
  removeSubscription(id: string): void;
  checkSubscription(id: string): Promise<SubscribeCheckResult>;
}

/** 谁在哪个聊天里 */
export interface Talk {
  bot: BotLike;
  chatId: string;
  userId: number;
  settings: AppSettings;
  deps: SubscribeBotDeps & { listTasks(): TaskDefinition[]; accounts(): AccountBrief[]; resourceSearchConfigured(): boolean };
}

/** 点了一个按钮 */
export interface Press extends Talk {
  queryId: string;
  messageId: number | undefined;
}

interface Card {
  text: string;
  buttons: InlineKeyboard;
}

type SubscribeAction = Extract<PendingAction, { kind: "subscribe" }>;
type DraftedAction = SubscribeAction & { draft: SubscribeDraft };

/* ------------------------------- 按钮 ------------------------------- */

/** 这个模块认的按钮（commands.ts 按前缀分过来）。`sub:<订阅 id>` 打开一条，通知上也用，定义在 notify.ts */
export const SUBSCRIBE_ACTIONS: ReadonlySet<string> = new Set([
  SUBSCRIBE_OPEN_ACTION,
  "sbl", // sbl:<页码> 列表
  "sbx", // sbx:<订阅 id>:<动作> 动一条已有的
  "sbn", // sbn:<token>:<动作> 正在订的这一部、日历
  "sbs", // sbs:<token> 拿搜索结果的那个词去订
]);
/** `sbt:<token>:<任务 id>` 选存到哪个任务：后面逐层进目录和转存共用一套，在 commands.ts */
export const SUBSCRIBE_TASK_ACTION = "sbt";

const LIST_BUTTON: InlineButton = { text: "↩️ 全部订阅", callback_data: "sbl:0" };
const draftButton = (token: string, text: string, verb: string): InlineButton => ({ text, callback_data: `sbn:${token}:${verb}` });
const backToCard = (token: string): InlineButton => draftButton(token, "↩️ 返回", "card");
/** 翻页那一排；只有一页的是空的 */
const pagerRow = (at: number, pages: number, data: (page: number) => string): InlineButton[] => [
  ...(at > 0 ? [{ text: "⬅️ 上一页", callback_data: data(at - 1) }] : []),
  ...(at < pages - 1 ? [{ text: "➡️ 下一页", callback_data: data(at + 1) }] : []),
];
/** 搜索结果底下的「订阅」 */
export const subscribeFromSearch = (token: string): InlineButton => ({ text: "📌 订阅：上线后自动入库", callback_data: `sbs:${token}` });

/* ------------------------------- 能不能 ------------------------------- */

const SWITCH_OFF = "订阅到时候会往网盘里转存，要先到 OpenStrm 的 Telegram 页打开「允许转存分享」。";
const NO_TASK = "没有 115 / 夸克账号的任务：先到 OpenStrm 首页建一个，再来订。";

const canSave = (settings: AppSettings): boolean => settings.telegram?.allowShareReceive === true;
/** 要不要在搜索结果底下给「订阅」按钮：点了准能订的才给 */
export const canSubscribe = (t: Pick<Talk, "settings" | "deps">): boolean => canSave(t.settings) && t.deps.tmdbConfigured();

/** 能存的任务：账号能转存分享，strm 那两项也填了 */
function saveTasks(deps: Talk["deps"]): TaskDefinition[] {
  const names = new Set(deps.accounts().filter((a) => a.share).map((a) => a.name));
  return deps.listTasks().filter((t) => names.has(t.account) && t.targetPath && t.strmPrefix);
}

/** 任务是哪家网盘的：订阅只找那一家的分享 */
const kindOf = (deps: Talk["deps"], task: TaskDefinition): DriveKind | undefined => deps.accounts().find((a) => a.name === task.account)?.kind;

const find = (t: Talk, id: string): SubscriptionSummary | undefined => t.deps.listSubscriptions().find((s) => s.id === id);

/* ------------------------------- 订一部：是哪一部 ------------------------------- */

/** TMDB 上找到的最多列几部 */
const WORKS_SHOWN = 10;

const sameName = (a: string, b: string): boolean => normalizeTitle(a) === normalizeTitle(b);

/** sure：头一部就是它，不用再问 */
type Found = Pick<SubscribeAction, "query" | "works" | "season"> & { sure: boolean };

/**
 * 片名 → 是哪一部，名字整个对上的在前（原名也算：搜 Silo，《末日地堡》和另一部就叫 Silo 的都对得上，得问）。
 * 片名里写了季的拆开找、只要剧集。先整句找，数字常是片名的一部分（《银翼杀手2049》《流浪地球2》）；
 * 找不到再换写法：季认错了的用原样的（S1m0ne）、末尾的年份（沙丘 2021）、末尾的数字当季（庆余年3）
 */
async function findWorks(deps: SubscribeBotDeps, text: string): Promise<Found> {
  const { title, season } = splitSeason(text);
  const parsed = parseMediaName(title);
  const tail = season === null ? trailingNumber(parsed) : null;
  const base = tail?.titles.at(-1);
  const ways: Array<{ query: string; season: number | null; year?: string }> = [
    { query: title, season },
    ...(season !== null ? [{ query: text, season: null }] : []),
    ...(parsed.title && parsed.year ? [{ query: parsed.title, season, year: parsed.year }] : []),
    ...(tail && base ? [{ query: base, season: tail.number }] : []),
  ];
  let loose: Found | null = null;
  for (const { query, season, year } of ways) {
    // 已经找到一些、只是名字都没整个对上：写了年份的值得再按年份找一遍（Monster 2022），别的写法是猜的，不如现有的
    if (loose && !year) continue;
    const works = (await deps.searchWorks(query, year)).filter((w) => season === null || w.mediaType === "tv");
    const exact = works.filter((w) => (sameName(w.title, query) || sameName(w.originalTitle, query)) && (!year || w.year === year));
    const found = { query, season, works: [...exact, ...works.filter((w) => !exact.includes(w))].slice(0, WORKS_SHOWN) };
    if (exact.length > 0) return { ...found, sure: exact.length === 1 };
    if (works.length > 0) loose ??= { ...found, sure: works.length === 1 };
  }
  return loose ?? { query: title, works: [], season, sure: false };
}

/** /sub 片名，或者搜索结果底下的「订阅」：另发一条消息 */
export async function startSubscribe(t: Talk, text: string): Promise<void> {
  const say = async (html: string): Promise<void> => void (await t.bot.sendMessage(t.chatId, html));
  if (!canSave(t.settings)) return say(SWITCH_OFF);
  if (!t.deps.tmdbConfigured()) return say("订阅要先配 TMDB：到 OpenStrm 设置页「TMDB」填上 API 令牌。");
  if (saveTasks(t.deps).length === 0) return say(NO_TASK);
  const asked = cutText(text.replace(/[《》「」『』]/g, " ").replace(/\s+/g, " ").trim(), 100);
  if (!asked) return say("用法：<code>/sub 片名</code>，比如 <code>/sub 末日地堡 第四季</code>");
  // 国内连 TMDB 常要好几秒：先应一声，再改成结果
  const first = await t.bot.sendMessage(t.chatId, `🔎 在 TMDB 上找「${esc(asked)}」…`);
  const answer = (card: Card): Promise<void> => edit(t.bot, t.chatId, first.result?.message_id, card.text, card.buttons);
  try {
    const { sure, ...found } = await findWorks(t.deps, asked);
    if (found.works.length === 0) return answer({ text: `TMDB 上没搜到「${esc(asked)}」：换个写法再试，比如中文全名、原名，去掉画质这些词。`, buttons: [] });
    const action: SubscribeAction = { kind: "subscribe", ...found };
    const token = createPending(t.chatId, t.userId, action);
    await answer(sure ? await openDraft(t, token, action, 0) : worksCard(token, action));
  } catch (err) {
    await answer({ text: `❌ 没订成：${esc(messageOf(err))}`, buttons: [] });
  }
}

function worksCard(token: string, a: SubscribeAction): Card {
  const label = (w: SubscribeAction["works"][number]): string => {
    // 按原名搜的，中文名认不出是它：把原名带上
    const original = !sameName(w.title, a.query) && sameName(w.originalTitle, a.query) ? ` · ${shortName(w.originalTitle, 24)}` : "";
    return `${w.mediaType === "tv" ? "📺" : "🎬"} ${shortName(w.title, 40)}${original}${w.year ? ` (${w.year})` : ""}`;
  };
  return {
    text: `📌 「${esc(a.query)}」在 TMDB 上有几部，订哪一部？`,
    buttons: [...a.works.map((w, i) => [draftButton(token, label(w), `w${i}`)]), [{ text: "取消", callback_data: `drop:${token}` }]],
  };
}

/* ------------------------------- 订一部：卡片 ------------------------------- */

/** 这个任务里能续的那条追更（115 的）；没有是空串 */
const followIn = (d: Pick<SubscribeDraft, "prep">, taskId: string): string => d.prep.follows.find((f) => f.frozen && f.taskId === taskId)?.id ?? "";

/** 换存到哪：换了任务的，那边有能续的追更就默认续上（和网页一样）；只是换了目录的，续不续照人选的 */
const placed = (d: SubscribeDraft, taskId: string, subPath: string): SubscribeDraft => ({
  ...d,
  taskId,
  subPath,
  followId: taskId === d.taskId ? d.followId : followIn(d, taskId),
});

/** 换季：日期换成那一季的 */
function seasoned(d: SubscribeDraft, season: number): SubscribeDraft {
  const { from, ...air } = suggestAir(d.prep, season);
  return { ...d, ...air, airSource: from, season, note: undefined };
}

/** 选好了是哪一部：按默认值填好一张卡片 */
async function openDraft(t: Talk, token: string, a: SubscribeAction, index: number): Promise<Card> {
  const got = await t.deps.prepareSubscribe(a.works[index].mediaType, a.works[index].tmdbId);
  const prep = { ...got, title: got.title || got.originalTitle };
  const target = suggestTarget(saveTasks(t.deps), prep.mediaType, t.deps.listSubscriptions());
  if (!target) throw new Error(NO_TASK);
  const tv = prep.mediaType === "tv";
  const listed = a.season !== null && prep.seasons.some((s) => s.season === a.season);
  const season = tv ? (listed ? a.season! : prep.defaultSeason) : 0;
  const base: SubscribeDraft = { prep, season, airFrom: "", airTo: "", airSource: "", taskId: "", subPath: "", mode: "auto", followId: "" };
  const draft = {
    ...placed(seasoned(base, season), target.taskId, target.subPath),
    ...(tv && a.season !== null && !listed ? { note: `TMDB 上还没有第 ${a.season} 季，先按第 ${season} 季填的` } : {}),
  };
  const next = { ...a, draft };
  updatePending(token, next);
  return draftCard(t, token, next);
}

const MODE_TEXT: Record<SubscriptionMode, string> = { auto: "把握大的自动存，拿不准的先问你", ask: "一律先问你，你点了才存" };
const modeButton = (mode: SubscriptionMode): string => (mode === "auto" ? "🙋 改成先问我" : "⚡ 改成自动存");

function draftCard(t: Talk, token: string, a: DraftedAction): Card {
  const d = a.draft;
  const { prep } = d;
  const tv = prep.mediaType === "tv";
  const { title } = prep;
  const now = Date.now();
  const timing = { airFrom: d.airFrom, airTo: d.airTo, createdAt: Math.floor(now / 1000), resumedAt: null };
  const here = prep.follows.filter((f) => f.taskId === d.taskId);
  const frozen = here.find((f) => f.frozen);
  const growing = here.filter((f) => !f.frozen);
  const owned = tv ? prep.owned.filter((o) => o.seasons.includes(d.season)) : prep.owned;
  const taken = t.deps.listSubscriptions().find((s) => s.mediaType === prep.mediaType && s.tmdbId === prep.tmdbId && s.season === d.season);
  const tasks = saveTasks(t.deps);
  const task = tasks.find((x) => x.id === d.taskId);
  const kinds = new Set(tasks.map((x) => kindOf(t.deps, x)));
  const kind = task && kindOf(t.deps, task);
  const landing = landingOf({ mediaType: prep.mediaType, tmdbId: prep.tmdbId, season: d.season, title, year: prep.year, subPath: d.subPath });
  // 首选那家找不到时换到哪：设置里这一类配的备用；和选的任务同一家、续追更的不说
  const fb = prep.fallback;
  const fbPath = fb ? `${fb.originPath}/${landingOf({ mediaType: prep.mediaType, tmdbId: prep.tmdbId, season: d.season, title, year: prep.year, subPath: fb.subPath })}` : "";
  const fbFollowed = fb ? prep.follows.filter((f) => f.taskId === fb.taskId).map((f) => shortName(f.name, 24)) : [];
  const fbText = fallbackPreviewText(fb, kind, tv && d.followId !== "", fbPath, fbFollowed);
  const fbBroken = Boolean(fb?.problem);

  const warnings = [
    taken ? (tv ? `第 ${d.season} 季已经订了` : "这部已经订了") : "",
    d.note ?? "",
    owned.length > 0 ? `${ownedNote(tv, d.mode, d.followId !== "")}（${owned.slice(0, 2).map((o) => shortName(o.path, 60)).join("、")}）` : "",
    growing.length > 0 ? `这部剧已经在追了（「${growing.map((f) => shortName(f.name, 24)).join("」「")}」），它的分享自己会更新；再订会另建一条追更，同样的集可能存两份` : "",
    t.deps.resourceSearchConfigured() ? "" : "还没配资源搜索，订得上，但不会去找：到设置页「资源搜索」填 PanSou 的地址",
    fbBroken ? fbText : "",
  ].filter(Boolean);
  const lines = [
    `📌 <b>${esc(nameOf({ mediaType: prep.mediaType, title, season: d.season }))}</b>${prep.year ? ` (${prep.year})` : ""}`,
    `${tv ? "剧集" : "电影"}${prep.originalTitle && prep.originalTitle !== title ? ` · ${esc(prep.originalTitle)}` : ""}`,
    "",
    `上线：<b>${d.airFrom ? airText(d) : "没填"}</b>，${phaseAt(timing, now) === "waiting" ? startText(timingOf(timing).startAt) : "订了就开始找"}`,
    ...(d.airSource ? [`<i>${esc(d.airSource)}${d.airFrom ? "" : "；知道的话点「上线时间」填"}</i>`] : []),
    d.followId ? `存到：续到追更「<b>${esc(frozen?.name ?? "")}</b>」，跟着它原来的位置，只存它没见过的` : `存到：<b>${esc(`${task?.originPath ?? "（任务没了，重新选）"}/${landing}`)}</b>`,
    ...(fbText && !fbBroken ? [esc(fbText)] : kinds.size > 1 && kind ? [`只找 ${KIND_LABEL[kind]}的分享：跟着存到的任务走`] : []),
    `找到以后：${MODE_TEXT[d.mode]}`,
    ...(tv && !d.followId ? ["存了第一批就转成追更，接着追新集"] : []),
    ...(warnings.length ? ["", ...warnings.map((w) => `⚠️ ${esc(w)}`)] : []),
  ];
  const b = (text: string, verb: string) => draftButton(token, text, verb);
  return {
    text: clamp(lines.join("\n")),
    buttons: [
      [taken ? openSubscriptionButton(taken.id, "📌 打开已经订的那条") : b("✅ 订阅", "ok")],
      [...(tv && prep.seasons.length > 1 ? [b("📺 换一季", "sea")] : []), b("📅 上线时间", "day")],
      [b("📁 存到哪", "t0"), b(modeButton(d.mode), "mode")],
      ...(frozen ? [[b(d.followId ? "🔗 不续那条追更，另建一条" : `🔗 续到追更「${shortName(frozen.name, 24)}」`, "fol")]] : []),
      [...(a.works.length > 1 ? [b("↩️ 不是这部", "list")] : []), { text: "取消", callback_data: `drop:${token}` }],
    ],
  };
}

/** 季太多的（综艺）只列最近这么多 */
const SEASONS_SHOWN = 40;

function seasonCard(token: string, d: SubscribeDraft): Card {
  const rows: InlineKeyboard = [];
  // 新的在前：要订的多半是最后几季
  const seasons = [...d.prep.seasons].sort((a, b) => b.season - a.season).slice(0, SEASONS_SHOWN);
  for (let i = 0; i < seasons.length; i += 2) {
    rows.push(seasons.slice(i, i + 2).map((s) => draftButton(token, `${s.season === d.season ? "✓ " : ""}第 ${s.season} 季${s.airDate ? ` · ${s.airDate}` : ""}`, `s${s.season}`)));
  }
  return { text: `📺 <b>${esc(d.prep.title)}</b> 订哪一季？`, buttons: [...rows, [backToCard(token)]] };
}

const TASK_PAGE = 10;

function taskCard(t: Talk, token: string, d: SubscribeDraft, page: number): Card {
  const tasks = saveTasks(t.deps);
  const accounts = new Set(tasks.map((x) => x.account)).size;
  const pages = Math.max(1, Math.ceil(tasks.length / TASK_PAGE));
  const at = Math.min(page, pages - 1);
  const pager = pagerRow(at, pages, (n) => `sbn:${token}:t${n}`);
  return {
    text: [
      `📁 <b>${esc(d.prep.title)}</b> 存到哪个任务的目录？选完还能进子文件夹，里面会再建一层「片名 (年份)」。`,
      ...(new Set(tasks.map((x) => kindOf(t.deps, x))).size > 1
        ? [d.prep.fallback ? "任务是哪家网盘的，就先找哪家的分享；找不到时按设置页「订阅」里配的换另一家。" : "任务是哪家网盘的，就只找哪家的分享。"]
        : []),
      ...(pages > 1 ? [`第 ${at + 1}/${pages} 页`] : []),
    ].join("\n"),
    buttons: [
      ...tasks.slice(at * TASK_PAGE, (at + 1) * TASK_PAGE).map((x) => [{ text: `📁 ${accounts > 1 ? `${shortName(x.account, 12)} · ` : ""}${shortName(x.originPath, 36)}`, callback_data: `${SUBSCRIBE_TASK_ACTION}:${token}:${x.id}` }]),
      ...(pager.length > 0 ? [pager] : []),
      [backToCard(token)],
    ],
  };
}

/** 定下存到哪（commands.ts 的目录浏览里点了「就存这里」）。note 是要在卡片上说一声的 */
export async function placeDraft(p: Press, token: string, a: SubscribeAction, task: TaskDefinition, subPath: string, note?: string): Promise<void> {
  if (!a.draft) return;
  await showDraft(p, token, { ...a, draft: { ...placed(a.draft, task.id, subPath), note }, browse: undefined });
}

async function showDraft(p: Press, token: string, a: DraftedAction): Promise<void> {
  updatePending(token, a);
  await show(p, draftCard(p, token, a));
}

const show = (p: Press, card: Card): Promise<void> => edit(p.bot, p.chatId, p.messageId, card.text, card.buttons);

/** 通知发不发得到人手上：没开、没填 chat id 的，找到了人也不知道 */
const willTell = (settings: AppSettings): boolean => Boolean(settings.telegram?.chatId) && notifyPrefs(settings).follow;

function createdCard(t: Talk, s: SubscriptionSummary): Card {
  const doing = !t.deps.resourceSearchConfigured()
    ? "⚠️ 还没配资源搜索，暂时不会去找：到设置页「资源搜索」填 PanSou 的地址。"
    : s.phase === "waiting"
      ? `${startText(s.startAt)}，不用管它。`
      : "马上开始找，要两三分钟。";
  const tell = willTell(t.settings) ? "找到了发消息告诉你。" : "⚠️ 「追更和订阅」的通知没开（或者没填 chat id），找到了不会告诉你：到 OpenStrm 的 Telegram 页打开，或者过后发 /sub 来看。";
  return { text: [`✅ 订上了：<b>${esc(nameOf(s))}</b>`, doing, tell].join("\n"), buttons: [[openSubscriptionButton(s.id)]] };
}

/* ------------------------------- 上线时间 ------------------------------- */

const today = (): string => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/** 日历先停在哪个月：填着的、院线的那天。已经过去的不管（要填的多半是以后的日子，别让人从几年前往后翻），从这个月起 */
const firstMonth = (...dates: string[]): string => [today(), ...dates].sort().at(-1)!.slice(0, 7);

/** air 是现在填着的日期 */
function dateCard(token: string, name: string, cal: CalendarState, air: { airFrom: string; airTo: string }, back: InlineButton): Card {
  const now = air.airFrom ? `（现在填的是 ${airText(air)}）` : "";
  const hint =
    cal.from === undefined
      ? `点上线那天。只知道大概的，点「整个 ${Number(cal.month.slice(5))} 月」或者「选一段时间」。`
      : cal.from
        ? `最早 ${cal.from}，再点最晚的那一天。`
        : "先点最早的那一天。";
  return {
    text: `📅 <b>${esc(name)}</b> 哪天上线？${now}\n${hint}`,
    buttons: [...renderCalendar(cal, { today: today(), chosen: air.airFrom, data: (verb) => `sbn:${token}:c${verb}` }), [back]],
  };
}

/* ------------------------------- 已有的：列表和卡片 ------------------------------- */

const LIST_PAGE = 8;

function listCard(t: Talk, page: number): Card {
  const all = t.deps.listSubscriptions();
  // 入库了、还留着候选等人点的（里面有没存过的集）也算在等
  const open = all.filter((s) => s.status !== "done" || hasLeftoverPicks(s)).sort(byUrgency);
  const done = all.length - open.length;
  const doneLine = done > 0 ? [`入库了的 ${done} 条到网页「追更」页看。`] : [];
  if (open.length === 0) {
    return { text: ["📌 没有在等的订阅。", "知道某部片过一阵才上线的，发 <code>/sub 片名</code> 订上，到时间自动找、自动存。", ...doneLine].join("\n"), buttons: [] };
  }
  const pages = Math.ceil(open.length / LIST_PAGE);
  const at = Math.min(Math.max(0, page), pages - 1);
  const start = at * LIST_PAGE;
  const shown = open.slice(start, start + LIST_PAGE);
  const buttons: InlineKeyboard = [];
  for (let i = 0; i < shown.length; i += 4) buttons.push(shown.slice(i, i + 4).map((s, j) => openSubscriptionButton(s.id, String(start + i + j + 1))));
  const pager = pagerRow(at, pages, (n) => `sbl:${n}`);
  if (pager.length > 0) buttons.push(pager);
  const lines = [
    `📌 <b>在等的订阅（${open.length} 条）</b>${pages > 1 ? ` · 第 ${at + 1}/${pages} 页` : ""}`,
    "",
    ...shown.map((s, i) => `${start + i + 1}. <b>${esc(nameOf(s))}</b>\n   ${esc(stateOf(s, "你").stateText)}`),
    "",
    "点序号打开；<code>/sub 片名</code> 订新的。",
    ...doneLine,
  ];
  return { text: clamp(lines.join("\n")), buttons };
}

/** /sub 不带片名 */
export async function sendSubscriptions(t: Talk): Promise<void> {
  const card = listCard(t, 0);
  await t.bot.sendMessage(t.chatId, card.text, { buttons: card.buttons });
}

/** 一张卡片上最多列几条候选：再多按钮就太长了，处理完前面的后面的会顶上来 */
const CANDIDATES_SHOWN = 4;

/** 入库以后留下的候选会补哪几集：「只补没存过的：S01E01、S01E03」；说不准是哪几集的（文件太多、名字没记全）只说会补 */
export function missingText(missing: readonly string[]): string {
  if (missing.length === 0) return "只补没存过的集";
  return `只补没存过的：${missing.slice(0, 6).join("、")}${missing.length > 6 ? ` 等 ${missing.length} 集` : ""}`;
}

/** 一条已有的订阅。lead 是放在最上面的一句（刚才那一下的结果） */
function subscriptionCard(t: Talk, s: SubscriptionSummary, lead = ""): Card {
  const { state, stateText } = stateOf(s, "你");
  const task = t.deps.listTasks().find((x) => x.id === s.taskId);
  const where = s.followId ? "续到已有的追更，跟着它原来的位置" : `${task?.originPath ?? "（任务已经删了）"}/${landingOf(s)}`;
  const last = s.recent[0];
  const lines = [
    ...(lead ? [lead, ""] : []),
    `📌 <b>${esc(nameOf(s))}</b>${s.year ? ` (${s.year})` : ""}`,
    esc(stateText),
    ...(s.lastError ? [`❗️ ${esc(shortName(s.lastError, 300))}`] : []),
    "",
  ];
  if (state === "done") {
    const via = s.result?.fallback ? `（备用的${KIND_LABEL[s.result.fallback.kind]}）` : "";
    if (s.result?.code) lines.push(`${s.result.total} 个文件 → ${esc(s.result.target)}${via}`, `来自：${esc(shortName(s.result.title, 80))}`);
  } else {
    lines.push(`上线：${airText(s)}`, `存到：${esc(where)}`);
    if (s.fallbackPlan) lines.push(`找不到时：${esc(fallbackStatusText(s.fallbackPlan))}`);
    lines.push(`找到以后：${MODE_TEXT[s.mode]}`);
    if (last && last.text !== s.lastError) lines.push(`最近一次（${relative(last.at)}）：${esc(shortName(last.text, 300))}`);
  }

  const buttons: InlineKeyboard = [];
  // 入库了还留着的候选：一季的几集分在几条分享里，这几条里还有没存过的集，点了只补那几集
  const shown = s.pending.slice(0, CANDIDATES_SHOWN);
  if (shown.length > 0) lines.push("", state === "done" ? "<b>这几条里还有没存过的集：</b>" : "<b>等你确认的：</b>");
  shown.forEach((c, i) => {
    const about = [`${c.total} 个文件`, formatBytes(c.bytes), ...(c.resolution ? [c.resolution] : []), ...(c.fallback ? [`备用的${KIND_LABEL[c.fallback.kind]}`] : [])].join(" · ");
    lines.push(`${i + 1}. ${esc(shortName(c.title || c.shareTitle, 80))}${c.source ? `（${esc(shortName(c.source, 24))}）` : ""}`, `   ${about}`, `   <i>${esc(shortName(c.evidence, 120))}</i>`);
    if (c.missing) lines.push(`   ${esc(missingText(c.missing))}`);
    const data = `${s.id}:${c.code}`;
    // 回调数据最多 64 字节：放不下的只列出来，到网页点
    if (data.length + 4 > 64) return;
    buttons.push([
      { text: c.missing ? `✅ 补第 ${i + 1} 条` : `✅ 存第 ${i + 1} 条`, callback_data: `${SUBSCRIBE_ACCEPT_ACTION}:${data}` },
      { text: `第 ${i + 1} 条不是`, callback_data: `${SUBSCRIBE_REJECT_ACTION}:${data}` },
    ]);
  });
  if (s.pending.length > shown.length && shown.length > 0) lines.push(`还有 ${s.pending.length - shown.length} 条，处理完前面的再列。`);

  const op = (text: string, verb: string): InlineButton => ({ text, callback_data: `sbx:${s.id}:${verb}` });
  if (state !== "done") {
    buttons.push(
      state === "paused" ? [op("▶ 继续找", "on")] : [state === "checking" ? openSubscriptionButton(s.id, "🔄 刷新") : op("🔎 现在找一次", "chk"), op("⏸ 暂停", "off")],
      [op("📅 上线时间", "day"), op(modeButton(s.mode), s.mode === "auto" ? "ask" : "auto")],
    );
  }
  buttons.push([op("🗑 删除", "del"), LIST_BUTTON]);
  return { text: clamp(lines.join("\n")), buttons };
}

function deleteCard(s: SubscriptionSummary): Card {
  const lost = s.pending.length > 0 ? `，等你确认的 ${s.pending.length} 条也一起没了` : "";
  return {
    text: `🗑 删掉「<b>${esc(nameOf(s))}</b>」的订阅？\n之后不再找这一部${lost}。已经存进网盘的、转成的追更都不动。`,
    buttons: [[{ text: "🗑 确定删除", callback_data: `sbx:${s.id}:rm` }, openSubscriptionButton(s.id, "↩️ 不删")]],
  };
}

/* ------------------------------- 按钮回调 ------------------------------- */

/** 后台跑着的「现在找一次」：一次要一两分钟，机器人一条消息处理完才取下一条，等在那里别的都没反应 */
const jobs = new Set<Promise<void>>();
function inBackground(job: () => Promise<void>): void {
  const p = job()
    .catch((err: unknown) => log.error({ err }, "订阅的结果没发出去"))
    .finally(() => jobs.delete(p));
  jobs.add(p);
}

/** 测试用：等后台的都跑完 */
export async function __test_waitSubscribeJobs(): Promise<void> {
  await Promise.all([...jobs]);
}

const refuse = (p: Press, text: string): Promise<unknown> => p.bot.answerCallback(p.queryId, text, { alert: true });

/** SUBSCRIBE_ACTIONS 里的按钮。出错抛给 commands.ts 统一回一句，卡片还在原处，能接着点 */
export async function pressSubscribe(p: Press, action: string, arg: string): Promise<void> {
  switch (action) {
    case "sbl":
      await p.bot.answerCallback(p.queryId);
      return show(p, listCard(p, Number.parseInt(arg, 10) || 0));
    case SUBSCRIBE_OPEN_ACTION: {
      const s = find(p, arg);
      if (!s) return void (await refuse(p, "这条订阅已经不在了"));
      await p.bot.answerCallback(p.queryId);
      return show(p, subscriptionCard(p, s));
    }
    case "sbs": {
      const pending = peekPending(arg);
      if (pending?.action.kind !== "search") return void (await refuse(p, "已过期，直接发 /sub 片名"));
      if (pending.userId !== p.userId) return void (await refuse(p, "这不是你发起的搜索"));
      await p.bot.answerCallback(p.queryId, "在 TMDB 上找…");
      return startSubscribe(p, pending.action.keyword);
    }
    case "sbx":
      return pressExisting(p, arg);
    case "sbn":
      return pressDraft(p, arg);
  }
}

/** 动一条已有的 */
async function pressExisting(p: Press, arg: string): Promise<void> {
  const [id, verb] = arg.split(":");
  const s = find(p, id);
  if (!s) return void (await refuse(p, "这条订阅已经不在了"));
  // 停下来随时可以；别的不是会让它往网盘里存，就是动别人在网页上建的
  if (verb !== "off" && !canSave(p.settings)) return void (await refuse(p, SWITCH_OFF));
  // 这条消息是以前的，期间已经入库了：只剩删
  if (s.status === "done" && verb !== "del" && verb !== "rm") {
    await p.bot.answerCallback(p.queryId, "这条已经入库了");
    return show(p, subscriptionCard(p, s));
  }
  const change = async (input: UpdateSubscriptionInput, done: string): Promise<void> => {
    const next = p.deps.updateSubscription(id, input);
    await p.bot.answerCallback(p.queryId, done);
    await show(p, subscriptionCard(p, next));
  };
  switch (verb) {
    case "off":
      return change({ enabled: false }, "停了，不再找");
    case "on":
      return change({ enabled: true }, "接着找");
    case "ask":
    case "auto":
      return change({ mode: verb }, verb === "auto" ? "把握大的会自动存" : "找到了都先问你");
    case "day": {
      const cal: CalendarState = { month: firstMonth(s.airFrom) };
      const token = createPending(p.chatId, p.userId, { kind: "subscribe-date", id, name: nameOf(s), airFrom: s.airFrom, airTo: s.airTo, cal });
      await p.bot.answerCallback(p.queryId);
      return show(p, dateCard(token, nameOf(s), cal, s, openSubscriptionButton(id, "↩️ 返回")));
    }
    case "del":
      await p.bot.answerCallback(p.queryId);
      return show(p, deleteCard(s));
    case "rm":
      p.deps.removeSubscription(id);
      await p.bot.answerCallback(p.queryId, "删了");
      return show(p, { text: `🗑 删了「<b>${esc(nameOf(s))}</b>」的订阅。`, buttons: [[LIST_BUTTON]] });
    case "chk": {
      if (s.status === "checking") {
        await p.bot.answerCallback(p.queryId, "正在找，过一会儿再看");
        return show(p, subscriptionCard(p, s));
      }
      // 以前的消息上还留着这个按钮：停了就是不想让它存了，找到把握大的会直接存，得先继续
      if (!s.enabled) {
        await p.bot.answerCallback(p.queryId, "这条停着，要找先点「继续找」");
        return show(p, subscriptionCard(p, s));
      }
      await p.bot.answerCallback(p.queryId, "开始找…");
      await show(p, { text: `🔎 在找「<b>${esc(nameOf(s))}</b>」…要一两分钟，找完改这条消息。`, buttons: [] });
      return inBackground(async () => {
        let lead = "";
        try {
          // 有动静的话卡片上「最近一次」就是它，不用再说一遍
          if (!(await p.deps.checkSubscription(id)).run) lead = "🔎 找了一次，没有新的动静。";
        } catch (err) {
          lead = `❌ 没找成：${esc(messageOf(err))}`;
        }
        const latest = find(p, id);
        await show(p, latest ? subscriptionCard(p, latest, lead) : { text: lead || "这条订阅已经不在了。", buttons: [[LIST_BUTTON]] });
      });
    }
    default:
      await p.bot.answerCallback(p.queryId, "不认识的操作");
  }
}

/** 正在订的这一部，和选日期的日历 */
async function pressDraft(p: Press, arg: string): Promise<void> {
  const [token, verb = ""] = arg.split(":");
  const pending = peekPending(token);
  const a = pending?.action;
  if (!pending || (a?.kind !== "subscribe" && a?.kind !== "subscribe-date")) return void (await refuse(p, "已过期，重新发一次 /sub 片名"));
  if (pending.userId !== p.userId) return void (await refuse(p, "这不是你发起的操作"));
  // 开关可能在这中间关掉了，点的时候再查一次
  if (!canSave(p.settings)) return void (await refuse(p, SWITCH_OFF));
  const ack = (text?: string) => p.bot.answerCallback(p.queryId, text);

  if (a.kind === "subscribe-date") {
    const r = verb[0] === "c" ? pressCalendar(a.cal, verb.slice(1)) : null;
    if (!r) return void (await ack());
    if ("cal" in r) {
      updatePending(token, { ...a, cal: r.cal });
      await ack();
      return show(p, dateCard(token, a.name, r.cal, a, openSubscriptionButton(a.id, "↩️ 返回")));
    }
    const s = p.deps.updateSubscription(a.id, r.date);
    takePending(token);
    await ack("改好了");
    return show(p, subscriptionCard(p, s));
  }

  if (/^w\d+$/.test(verb) && a.works[Number(verb.slice(1))]) {
    await ack("看 TMDB 上的日期…");
    return show(p, await openDraft(p, token, a, Number(verb.slice(1))));
  }
  if (verb === "list") {
    await ack();
    return show(p, worksCard(token, a));
  }
  const d = a.draft;
  if (!d) return void (await ack());
  const back = (next: Partial<SubscribeDraft>): Promise<void> => showDraft(p, token, { ...a, draft: { ...d, ...next } });
  const name = nameOf({ mediaType: d.prep.mediaType, title: d.prep.title, season: d.season });

  if (verb[0] === "c" && verb !== "card") {
    const r = a.cal ? pressCalendar(a.cal, verb.slice(1)) : null;
    await ack();
    if (!r) return;
    if ("date" in r) return back({ ...r.date, airSource: "" });
    updatePending(token, { ...a, cal: r.cal });
    return show(p, dateCard(token, name, r.cal, d, backToCard(token)));
  }
  if (/^t\d+$/.test(verb)) {
    await ack();
    return show(p, taskCard(p, token, d, Number(verb.slice(1))));
  }
  if (/^s\d+$/.test(verb)) {
    await ack();
    const n = Number(verb.slice(1));
    return back(d.prep.seasons.some((s) => s.season === n) ? seasoned(d, n) : {});
  }
  switch (verb) {
    case "card":
      await ack();
      return back({});
    case "sea":
      await ack();
      return show(p, seasonCard(token, d));
    case "mode":
      await ack();
      return back({ mode: d.mode === "auto" ? "ask" : "auto" });
    case "fol":
      await ack();
      return back({ followId: d.followId ? "" : followIn(d, d.taskId) });
    case "day": {
      const cal: CalendarState = { month: firstMonth(d.airFrom, d.prep.theatrical) };
      updatePending(token, { ...a, cal });
      await ack();
      return show(p, dateCard(token, name, cal, d, backToCard(token)));
    }
    case "ok": {
      await ack("订阅中…");
      const s = await p.deps.createSubscription({
        mediaType: d.prep.mediaType,
        tmdbId: d.prep.tmdbId,
        ...(d.prep.mediaType === "tv" ? { season: d.season } : {}),
        airFrom: d.airFrom,
        airTo: d.airTo,
        taskId: d.taskId,
        subPath: d.subPath,
        mode: d.mode,
        followId: d.followId,
      });
      // 建成了才收起：没建成（TMDB 一时没回应）卡片还在，再点一次就行
      takePending(token);
      return show(p, createdCard(p, s));
    }
    default:
      await ack();
  }
}
