/**
 * 动手前请人当面确认。
 *
 * 客户端弹不了确认框（老协议、没声明 elicitation）就直接放行，退回对话里确认：工具描述要求先征得同意，
 * 客户端自己也会审批工具调用，执行整理还有 planVersion 钉着版本。
 *
 * 也有说自己能弹、其实没弹给人看的：ChatGPT 有时半秒多就替人回「不同意」（2026-12-18 在真实例上看到三次，
 * 隔 0.56～0.60 秒；人自己点的隔了 8～56 秒。同一个工具有时弹有时不弹），Codex 可以设成一律自动拒绝。当成人拒绝的话，人在对话里怎么说同意都没用。
 * 所以每个确认框有编号，记着什么时候弹的、问的是哪一件事。回得太快的不算人点的，改在对话里问：
 * 把要问的话交给模型，用户点头后用同样的参数再调一次才动手。动网盘、删东西的也一样，顺带告诉它界面上哪里能自己做。
 * 原来这类只给界面链接（2026-12-18 定的「不放宽」）；手机上的 ChatGPT 从不弹框，在手机上就做不了，2026-12-21 用户定了也退回对话里问。
 * 代价：模型被第三方文字带偏时可以不问用户、隔一会儿自己再调，和不声明确认框的客户端一样。
 *
 * 只在内存里记，重启就没了，大不了再问一遍。
 */
import { createHash, randomUUID } from "node:crypto";
import { LRUCache } from "lru-cache";
import { NeedsConfirmation, ToolError, type ToolContext } from "./define.js";
import { openInUi } from "./format.js";

/** 毫秒。测试里会改 */
export const CONFIRM_TIMING = {
  /** 框弹出去这么快就有回话的，人还来不及看：弹到眼前、看清、点下去，再传回来，一秒半不够 */
  unseen: 1_500,
  /** 让它先问用户，没过这么久就又来调的，用户还来不及回话：模型出了错爱自己马上重试 */
  reply: 8_000,
};

/**
 * 框没弹给人看时：一律改在对话里问。动网盘的给出界面上能自己做的地方（page 接在「到 OpenStrm 的」后面），
 * 当另一条路；chat 是不给（只作废清单的，界面上没有对应的那一下）
 */
export type WhenUnseen = "chat" | { page: string; path: string };

/** 弹出去的框：编号 → 什么时候弹的、问的是哪一件事。回一次就用掉 */
const asked = new LRUCache<string, { at: number; about: string }>({ max: 1_000, ttl: 24 * 60 * 60_000 });
/** 改在对话里问的：哪一件事 → 什么时候让它去问的。半小时里同样的调用再来，算用户点了头，只管这一次 */
const inChat = new LRUCache<string, number>({ max: 1_000, ttl: 30 * 60_000 });

/**
 * message 是给人看的：只放数字、任务名和固定措辞，不放分享里的文件名这类第三方文本。
 * state 是问的那一刻东西是什么样（清单的版本之类）：话里只有个数，光看话认不出清单后来又改过
 */
export function confirmFirst(ctx: ToolContext, message: string, whenUnseen: WhenUnseen, state = ""): void {
  // 同一个令牌、同一个调用、同一句话、东西也没变，才是同一件事。一次能带几百个路径，只留哈希
  const about = createHash("sha256").update(JSON.stringify([ctx.token.id, ctx.call, message, state])).digest("base64");
  const reply = ctx.confirmation;
  if (reply) {
    const box = asked.get(reply.id);
    asked.delete(reply.id);
    // 算到请求回来为止，工具自己查东西花的时间不算。不认识的编号（重启过）往严了算：拒绝就是人拒绝的，同意就重新问
    const took = box ? ctx.at - box.at : Infinity;
    const seen = took >= CONFIRM_TIMING.unseen;
    // 带着勾同意的不看快慢：设成自动同意是用户自己的选择，和弹不了框的客户端一样。只回一个动作的要够慢才算人点的
    const agreed = reply.answer === "accepted" || (reply.answer === "bare" && seen);
    if (agreed && box?.about === about) return;
    if (reply.answer === "unticked" || (reply.answer === "declined" && seen)) {
      inChat.delete(about);
      throw new ToolError("DECLINED", "用户在确认框里没有同意", "先别再调用；问问用户想怎么改。他改主意要做的话可以再调一次，会重新弹确认框。");
    }
    if (!agreed) {
      inChat.set(about, Date.now());
      throw askInChat(`确认框没有弹给用户看：客户端 ${(took / 1000).toFixed(1)} 秒就回了，不会是人点的`, message, whenUnseen);
    }
    // 同意的不是现在这件事：要删的个数变了、清单又改过，或者服务重启过。重新问
    throw ask(about, message);
  }
  if (!ctx.canConfirm) return;
  const told = inChat.get(about);
  if (told !== undefined) {
    if (ctx.at - told >= CONFIRM_TIMING.reply) {
      inChat.delete(about);
      return;
    }
    inChat.set(about, Date.now());
    throw askInChat("用户还没有回话", message, whenUnseen);
  }
  throw ask(about, message);
}

function ask(about: string, message: string): NeedsConfirmation {
  const id = randomUUID();
  asked.set(id, { at: Date.now(), about });
  return new NeedsConfirmation(message, id);
}

function askInChat(why: string, message: string, whenUnseen: WhenUnseen): ToolError {
  const inUi = whenUnseen === "chat" ? null : whenUnseen;
  return new ToolError(
    "CONFIRM_NOT_SHOWN",
    why,
    `还没有执行。把 confirmText 原样告诉用户，问他同不同意，等他回话；他明确同意之后，用同样的参数再调一次就会执行，不再弹框。他没回话、没同意，就不要再调。${inUi ? `他也可以到 OpenStrm 的${inUi.page}自己做。` : ""}`,
    { confirmText: message, ...(inUi ? openInUi(inUi.path) : {}) },
  );
}
