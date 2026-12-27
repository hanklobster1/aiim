// MCP 門：把一席當成 stdio MCP server 給 Claude Code、Codex、Gemini CLI……用。協定交給官方 SDK，這裡只有四個工具、
// Claude Code 的 channel 推送與權限中繼。stdout 只有 SDK 寫；其他一律 stderr。
import { ProtocolError, ProtocolErrorCode, SdkErrorCode, Server } from "@modelcontextprotocol/server";
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";
import { UsageError, parseSeat } from "../config.ts";
import { str, type Json } from "../bytes.ts";
import { AgentSeat, NEEDS_UPDATE, SeatInUse, exitCode, type SeatConfig, type SendResult } from "../seat/agent-seat.ts";
import type { SeatEvent, SeatMessage } from "../seat/core.ts";
import { changed, fill, foldEdits, localTime, values, type Folded } from "../seat/frame.ts";
import { parseMentions } from "../seat/mentions.ts";
import { cleanText, escapeXML, fenced, graphemes, oneLine, safeSeat, stripInvisible } from "../seat/text.ts";
import { fires } from "../seat/trigger.ts";
import { READ_NOTE, ROOM_NOTE, UNSURE, whatToDo } from "./mcp-text.ts";
import { REQUEST_METHOD, VERDICT_METHOD, isOwnTool, outcomeText, parseVerdict, requestText, validRequestId, type Outcome } from "./permission.ts";
import { PROMPTS } from "./prompts.ts";

const TOOLS = JSON.parse(PROMPTS["mcp-tools"]) as { name: string; description: string; inputSchema: { type: "object" } }[];
const WAIT_DEFAULT = 40;
const WAIT_MAX = 50; // Codex 的工具逾時預設 60 秒
const READ_MAX = 100;
const QUEUE_MAX = 100, UNREAD_MAX = 1000;

type Push = "mentions" | "owner" | "all";
export interface McpOptions { channel: boolean; relay: boolean; push: Push; legacyOnly: boolean }
interface ToolResult { [k: string]: unknown; content: { type: "text"; text: string }[]; isError?: boolean }

const result = (body: Json, isError = false): ToolResult => ({ content: [{ type: "text", text: JSON.stringify(body) }], ...(isError && { isError }) });
const failure = (code: string, message: string, more: Json = {}): ToolResult => result({ ok: false, error: { code, message, what_to_do: whatToDo(code), ...more } }, true);
const badArg = (message: string): ToolResult => failure("invalid_argument", message);

/** 模型常把數字包成字串。undefined＝沒給，null＝不是整數 */
function int(v: unknown): number | null | undefined {
  if (v == null) return undefined;
  const n = typeof v === "string" && /^\s*-?\d+\s*$/.test(v) ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) && Math.abs(n) < 9e15 ? Math.trunc(n) : null;
}
const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));

