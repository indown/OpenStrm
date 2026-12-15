/**
 * 假 Telegram：测试和 lab 共用。起一个本地 HTTP 服务装成 Bot API，后端用 TELEGRAM_API_BASE 指过来；
 * 另一头像人一样发话、点按钮，看机器人回了什么。
 *
 * 按真接口的规矩把关（checkMessage）：不合的照样回 400，真机上就是整条消息发不出去，这里还记进 rejected。
 * 机器人是一条更新处理完才取下一条的，所以 say / tap 等到它来取下一条，就是处理完了。
 *
 * 同一个端口上还有 /lab/say、/lab/tap、/lab/messages：给另一个进程用（scripts/lab.mjs telegram）。
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { BotCommand, InlineKeyboard, TelegramUpdate } from "../services/telegram/bot.js";

/* ------------------------------- 规矩 ------------------------------- */

const TAGS = new Set(["b", "strong", "i", "em", "u", "ins", "s", "strike", "del", "code", "pre", "a", "blockquote", "tg-spoiler"]);
const ENTITY = /&(?:lt|gt|amp|quot|#\d+|#x[\da-f]+);/gi;

/** 去掉标签、实体还原成字：人看到的样子。标签不认识、没闭合、光秃秃的 < 是 null */
export function visibleText(html: string): string | null {
  const open: string[] = [];
  let text = "";
  for (let i = 0; i < html.length; ) {
    if (html[i] !== "<") {
      text += html[i++];
      continue;
    }
    const m = /^<(\/?)([a-z-]+)(?:\s[^>]*)?>/i.exec(html.slice(i));
    if (!m || !TAGS.has(m[2].toLowerCase())) return null;
    if (!m[1]) open.push(m[2].toLowerCase());
    else if (open.pop() !== m[2].toLowerCase()) return null;
    i += m[0].length;
  }
  if (open.length > 0) return null;
  const NAMED: Record<string, string> = { "&lt;": "<", "&gt;": ">", "&amp;": "&", "&quot;": '"' };
  return text.replace(ENTITY, (e) => NAMED[e.toLowerCase()] ?? String.fromCodePoint(/^&#x/i.test(e) ? parseInt(e.slice(3), 16) : parseInt(e.slice(2), 10)));
}

/** 这条消息真接口收不收；不收的给原因（说法照 Bot API 的） */
export function checkMessage(html: string, buttons: InlineKeyboard = []): string | null {
  const text = visibleText(html);
  if (text === null) return "Bad Request: can't parse entities";
  if (!text.trim()) return "Bad Request: message text is empty";
  if (text.length > 4096) return "Bad Request: message is too long";
  if (buttons.flat().length > 100) return "Bad Request: reply markup is too long";
  for (const row of buttons) {
    if (row.length > 8) return "Bad Request: too many buttons in a row";
    for (const b of row) {
      if (!b.text.trim()) return "Bad Request: text buttons are unallowed in the inline keyboard";
      const bytes = Buffer.byteLength(b.callback_data ?? "");
      if (bytes < 1 || bytes > 64) return "Bad Request: BUTTON_DATA_INVALID";
    }
  }
  return null;
}

/* ------------------------------- 服务 ------------------------------- */

export interface ChatMessage {
  id: number;
  chatId: string;
  from: "bot" | "user";
  text: string;
  buttons: InlineKeyboard;
  /** 第几次变动时发出 / 改成现在这样的：比大小就知道谁新 */
  rev: number;
}

export interface Speaker {
  /** 谁在说；默认 42 */
  user?: number;
  /** 在哪个聊天；不给就是和机器人的私聊 */
  chat?: number;
}

export interface CallbackAnswer {
  text: string;
  alert: boolean;
}

export class FakeTelegram {
  url = "";
  readonly messages: ChatMessage[] = [];
  /** 机器人发来、这里不收的 */
  readonly rejected: Array<{ method: string; reason: string; text: string }> = [];
  commands: BotCommand[] = [];
  rev = 0;

  private nextId = 1;
  private nextUpdate = 1;
  private queue: TelegramUpdate[] = [];
  private readonly waiting = new Map<number, () => void>();
  private readonly answers = new Map<string, CallbackAnswer>();
  private polling: { offset: number; reply: (status: number, body: unknown) => void } | null = null;
  private readonly server = http.createServer((req, res) => void this.handle(req, res));

  async start(port = 0): Promise<this> {
    await new Promise<void>((resolve, reject) => this.server.once("error", reject).listen(port, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /* ---- 人这一头 ---- */

  /** 说一句，等机器人处理完 */
  async say(text: string, who: Speaker = {}): Promise<void> {
    const { user, chat, chatId } = this.seat(who);
    const id = this.nextId++;
    this.messages.push({ id, chatId, from: "user", text, buttons: [], rev: ++this.rev });
    await this.deliver({ message: { message_id: id, from: user, chat, date: Math.floor(Date.now() / 1000), text } });
  }

  /** 点一个按钮（字里带着 label 的，最近发出 / 改过的那条消息优先），等机器人处理完。回机器人给的提示 */
  async tap(label: string, who: Speaker = {}): Promise<CallbackAnswer | null> {
    const { user, chat, chatId } = this.seat(who);
    const found = this.messages
      .filter((m) => m.chatId === chatId && m.from === "bot")
      .sort((a, b) => b.rev - a.rev)
      .flatMap((m) => m.buttons.flat().map((button) => ({ m, button })));
    // 整个对上的先要：「1」不该点到「第 1 季」上
    const hit = found.find((x) => x.button.text === label) ?? found.find((x) => x.button.text.includes(label));
    if (!hit) throw new Error(`没有「${label}」这个按钮。现在有：${[...new Set(found.map((x) => x.button.text))].slice(0, 40).join(" | ") || "一个都没有"}`);
    return this.press(hit.button.callback_data, hit.m.id, { user, chat });
  }

  /** 按回调数据点：旧消息上的按钮、别人伪造的 */
  async press(data: string, messageId: number, who: { user: { id: number; is_bot: boolean; first_name: string }; chat: { id: number; type: string } }): Promise<CallbackAnswer | null> {
    const id = `q${this.nextUpdate}`;
    await this.deliver({ callback_query: { id, from: who.user, message: { message_id: messageId, chat: who.chat, date: 0 }, data } });
    const answer = this.answers.get(id) ?? null;
    this.answers.delete(id);
    return answer;
  }

  /** 某个聊天里最近的一条机器人消息 */
  last(who: Speaker = {}): ChatMessage {
    const { chatId } = this.seat(who);
    const m = this.messages.filter((x) => x.chatId === chatId && x.from === "bot").sort((a, b) => b.rev - a.rev)[0];
    if (!m) throw new Error("机器人还没说过话");
    return m;
  }

  private seat({ user = 42, chat }: Speaker) {
    const id = chat ?? user;
    return { user: { id: user, is_bot: false, first_name: `u${user}` }, chat: { id, type: id < 0 ? "supergroup" : "private" }, chatId: String(id) };
  }

  private async deliver(update: Omit<TelegramUpdate, "update_id">): Promise<void> {
    const id = this.nextUpdate++;
    this.queue.push({ update_id: id, ...update });
    const done = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("等了一分钟，机器人还没处理完（轮询开着吗？）")), 60_000);
      this.waiting.set(id, () => (clearTimeout(timer), resolve()));
    });
    this.flush();
    await done;
  }

  /* ---- 机器人这一头 ---- */

  private flush(): void {
    if (!this.polling || this.queue.length === 0) return;
    const { reply } = this.polling;
    this.polling = null;
    reply(200, { ok: true, result: this.queue });
  }

  private poll(params: URLSearchParams, res: http.ServerResponse, reply: (status: number, body: unknown) => void): void {
    this.polling?.reply(409, { ok: false, error_code: 409, description: "Conflict: terminated by other getUpdates request" });
    const offset = Number(params.get("offset") ?? 0);
    // 带着 offset 来取：前面的都处理完了
    this.queue = this.queue.filter((u) => u.update_id >= offset);
    for (const [id, resolve] of this.waiting) {
      if (id >= offset) continue;
      this.waiting.delete(id);
      resolve();
    }
    const mine = { offset, reply };
    this.polling = mine;
    const release = () => {
      if (this.polling === mine) this.polling = null;
    };
    const timer = setTimeout(() => {
      if (this.polling !== mine) return;
      release();
      reply(200, { ok: true, result: [] });
    }, Number(params.get("timeout") ?? 0) * 1000);
    res.on("close", () => {
      clearTimeout(timer);
      release();
    });
    this.flush();
  }

  /** 从另一个进程里发话、点按钮、看消息 */
  private async control(action: string, body: Record<string, unknown>): Promise<unknown> {
    const since = this.rev;
    let answer: CallbackAnswer | null = null;
    if (action === "say") await this.say(String(body.text));
    if (action === "tap") answer = await this.tap(String(body.text));
    return { answer, since, messages: this.messages.map((m) => ({ ...m, text: m.from === "bot" ? (visibleText(m.text) ?? m.text) : m.text })), rejected: this.rejected };
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://x");
    const reply = (status: number, body: unknown) => {
      if (res.writableEnded) return;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
    const method = url.pathname.split("/").pop() ?? "";
    if (url.pathname.startsWith("/lab/")) return this.control(method, body).then((r) => reply(200, r), (err: Error) => reply(400, { message: err.message }));
    if (method === "getUpdates") return this.poll(url.searchParams, res, reply);
    const ok = (result: unknown) => reply(200, { ok: true, result });
    const bad = (reason: string) => {
      this.rejected.push({ method, reason, text: String(body.text ?? "") });
      reply(400, { ok: false, error_code: 400, description: reason });
    };
    switch (method) {
      case "getMe":
        return ok({ id: 1, is_bot: true, first_name: "lab", username: "openstrm_lab_bot" });
      case "setMyCommands":
        this.commands = body.commands as BotCommand[];
        return ok(true);
      case "sendMessage":
      case "editMessageText": {
        const text = String(body.text ?? "");
        const buttons = ((body.reply_markup as { inline_keyboard?: InlineKeyboard } | undefined)?.inline_keyboard ?? []) as InlineKeyboard;
        const problem = checkMessage(text, buttons);
        if (problem) return bad(problem);
        if (method === "sendMessage") {
          const message: ChatMessage = { id: this.nextId++, chatId: String(body.chat_id), from: "bot", text, buttons, rev: ++this.rev };
          this.messages.push(message);
          return ok({ message_id: message.id });
        }
        const message = this.messages.find((m) => m.id === body.message_id && m.chatId === String(body.chat_id) && m.from === "bot");
        if (!message) return bad("Bad Request: message to edit not found");
        if (message.text === text && JSON.stringify(message.buttons) === JSON.stringify(buttons)) {
          // 连点两下会有，不是机器人的错：不记
          return reply(400, { ok: false, error_code: 400, description: "Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message" });
        }
        Object.assign(message, { text, buttons, rev: ++this.rev });
        return ok({ message_id: message.id });
      }
      case "answerCallbackQuery": {
        const text = String(body.text ?? "");
        if (text.length > 200) return bad("Bad Request: MESSAGE_TOO_LONG");
        const id = String(body.callback_query_id);
        // 一次点击只有头一个回应算数
        if (!this.answers.has(id)) this.answers.set(id, { text, alert: body.show_alert === true });
        return ok(true);
      }
      default:
        return ok(true);
    }
  }
}