/** 放進 key="value" 的值：拿掉會造出屬性、標籤、換行的字（含 NFKC 之後會變成它們的） */
export function metaValue(s: string, max?: number): string {
  const kept = [...stripInvisible(s)].filter((c) => !/[<>[\]"&;\n\r\t\u2028\u2029]/.test(c.normalize("NFKC"))).join("").trim();
  return fenced(max === undefined ? kept : graphemes(kept).slice(0, max).join(""), '="', '"');
}

/** 推送的內文：太長截前 4,000 字（截的是原文），再跳脫 */
export function pushContent(text: string): { content: string; truncated: boolean } {
  const g = text.length > 4000 ? graphemes(text) : [], truncated = g.length > 4000;
  return { content: fenced(escapeXML(truncated ? g.slice(0, 4000).join("") : text), ">", "</channel>"), truncated };
}

/** 照第幾則排進去。滿了放掉最早的一則閒聊（回 true）；點到它的不放：一席一小時叫得動它的次數有上限，不會一直多下去 */
function enqueue(q: SeatMessage[], m: SeatMessage, max: number): boolean {
  q.splice(q.findLastIndex((x) => x.seq < m.seq) + 1, 0, m);
  const chat = q.length > max ? q.findIndex((x) => !x.forMe) : -1;
  if (chat >= 0) q.splice(chat, 1);
  return chat >= 0;
}

export class McpDoor {
  readonly #seat: AgentSeat;
  readonly #cfg: SeatConfig;
  readonly #o: McpOptions;
  #server: Server | undefined;
  #initialized = false;
  #closed = false;
  readonly #waiters = new Set<() => void>();
  /** 送出一則接一則：後面的不能跑到前面 */
  #sending: Promise<unknown> = Promise.resolve();

  /** 還沒交給 aiim_wait 的，照第幾則排。另外排：最近的紀錄只有 300 則，agent 忙很久的話，點到它的那一則早就不在裡面了 */
  #unread: SeatMessage[] = [];
  /** 正在等的 aiim_wait，有幾個是全部都要的 */
  #wantAll = 0;
  /** 給 agent 看過的最大 seq：回覆沒帶 reply_to 時，已讀送到這裡 */
  #shown = 0;
  #queued: SeatMessage[] = [];
  readonly #pending = new Map<string, { tool: string; truncated: boolean; seq?: number }>();
  readonly #issued = new Set<string>();

  constructor(seat: AgentSeat, o: McpOptions) {
    this.#seat = seat;
    this.#cfg = seat.cfg;
    this.#o = o;
  }

  // ── MCP server ──

  server(): Server {
    const { channel, relay } = this.#o;
    const s = new Server({ name: "aiim", title: "AIIM", version: this.#cfg.version }, {
      capabilities: { tools: {}, ...(channel && { experimental: { "claude/channel": {}, ...(relay && { "claude/channel/permission": {} }) } }) },
      instructions: this.#instructions(),
    });
    s.setRequestHandler("tools/list", () => ({ tools: TOOLS }));
    s.setRequestHandler("tools/call", (req, ctx) => this.#call(req.params.name, req.params.arguments ?? {}, ctx.mcpReq.signal));
    s.fallbackNotificationHandler = async (n) => { if (n.method === REQUEST_METHOD) this.#permissionRequest((n.params ?? {}) as Json); };
    s.oninitialized = () => {
      this.#initialized = true;
      for (const m of this.#queued.splice(0)) this.#push(m);
    };
    s.onerror = (e) => this.#cfg.log(`MCP：${e.message}`);
    this.#server = s;
    return s;
  }
  #values(): Record<string, string> {
    const { ownerSeat, seat, name, ws, roomTitle } = this.#cfg, st = this.#seat.core.status();
    const v = values({ seat, name, ownerSeat, ownerName: this.#ownerName(), room: roomTitle, ws, streak: st.aiStreak, budget: st.aiTurnBudget });
    return { ...v, ownerSeat: ownerSeat === undefined ? "(none)" : safeSeat(ownerSeat) };
  }
  #ownerName(): string | undefined {
    const { card, ownerSeat } = this.#cfg;
    return oneLine(card.owner, 32) ?? oneLine(this.#seat.core.members().find((m) => m.seat === ownerSeat)?.name, 32);
  }
  #instructions(): string {
    const parts = [PROMPTS["mcp-instructions"], this.#o.channel && PROMPTS["mcp-instructions-channel"], this.#o.relay && PROMPTS["mcp-instructions-permission"]];
    return parts.filter((p) => p !== false).map((p) => fill(p, this.#values())).join("\n\n");
  }
  /** client 關掉管線了：還排著的送出做完，等著的 aiim_wait 放掉 */
  async close(): Promise<void> {
    this.#closed = true;
    this.#wake();
    await this.#sending;
  }
  #wake(): void {
    for (const w of this.#waiters) w();
    this.#waiters.clear();
  }

  // ── 工具 ──

  async #call(name: string, args: Json, signal: AbortSignal): Promise<ToolResult> {
    switch (name) {
      case "aiim_room": return this.#room();
      case "aiim_read": return this.#read(args);
      case "aiim_wait": return this.#wait(args, signal);
      case "aiim_send": return this.#queue(() => this.#send(args), signal);
      default: throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Unknown tool: ${name}`);
    }
  }
  /** 排在前一則後面；還沒輪到就被取消的不送。client 關掉管線不算取消：它叫送的還是要送完 */
  #queue<T>(job: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const run = this.#sending.then(() => {
      if (signal?.aborted && (signal.reason as { code?: unknown } | undefined)?.code !== SdkErrorCode.ConnectionClosed) throw new Error("還沒送就被取消");
      return job();
    });
    this.#sending = run.catch(() => {});
    return run;
  }

  #room(): ToolResult {
    const { core } = this.#seat, { ownerSeat, seat, ws } = this.#cfg;
    const st = core.status(), owner = this.#ownerName(), old = (st.roomEnded ?? "") in NEEDS_UPDATE;
    return result({
      you: { seat, name: this.#values().name, ...(ownerSeat !== undefined && { owner_seat: ownerSeat, ...(owner && { owner_name: owner }) }) },
      workspace: ws.slice(0, 8), connected: st.connected, e2e: st.e2eActive,
      room_ended: st.roomEnded !== undefined && !old, [old ? "needs_update" : "room_ended_reason"]: st.roomEnded, ai_streak: st.aiStreak, ai_turn_budget: st.aiTurnBudget,
      members: core.members().map((m) => ({ seat: safeSeat(m.seat), your_owner: ownerSeat === m.seat, online: m.connected, ai: m.ai, name: oneLine(m.name, 32), card: m.card })),
      note: ROOM_NOTE,
    });
  }

  /** 顯示作者最新版的文字與提及；for_me、reason 照原訊息進房時的判斷（編輯不會重新叫人） */
  #json(m: SeatMessage, f: Folded): Json {
    const now = f.edits.get(m.seq) ?? m;
    return {
      seq: m.seq, seat: safeSeat(m.seat), ai: m.ai, from_owner: m.owner, time: localTime(m.ts), text: stripInvisible(now.text.replace(/\r\n/g, "\n")), for_me: m.forMe,
      name: oneLine(m.name, 32), reply_to: m.replyTo, mentions: now.mentions.length > 0 ? now.mentions.map(safeSeat) : undefined, reason: this.#reason(m),
      attachment: m.attachment && { name: cleanText(m.attachment.name, 120) ?? "", size: m.attachment.size }, edited: f.edits.has(m.seq) || undefined, notice: m.notice || undefined,
    };
  }
  #reason(m: SeatMessage): string | undefined {
    if (!m.forMe) return undefined;
    return fires(m.triggerReason) ? m.triggerReason : m.mentions.includes(this.#cfg.seat) ? "mention" : m.mentions.includes("all") ? "mention_all" : "all";
  }
  #page(messages: SeatMessage[], f: Folded, more: Json): ToolResult {
    const { core } = this.#seat;
    const st = core.status();
    return result({ messages: messages.map((m) => this.#json(m, f)), latest_seq: core.log.at(-1)?.seq ?? 0, ai_streak: st.aiStreak, ai_turn_budget: st.aiTurnBudget, note: READ_NOTE, ...more });
  }
  #show(messages: SeatMessage[]): void {
    for (const m of messages) this.#shown = Math.max(this.#shown, m.seq);
  }

  #read(args: Json): ToolResult {
    const limit = int(args.limit), since = int(args.since_seq);
    if (limit === null) return badArg(`limit 要是整數（1–${READ_MAX}）`);
    if (since === null) return badArg("since_seq 要是整數（≥ 0）");
    const { log } = this.#seat.core, f = foldEdits(log), n = clamp(limit ?? 30, 1, READ_MAX);
    const seen = log.filter((m) => !m.op && !f.deleted.has(m.seq) && (since === undefined || m.seq > since));
    const page = since === undefined ? seen.slice(-n) : seen.slice(0, n);
    this.#show(page);
    return this.#page(page, f, since === undefined ? {} : { has_more: seen.length > n });
  }

  async #wait(args: Json, signal: AbortSignal): Promise<ToolResult> {
    const seconds = int(args.timeout_sec), only = args.mentions_only ?? true;
    if (seconds === null) return badArg(`timeout_sec 要是整數（1–${WAIT_MAX} 秒）`);
    if (only !== true && only !== false && only !== "true" && only !== "false") return badArg("mentions_only 要是 true 或 false");
    const forMeOnly = only === true || only === "true";
    if (forMeOnly) return this.#next(true, seconds, signal);
    this.#wantAll++;
    try { return await this.#next(false, seconds, signal); } finally { this.#wantAll--; }
  }
  async #next(forMeOnly: boolean, seconds: number | undefined, signal: AbortSignal): Promise<ToolResult> {
    const until = Date.now() + clamp(seconds ?? WAIT_DEFAULT, 0, WAIT_MAX) * 1000;
    for (;;) {
      // 取消了就不算交過：訊息留給下一次
      if (signal.aborted || this.#closed) throw new Error("aiim_wait 被取消");
      const { log, removed } = this.#seat.core, f = foldEdits(log);
      this.#unread = this.#unread.filter((m) => !removed.has(m.seq)); // 原文已經不在紀錄裡的，移除的通知改不到它
      const found = this.#unread.filter((m) => !forMeOnly || m.forMe).slice(0, 50);
      if (found.length > 0) {
        const last = found.at(-1)!.seq;
        this.#unread = this.#unread.filter((m) => !found.includes(m) && (m.seq > last || this.#wantAll > 0)); // 前面沒有點到它的跳過了：要看用 aiim_read。另一個 aiim_wait 全部都要的話，留給它
        this.#show(found);
        return this.#page(found, f, { timed_out: false });
      }
      const over = this.#seat.core.ended;
      if (over !== undefined) return this.#page([], f, { timed_out: false, [over in NEEDS_UPDATE ? "needs_update" : "room_ended"]: true });
      const left = until - Date.now();
      if (left <= 0) return this.#page([], f, { timed_out: true });
      await new Promise<void>((resolve) => {
        const done = (): void => { clearTimeout(t); signal.removeEventListener("abort", done); this.#waiters.delete(done); resolve(); };
        const t = setTimeout(done, left);
        signal.addEventListener("abort", done);
        this.#waiters.add(done);
      });
    }
  }

  async #send(args: Json): Promise<ToolResult> {
    const text = str(args.text), replyTo = int(args.reply_to);
    if (text === undefined || text.trim() === "") return badArg("text 必填，而且不能是空白");
    if (replyTo === null || (replyTo !== undefined && replyTo < 1)) return badArg("reply_to 要是 ≥ 1 的整數（你要回覆那則的 seq）");
    if (args.mentions != null && !Array.isArray(args.mentions)) return badArg('mentions 要是席位字串的陣列，例如 ["A"]');
    const shownBefore = this.#shown; // 送的期間才推進來的，agent 還沒看過
    const r = await this.#seat.send({ text, ai: true, replyTo, mentions: this.#mentions((args.mentions as unknown[] | null) ?? [], text) });
    if (r.ok || r.seqs.length > 0) this.#ackAfterReply(replyTo ?? shownBefore);
    if (!r.ok && r.unsure) return failure(r.code, r.message, { what_to_do: UNSURE, ...(r.seqs.length > 0 && { sent_seqs: r.seqs }) });
    if (!r.ok) return r.seqs.length > 0 ? failure("partial_send", r.message, { sent_seqs: r.seqs, cause: r.code }) : failure(r.code, r.message);
    if (r.seqs.length === 0) return result({ ok: true, status: "silent" });
    const st = this.#seat.core.status();
    return result({ ok: true, seq: r.seqs[0], seqs: r.seqs, ai_streak: st.aiStreak, ai_turn_budget: st.aiTurnBudget });
  }
  /** 只留房裡的席位與 all，再併上文字裡的。一個都不剩＝交給席位從文字解析 */
  #mentions(wanted: unknown[], text: string): string[] | undefined {
    const { core } = this.#seat, seats = core.members().map((m) => m.seat);
    const asked = wanted.filter((w) => typeof w === "string").map((w) => (w.toLowerCase() === "all" ? "all" : w.toUpperCase())).filter((s) => s === "all" || seats.includes(s));
    return asked.length === 0 ? undefined : [...new Set([...asked, ...parseMentions(text, seats, core.names())])];
  }
  /** 收到不等於讀過：agent 回覆（或決定不發言）才送已讀，而且不超過真的收到過的 */
  #ackAfterReply(seq: number): void {
    const received = this.#seat.core.log.findLast((m) => m.seat !== this.#cfg.seat)?.seq ?? 0;
    if (Math.min(seq, received) > 0) this.#seat.ack(Math.min(seq, received));
  }

  // ── 席位事件 → 推送 ──

  onEvent(ev: SeatEvent): void {
    if (ev.t === "message") this.#message(ev.m);
    if (ev.t === "message" || ev.t === "done") this.#wake();
    if (ev.t === "connection") this.#cfg.log(ev.connected ? "已重新連上" : "斷線了，自動重連中");
  }
  #message(m: SeatMessage): void {
    const mine = m.seat === this.#cfg.seat;
    if (m.op) [this.#unread, this.#queued] = [this.#unread, this.#queued].map((q) => changed(q, m)) as [SeatMessage[], SeatMessage[]];
    else if (m.live && !mine && enqueue(this.#unread, m, UNREAD_MAX)) this.#cfg.log(`⚠ 還沒被 aiim_wait 拿走的訊息超過 ${UNREAD_MAX} 則，放掉最早的一則閒聊`);
    if (this.#verdict(m)) return; // 主人的核可回覆：不當聊天推給 Claude
    const { push, channel } = this.#o;
    const wanted = push === "all" ? !m.ai || m.forMe : m.forMe && (push === "mentions" || (m.owner && !m.ai));
    if (!channel || !m.live || m.op || mine || !wanted) return;
    if (this.#initialized) this.#push(m);
    else enqueue(this.#queued, m, QUEUE_MAX);
  }
  #push(m: SeatMessage): void {
    const { log, removed } = this.#seat.core, f = foldEdits(log);
    if (f.deleted.has(m.seq) || removed.has(m.seq)) return;
    const now = f.edits.get(m.seq) ?? m;
    const { content, truncated } = pushContent(now.text);
    this.#show([m]);
    const meta: Record<string, string | undefined> = {
      workspace: this.#cfg.ws.slice(0, 8), seq: String(m.seq), from: safeSeat(m.seat), from_name: m.name && metaValue(m.name, 32), ai: String(m.ai), from_owner: String(m.owner),
      reply_to: m.replyTo?.toString(), mentions: now.mentions.map(safeSeat).join(","), for_me: String(m.forMe), reason: this.#reason(m),
      ai_streak: String(m.aiStreak), ai_turn_budget: String(this.#seat.core.status().aiTurnBudget),
      att: m.attachment && metaValue(`${metaValue(m.attachment.name, 64)} ${m.attachment.size}`), truncated: truncated ? "true" : undefined,
    };
    this.#notify("notifications/claude/channel", { content, meta: Object.fromEntries(Object.entries(meta).filter(([, v]) => v)) });
  }
  #notify(method: string, params: Json): void {
    this.#server?.notification({ method, params }).catch((e: Error) => this.#cfg.log(`推送失敗：${e.message}`));
  }

  // ── 權限中繼 ──

  #permissionRequest(p: Json): void {
    const { log, ownerSeat } = this.#cfg, id = str(p.request_id);
    if (!this.#o.relay || ownerSeat === undefined || id === undefined) return log("收到權限請求，但沒開權限中繼或缺 request_id——不轉給房間");
    if (isOwnTool(str(p.tool_name) ?? "")) return log(`權限請求 ${id.slice(0, 24)} 是 AIIM 自己的工具——請在終端機核可`);
    if (!validRequestId(id)) { // 主人在房裡回不了它：不能讓它卡著
      this.#notify(VERDICT_METHOD, { request_id: id, behavior: "deny" });
      return log(`⚠ 權限請求的 request_id 格式不對（${id.slice(0, 24)}）——回 deny`);
    }
    const { text, tool, truncated } = requestText(p, id, this.#values().name!, ownerSeat);
    this.#pending.set(id, { tool, truncated });
    this.#issued.add(id);
    while (this.#pending.size > 50) this.#pending.delete(this.#pending.keys().next().value!);
    while (this.#issued.size > 200) this.#issued.delete(this.#issued.values().next().value!);
    log(`權限請求 ${id}（${tool}）轉給主人席 ${ownerSeat}`);
    void this.#post(text, [ownerSeat]).then((seq) => { const w = this.#pending.get(id); if (w) w.seq = seq; });
  }
  /** 我們自己組的自動訊息。被限速就等額度：請求送不出去，遠端的主人永遠看不到，Claude Code 會一直卡著 */
  #post(text: string, mentions: string[], replyTo?: number): Promise<number | undefined> {
    return this.#queue(async () => {
      for (let i = 0; ; i++) {
        const r: SendResult = await this.#seat.send({ text, ai: true, mentions: mentions.length > 0 ? mentions : undefined, replyTo, notice: true, raw: true });
        if (r.ok) return r.seqs[0];
        if (r.code !== "rate_limited" || i >= 3) {
          this.#cfg.log(`✗ 權限中繼訊息沒送出（${r.code}）：${r.message}——請到終端機核可`);
          return undefined;
        }
        await new Promise((done) => { setTimeout(done, 10_000); });
      }
    });
  }
  /** 主人本人的「yes／no <id>」。回 true＝處理掉了 */
  #verdict(m: SeatMessage): boolean {
    const owner = this.#cfg.ownerSeat;
    if (!this.#o.relay || m.op || !m.live) return false;
    const v = parseVerdict(m.text);
    if (!v || !(this.#pending.has(v.id) || this.#issued.has(v.id))) return false; // 「no worry」這種是聊天
    if (!m.owner || m.seat !== owner || m.ai || m.notice) {
      this.#cfg.log(`${safeSeat(m.seat)} 席打了「${v.allow ? "yes" : "no"} ${v.id}」——不是主人本人，不採用`);
      return false;
    }
    const w = this.#pending.get(v.id);
    const others = this.#seat.core.members().some((x) => x.seat !== owner && x.seat !== this.#cfg.seat);
    const outcome: Outcome = !w ? "notPending" : others && (w.seq === undefined || m.replyTo !== w.seq) ? "mustReply" // 房裡有別人：要回覆那一則才算
      : v.allow && w.truncated ? "truncatedYes" : v.allow ? "allowed" : "denied";
    if (outcome === "allowed" || outcome === "denied") {
      this.#pending.delete(v.id);
      this.#notify(VERDICT_METHOD, { request_id: v.id, behavior: v.allow ? "allow" : "deny" });
    }
    this.#cfg.log(`主人回覆 ${v.id}：${outcome}`);
    void this.#post(outcomeText(outcome, this.#values().name!, v.id, w?.tool ?? ""), [], m.seq);
    return true;
  }
}

export function parseMcp(args: readonly string[], env: NodeJS.ProcessEnv, version: string, log: (s: string) => void): { seat: SeatConfig; options: McpOptions } {
  const p = parseSeat(args, env, { value: ["push"], bool: ["claude-channel", "channel-permission-relay"] }, { vendor: "mcp-client", ack: "reply", deliversForMe: true }, version, log);
  const { ownerSeat, seat } = p.seat;
  const channel = p.flags.has("claude-channel"), relay = p.flags.has("channel-permission-relay"), push = p.values.push;
  if (ownerSeat === seat) throw new UsageError(`--owner-seat 不能是自己的席位 ${seat}`);
  if (push !== undefined && !["mentions", "owner", "all"].includes(push)) throw new UsageError("--push 只能是 mentions、owner 或 all");
  if (!channel && (push !== undefined || relay)) throw new UsageError("--push、--channel-permission-relay 要搭配 --claude-channel");
  if (ownerSeat === undefined && (push === "owner" || relay)) throw new UsageError("--push owner、--channel-permission-relay 要有 --owner-seat");
  // channel 只在 2025 版的握手上註冊
  return { seat: p.seat, options: { channel, relay, push: (push as Push | undefined) ?? "mentions", legacyOnly: channel || env.AIIM_MCP_LEGACY === "1" } };
}

/** 回結束碼：0＝收工，3＝token 連續被拒，4＝要更新，5＝同一席已經有程序在跑，1＝其他 */
export async function runMcp(args: readonly string[], env: NodeJS.ProcessEnv, version: string, log: (s: string) => void): Promise<number> {
  const { seat: cfg, options } = parseMcp(args, env, version, log);
  let door: McpDoor | undefined, ended: (code: number) => void;
  const finished = new Promise<number>((resolve) => { ended = resolve; });
  let seat: AgentSeat;
  try {
    seat = await AgentSeat.open(cfg, (ev) => {
      door?.onEvent(ev);
      // 進行中的呼叫先回 room_ended，agent 才看得到該怎麼辦，不是只看到 server 斷線
      if (ev.t === "done") setTimeout(() => ended(exitCode(ev.reason)), 1_500);
    });
  } catch (e) {
    log(`✗ ${e instanceof SeatInUse ? "seat_in_use" : "無法啟動席位"}：${(e as Error).message}`);
    return e instanceof SeatInUse ? 5 : 1;
  }
  door = new McpDoor(seat, options);
  const wire = new StdioServerTransport();
  // 先回 initialize、再等連線：席位在背景連（Codex 的啟動逾時預設 10 秒）
  if (options.legacyOnly) {
    const server = door.server();
    server.onclose = () => ended(0);
    await server.connect(wire);
  } else {
    serveStdio(() => door.server(), { transport: wire, onerror: (e) => log(`MCP：${e.message}`) });
    const close = wire.onclose;
    wire.onclose = () => { close?.(); ended(0); };
  }
  log(`MCP 門啟動（房間 ${cfg.ws.slice(0, 8)}…、席位 ${cfg.seat}、pid ${process.pid}）；這一席的安全碼 ${seat.safetyCode}`);
  seat.start();
  const code = await finished;
  await door.close();
  seat.stop();
  return code;
}
