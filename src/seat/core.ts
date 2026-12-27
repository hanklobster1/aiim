// 席位的規則（對照 AgentSeatCore.swift）：吃連線事件，決定每則訊息是不是新的、要不要叫醒 agent、AI 連續說了幾則、能不能送。不碰網路與檔案。
import type { RoomEvent } from "../room/connection.ts";
import { HOST_SEAT, decodePolicy, kindOf, type RoomPolicy, type WireMessage } from "../room/body.ts";
import { bySeat, type Member } from "../room/objects.ts";
import type { Answer, SeatState } from "../state/seat-state.ts";
import type { SeatCard } from "./card.ts";
import { addressesLoosely } from "./loose-mention.ts";
import { nameMap, parseMentions } from "./mentions.ts";
import { SHORT, applies, attachmentLabel, pieces, shownText, turnFrame } from "./frame.ts";
import { safeSeat, stripInvisible, trim } from "./text.ts";
import { RateLimiter, TriggerGuard, decide, fires, guardDefaults, type GuardConfig, type Mode } from "./trigger.ts";

export interface SeatMessage {
  seq: number; seat: string; name?: string; ai: boolean; ts: number; text: string; mentions: string[]; replyTo?: number;
  op?: "edit" | "delete"; target?: number; attachment?: { name: string; size: number };
  live: boolean; trigger: boolean; triggerReason: string; aiStreak: number;
  /** 主人本人說的：主人席的真人訊息，而且是認定的那把身分簽的 */
  owner: boolean;
  /** 給本席的：同一套判斷，但不看速率 */
  forMe: boolean;
  /** 記帳用的寬鬆判斷：模型看到的字像不像在叫本席。不影響觸發 */
  maybeForMe: boolean;
  notice: boolean;
  /** 說的人的身分指紋；自己剛送出去的沒有 */
  sigFP?: string;
  /** 門排著的那一份：照第幾則編輯改過了；改之前的那一份 */
  edited?: number; was?: SeatMessage;
  /** 營運者移除的是一則編輯（第幾則）。op 是 delete 的，原文不在紀錄裡了：排著的門照自己那一份退回上一版，不是整則沒了 */
  removedEdit?: number;
}
export interface SeatMember { seat: string; name?: string; card?: SeatCard; connected: boolean; ai: boolean }
/** e2eActive：現在說得了話——在名單上、有這一代的群鑰 */
export interface SeatStatus { seat: string; connected: boolean; e2eActive: boolean; hostFP?: string; aiStreak: number; aiTurnBudget: number; roomEnded?: string; ack?: "manual" }

export type SeatEvent =
  | { t: "ready"; status: SeatStatus; members: SeatMember[] }
  | { t: "connection"; connected: boolean }
  | { t: "e2e"; active: boolean }
  | { t: "message"; m: SeatMessage }
  | { t: "members"; members: SeatMember[] }
  | { t: "presence"; member: string; connected: boolean }
  | { t: "policy"; aiTurnBudget: number }
  | { t: "read"; member: string; seq: number }
  | { t: "typing"; from: string }
  | { t: "memberRemoved"; seat: string }
  | { t: "hostIdentity"; fingerprint: string }
  | { t: "warning" | "error"; code: string; message: string }
  | { t: "done"; reason: string };

export interface CoreConfig {
  seat: string; name?: string; card: SeatCard; ownerSeat?: string; expectHostFP?: string;
  mode: Mode; maxTriggerAge: number; maxRepliesPerMinute: number; guard?: GuardConfig; trustedSeats?: readonly string[];
  /** 手動已讀：已處理位置只靠呼叫端 ack 推進 */
  manualAck: boolean;
  /** 照 forMe 交付的門（MCP）：限速期間被點名的照樣叫醒 agent，也要計入防護 */
  deliversForMe: boolean;
  /** 這一席換過 AI：這則（含）以前是上一位說的，伺服器補送回來也不算它的 */
  joinedAfter?: number;
  revoked: (fp: string) => boolean;
}
export type Gate = "ok" | "ai_turn_budget" | "rate_limited" | "room_ended";
export const GATE_TEXT: Record<Exclude<Gate, "ok">, string> = {
  ai_turn_budget: "房內 AI 連續發言已達上限，要等真人說話才能再發", rate_limited: "本席送出太頻繁，稍後再試", room_ended: "房間已結束",
};

const HISTORY = 300;
/** 跟連線那一層扣得下的一樣多：少記的話，被擠掉的是最前面、還沒處理的那幾則 */
const LATE = 4096;
const SEEN = 8192;
const MAX_REJECTIONS = 5;
const WITHHELD = "（自動告知）剛才有一則訊息我沒有讀：送出的時候，還沒有同意把訊息交給我用的 AI 服務。再說一次，App 會先問你。";
export const SUPERSEDED = "這一席的 token 已被換發，舊 token 已作廢，不再自動重連。請主持人把換發後的新邀請連結給你，再加入一次（自己管設定檔的，把新 token 寫進 tokenFile 再重啟）；沒有人換發過，代表 token 可能已外洩、被別人接手，請主持人確認這一席。";

export class SeatCore {
  readonly cfg: CoreConfig;
  readonly state: SeatState;
  dirty = false;
  connected = false;
  e2eActive = false;
  ended: string | undefined;

  #members: string[] = [];
  /** 主持人最新那一份名單上的席位 */
  #listed: ReadonlySet<string> = new Set();
  readonly #names = new Map<string, string>();
  readonly #cards = new Map<string, SeatCard>();
  readonly #presence = new Map<string, boolean>();
  readonly #aiSeen = new Set<string>();
  #log: SeatMessage[] = [];
  /** 擠出紀錄的是誰說的（不含內文），與作者收回了的那幾則：房裡聊很多之後才問到的，紀錄裡早就沒有了 */
  readonly #pushedOut = new Map<number, SeatMessage>();
  readonly #withdrawn = new Set<number>();
  /** 這台給自己取過名字 */
  #named = false;
  /** 營運者移除的那幾則：門手上還排著的，交出去之前要對一次——原文可能早就不在紀錄裡 */
  readonly removed = new Set<number>();
  #policy: RoomPolicy;
  readonly #limiter: RateLimiter;
  /** 自動告知有自己的小額度：斷路器跳開多半就在回覆額度用光的時候，搶同一個桶就永遠送不出去 */
  readonly #noticeLimiter: RateLimiter;
  readonly #guard: TriggerGuard;
  readonly #seen = new Set<number>();
  #seenFloor = 0;
  /** 還沒交出來的（連線那一邊扣著）：後面隔了再多則，也不能照 #seenFloor 當成看過了 */
  #undelivered = new Set<number>();
  /** 本程序開始時的已處理位置：比它大、又沒交過的就是新訊息 */
  #liveFloor: number | undefined;
  #highest = 0;
  readonly #own = new Set<number>();
  /** 說話的紀錄（seq → 是不是 AI）：連續數照 seq 位置算，晚到的不會算錯 */
  #turns: { seq: number; ai: boolean }[] = [];
  /** 讓給另一台的那一段（不含、含）：它處理過了 */
  #elsewhere: readonly [number, number] = [0, 0];
  #expiredTold = 0;
  readonly #handled = new Set<number>();
  #ready = false;
  #rejections = 0;
  #withheldTold = -Infinity;
  /** 用固定冪等鍵送出過的：同一則重送不再過閘 */
  readonly #sentKeys = new Map<string, string>();
  /** 過過閘、還沒送到的：同一則再試（斷線、還說不了話）不再扣一次速率 */
  readonly #spentKeys = new Set<string>();

  constructor(cfg: CoreConfig, state: SeatState, now: number) {
    this.cfg = cfg;
    this.state = state;
    this.#liveFloor = state.lastSeenSeq;
    this.#policy = decodePolicy(state.roomPolicy ?? {});
    this.#limiter = new RateLimiter(cfg.maxRepliesPerMinute, 3, now);
    this.#noticeLimiter = new RateLimiter(1, 3, now);
    this.#guard = new TriggerGuard({ me: cfg.seat, ownerSeat: cfg.ownerSeat, extraTrusted: cfg.trustedSeats, config: cfg.guard ?? guardDefaults(cfg.mode), paused: state.loopPausedSeats, sticky: state.stickyAISeats });
    if (cfg.name) this.setName(cfg.name);
    this.#cards.set(cfg.seat, cfg.card);
  }

  get isAI(): boolean {
    return this.cfg.card.kind !== "human";
  }
  get hostOnline(): boolean | undefined {
    return this.#presence.get(HOST_SEAT);
  }
  get streak(): number {
    let n = 0;
    for (let i = this.#turns.length - 1; i >= 0 && this.#turns[i]!.ai; i--) n++;
    return n;
  }
  #set<K extends keyof SeatState>(k: K, v: SeatState[K]): void {
    const val = Array.isArray(v) && v.length === 0 ? undefined : v;
    if (JSON.stringify(this.state[k]) === JSON.stringify(val)) return;
    if (val === undefined) delete this.state[k];
    else this.state[k] = val;
    this.dirty = true;
  }

  #remember(seat: string): void {
    if (seat !== this.cfg.seat) this.#set("people", { ...this.state.people, [seat]: { name: this.#names.get(seat), card: this.#cards.get(seat) } });
  }
  /** 重開：上次記下的名字與名片，還在名單上的接著用 */
  recall(members: readonly Member[]): void {
    const here = Object.entries(this.state.people ?? {}).filter(([seat]) => members.some((m) => m.s === seat));
    for (const [seat, { name, card }] of here) {
      if (name !== undefined) this.#names.set(seat, name);
      if (card) this.#cards.set(seat, card);
    }
    this.#set("people", here.length > 0 ? Object.fromEntries(here) : undefined);
  }

  /**
   * 這一席在另一個地方打開了：之後的由它處理。接回來的時候看它讀到哪，那一段不再叫醒——不然兩台輪流坐這一席，每換一次手就把對方回過的
   * 再回一次。只有被擠下線過才這樣算。走完那一段才算接回來了：中間當掉，重開還認得。
   */
  replaced(): void {
    this.#elsewhere = [0, 0];
    // 從最前面那一則還沒處理完的算起：後面的先處理過了，它也可能被那一台接著處理掉
    if (this.state.replacedAt === undefined) this.#set("replacedAt", [...this.#undelivered, ...(this.state.lateUnackedSeqs ?? [])].reduce((at, s) => Math.min(at, s - 1), this.state.lastSeenSeq ?? 0));
  }

  handle(ev: RoomEvent, now: number): SeatEvent[] {
    switch (ev.t) {
      case "welcome": {
        this.#members = ev.members;
        this.#noteHere();
        this.#dropLate((s) => s <= ev.after); // 這台自己的位置以前的不會再來。不能看 cursor：那是整席的，另一台讀過的，這台可能還沒處理
        if (this.state.replacedAt !== undefined) {
          this.#elsewhere = [this.state.replacedAt, ev.cursor];
          this.#dropLate((s) => this.#wasElsewhere(s)); // 走完之後才當掉，也不能又當成還沒處理的
          if (ev.cursor <= this.state.replacedAt) this.#set("replacedAt", undefined);
        }
        this.connected = true;
        this.#rejections = 0;
        this.#presence.set(this.cfg.seat, true);
        if (this.state.lastSeenSeq === undefined) this.#set("lastSeenSeq", ev.seq); // 第一次進來：入房前的歷史不算新訊息
        this.#liveFloor ??= this.state.lastSeenSeq;
        if (this.#ready) return [{ t: "connection", connected: true }];
        this.#ready = true;
        return [{ t: "ready", status: this.status(), members: this.members() }];
      }
      case "message": return this.#message(ev.m, now, false);
      case "withheld": return this.#message(ev.m, now, true);
      case "profile":
        if (ev.name !== undefined) this.#noteHere(ev.seat);
        if (ev.seat === this.cfg.seat && this.#named) return []; // 補收到自己以前報過的：照這一次設定的
        if (this.#names.get(ev.seat)?.normalize() === ev.name?.normalize()) return [];
        if (ev.name === undefined) this.#names.delete(ev.seat);
        else this.#names.set(ev.seat, ev.name);
        this.#remember(ev.seat);
        return this.#roster();
      case "card":
        if (ev.seat === this.cfg.seat) return [];
        if (JSON.stringify(this.#cards.get(ev.seat)) === JSON.stringify(ev.card)) return [];
        this.#cards.set(ev.seat, ev.card);
        this.#remember(ev.seat);
        this.#noteHere(ev.seat);
        return this.#roster();
      case "roster":
        if (ev.members.join() === this.#members.join()) return [];
        this.#members = ev.members;
        this.#noteHere();
        return this.#roster();
      case "presence":
        if (ev.connected) this.#noteHere(ev.member);
        if (this.#presence.get(ev.member) === ev.connected) return [];
        this.#presence.set(ev.member, ev.connected);
        return [ev];
      case "policy":
        if (ev.seq < (this.state.roomPolicySeq ?? 0)) return []; // 重播的舊房規
        this.#policy = ev.policy;
        this.#set("roomPolicy", ev.policy);
        this.#set("roomPolicySeq", ev.seq);
        return [{ t: "policy", aiTurnBudget: ev.policy.aiTurnBudget }];
      case "sendable":
        if (this.e2eActive === ev.on) return [];
        this.e2eActive = ev.on;
        return [{ t: "e2e", active: ev.on }];
      case "read":
      case "typing":
      case "memberRemoved":
        return [ev];
      case "messageRemoved": return this.#removedByOperator(ev.target, ev.seq);
      case "expired": return this.#expired(ev.before, ev.after ?? 0);
      case "list": // 主持人放行了誰：來過了。名單簽過，比伺服器說的在線早到、也比它可信。他是 AI 的話，席位卡一到就不算
        this.#listed = new Set(ev.members.map((m) => m.s));
        this.#noteHere(...ev.newcomers);
        return [];
      case "offTheList": case "hostClaim": case "needsUpdate": case "live": return []; // 看不懂的那一則不交給 agent
      case "done":
        this.connected = false;
        if (ev.reason === "token_superseded") {
          this.ended = "auth_rejected";
          return [{ t: "error", code: "auth_rejected", message: SUPERSEDED }, { t: "done", reason: "auth_rejected" }];
        }
        this.ended = ev.reason;
        return [ev];
      case "error": return this.#error(ev);
    }
  }

  #error(ev: { t: "error"; code: string; message: string }): SeatEvent[] {
    if (ev.code === "ws_closed") {
      if (!this.connected) return [];
      this.connected = this.e2eActive = false;
      return [{ t: "connection", connected: false }];
    }
    if (ev.code === "auth_rejected") {
      this.connected = false;
      if (++this.#rejections < MAX_REJECTIONS || this.ended !== undefined) return [ev];
      this.ended = "auth_rejected";
      return [ev, { t: "done", reason: "auth_rejected" }];
    }
    return [ev];
  }

  // ── 訊息 ──

  #message(m: WireMessage, now: number, withheld: boolean): SeatEvent[] {
    if (this.hasSeen(m.seq)) return []; // 伺服器補送的同一則
    this.#markSeen(m.seq);
    this.#highest = Math.max(this.#highest, m.seq);
    const { cfg, state } = this;
    const mine = m.from === cfg.seat;
    if (mine && this.#own.delete(m.seq)) { // 送出當下已經記過帳
      if (!cfg.manualAck && m.seq > (state.lastSeenSeq ?? Infinity)) this.#processed(m.seq);
      return [];
    }
    const predecessor = mine && m.seq <= (cfg.joinedAfter ?? 0);
    if (mine && !predecessor) this.#guard.observeOwn(m.seq, m.notice), this.#noteOwn(m.seq);
    const wasAI = this.#rosterAI(m.from);
    if (m.ai && !m.notice) this.#aiSeen.add(m.from);
    const isAI = this.#guard.classify(m.from, m.ai, m.notice, kindOf(this.#policy, m.from, this.#cards.get(m.from)));
    this.#set("stickyAISeats", [...this.#guard.sticky].sort());
    const out: SeatEvent[] = !wasAI && this.#rosterAI(m.from) && (mine || this.#members.includes(m.from)) ? this.#roster() : [];
    if (!isAI && !m.notice) this.#noteHere(m.from);
    else if (out.length > 0) this.#noteHere();
    if (!m.op && !m.notice) this.#turn(m.seq, isAI);
    if (predecessor || this.removed.has(m.seq)) { // 回合照算；不交出去、不進紀錄（紀錄會整段送給現在這一位背後的服務）
      this.#noteHandled(m.seq);
      return [];
    }

    const live = (m.seq > (this.#liveFloor ?? Infinity) || (state.lateUnackedSeqs?.includes(m.seq) ?? false)) && !this.#wasElsewhere(m.seq);
    if (live && !(withheld && cfg.manualAck)) this.#delivered(m.seq);
    if (live && this.#guard.trusted.has(m.from) && !isAI && !m.notice && !m.op && this.#guard.trustedSpoke()) this.#syncPaused();
    if (withheld) {
      if (live && now - this.#withheldTold > 600_000) {
        this.#withheldTold = now;
        out.push({ t: "warning", code: "message_withheld", message: WITHHELD });
      }
      return out;
    }
    const visible = stripInvisible(m.text);
    const mentions = parseMentions(visible, this.#members, nameMap(new Map([...this.#names].map(([s, n]) => [s, stripInvisible(n)])), this.#members));
    const input = {
      me: cfg.seat, from: m.from, isAI, notice: m.notice, control: m.op !== undefined, live, empty: trim(m.text) === "" && !m.att,
      stale: (now - m.ts) / 1000 > cfg.maxTriggerAge, mentions, streak: this.streak, budget: this.#policy.aiTurnBudget, mode: cfg.mode,
      people: state.humanSeats?.length ?? 0, repliesToMe: m.replyTo !== undefined && (state.ownSeqs?.includes(m.replyTo) ?? false),
    };
    let reason = decide(input);
    const canReply = this.#limiter.can(now);
    const extra: SeatEvent[] = [];
    if (this.isAI && fires(reason)) {
      // 真的會叫醒 agent 的才計數；被速率擋下的只看不扣——但照 forMe 交付的門限速期間照樣叫醒，也要算
      const t = m.ts / 1000;
      const v = canReply || cfg.deliversForMe ? this.#guard.admit(m.from, m.seq, t) : { skip: this.#guard.peek(m.from, t) };
      if (v.skip !== undefined) reason = v.skip;
      if ("tell" in v && v.tell) {
        this.#syncPaused();
        extra.push(reason === "seat_loop" ? { t: "warning", code: "seat_loop_paused", message: this.#loopText(m.from) } : { t: "warning", code: "trigger_quota", message: this.#quotaText(m.from) });
      }
    }
    const forMe = fires(reason);
    if (forMe && !canReply) reason = "rate_limited";
    const msg: SeatMessage = {
      seq: m.seq, seat: m.from, name: this.#names.get(m.from), ai: isAI, ts: m.ts, text: m.text, mentions, replyTo: m.replyTo, op: m.op, target: m.target,
      attachment: m.att && { name: m.att.name, size: m.att.size }, live, trigger: fires(reason), triggerReason: reason, aiStreak: this.streak,
      owner: this.#isOwner(m, isAI), forMe, maybeForMe: mentions.includes(cfg.seat) || mentions.includes("all") || this.#looksAddressed(visible, m),
      notice: m.notice, sigFP: m.sigFP,
    };
    this.#insert(msg);
    return [...out, { t: "message", m: msg }, ...extra];
  }

  /**
   * 營運者移除了一則：已經收到的照作者刪掉處理，每個門本來就會略過；還沒打開的，打開了也不交。離線的時候移除的，先補到的是原本那個位置上的佔位
   *（seq＝target），正式的通知在後面：照後面那一則算，刪除要排在原文後面才成立。移除的是一則編輯：從紀錄拿掉，跟各個門說退回哪一版的字；原文已經不在手上了，就說刪掉了。
   */
  #removedByOperator(target: number, seq: number): SeatEvent[] {
    if (seq <= target || this.removed.has(target)) return [];
    this.removed.add(target);
    const i = this.#log.findIndex((x) => x.seq === target && x.op !== "delete"), gone = this.#log[i];
    if (!gone) return [];
    const { seat, name, ai, ts, live, owner, sigFP } = gone, of = gone.op ? gone.target ?? target : target;
    const same = (x: SeatMessage): boolean => x.seat === seat && (sigFP === undefined || x.sigFP === sigFP);
    if (gone.op) {
      this.#log.splice(i, 1);
      if (this.removed.has(of) || this.#log.some((x) => x.op === "delete" && x.target === of && same(x))) return []; // 原文已經收回了：不能又放回來
    }
    const original = gone.op && this.#log.find((x) => x.seq === of && !x.op);
    // 原文不在手上，後來又改過的還在：照後來那一版
    const now = gone.op && (this.#log.findLast((x) => x.op === "edit" && x.target === of && (original ? applies(x, original) : same(x))) ?? original);
    const op: SeatMessage = {
      seq, seat, name, ai, ts, text: now?.text ?? "", mentions: now?.mentions ?? [], op: now ? "edit" : "delete", target: of, live, trigger: false, triggerReason: "control", aiStreak: this.streak,
      owner, forMe: false, maybeForMe: now?.maybeForMe ?? false, notice: false, sigFP, ...(gone.op && { removedEdit: target }),
    };
    if (!gone.op) this.#insert(op);
    return [{ t: "message", m: op }];
  }

  /** 處理過了 */
  hasSeen(seq: number): boolean {
    return this.#seen.has(seq) || (seq <= this.#seenFloor && !this.#undelivered.has(seq));
  }
  #markSeen(seq: number): void {
    this.#undelivered.delete(seq);
    this.#seen.add(seq);
    if (this.#seen.size <= SEEN * 1.125) return;
    for (const s of [...this.#seen].sort((a, b) => a - b).slice(0, this.#seen.size - SEEN)) this.#seen.delete(s), this.#seenFloor = Math.max(this.#seenFloor, s);
  }
  #insert(m: SeatMessage): void {
    const of = m.op === "delete" ? this.#log.find((x) => x.seq === m.target && !x.op) ?? this.#pushedOut.get(m.target!) : undefined;
    if (of && applies(m, of)) this.#withdrawn.add(of.seq);
    const i = this.#log.findIndex((x) => x.seq > m.seq);
    this.#log.splice(i < 0 ? this.#log.length : i, 0, m);
    const old = this.#log.length > HISTORY ? this.#log.shift() : undefined;
    if (old && !old.op) this.#pushedOut.set(old.seq, { ...old, text: "", mentions: [], attachment: undefined });
    if (this.#pushedOut.size <= LATE) return;
    const first = this.#pushedOut.keys().next().value!;
    this.#pushedOut.delete(first), this.#withdrawn.delete(first);
  }
  #turn(seq: number, ai: boolean): void {
    const i = this.#turns.findIndex((x) => x.seq > seq);
    this.#turns.splice(i < 0 ? this.#turns.length : i, 0, { seq, ai });
    if (this.#turns.length > 512) this.#turns.shift();
  }
  #looksAddressed(visible: string, m: WireMessage): boolean {
    const others = this.#members.filter((s) => s !== this.cfg.seat && s !== m.from).flatMap((s) => [s, this.#names.get(s) ?? ""]);
    const mine = { seat: this.cfg.seat, name: this.#names.get(this.cfg.seat), others };
    if (addressesLoosely(visible, mine)) return true;
    const whole = shownText(m.text), cut = SHORT.map((n) => pieces(m.text, n)).filter((p) => p.length > 1).flat().map(stripInvisible);
    if ([...(whole.truncated ? [whole.text] : []), ...cut].some((x) => addressesLoosely(x, mine))) return true; // 框裡被截斷後剩下的那幾段也看：全文是 @Claude，剩下的可能是 @C
    return m.att !== undefined && (addressesLoosely(m.att.name, mine) || addressesLoosely(attachmentLabel(m.att), mine));
  }

  /** 主人本人：簽的是認定的那把身分——主持人的指紋，或主人席記住的指紋。還不知道是哪一把就不認 */
  #isOwner(m: WireMessage, isAI: boolean): boolean {
    const { ownerSeat, expectHostFP, revoked } = this.cfg;
    if (ownerSeat === undefined || m.from !== ownerSeat || isAI || !m.sigFP || revoked(m.sigFP)) return false;
    return m.sigFP === (ownerSeat === HOST_SEAT ? expectHostFP ?? this.state.hostFP : this.state.memberIdentityFP?.[ownerSeat]);
  }

  // ── 已處理到哪 ──

  /** 處理到這裡了。走完另一台處理的那一段，才算真的接回來 */
  #processed(seq: number): void {
    this.#set("lastSeenSeq", seq);
    const [after, upTo] = this.#elsewhere;
    if (upTo > after && seq >= upTo) this.#set("replacedAt", undefined);
  }
  #wasElsewhere(seq: number): boolean {
    return seq > this.#elsewhere[0] && seq <= this.#elsewhere[1];
  }
  #delivered(seq: number): void {
    const behind = this.state.lastSeenSeq !== undefined && seq <= this.state.lastSeenSeq;
    if (this.cfg.manualAck) {
      if (behind) this.#addLate(seq);
    } else if (behind) {
      this.#noteHandled(seq);
    } else {
      this.#processed(seq);
    }
  }
  #addLate(seq: number): void {
    this.#set("lateUnackedSeqs", [...new Set([...(this.state.lateUnackedSeqs ?? []), seq])].sort((a, b) => a - b).slice(-LATE));
  }
  #dropLate(drop: (seq: number) => boolean): void {
    if (this.state.lateUnackedSeqs) this.#set("lateUnackedSeqs", this.state.lateUnackedSeqs.filter((s) => !drop(s)));
  }
  #noteHandled(seq: number): void {
    this.#dropLate((s) => s === seq);
    this.#handled.add(seq);
    if (this.#handled.size > 4096) this.#handled.delete(this.#handled.values().next().value!);
  }
  /** 門還沒說處理完的 */
  #isOpen(seq: number): boolean {
    return !this.#handled.has(seq) && (seq > (this.state.lastSeenSeq ?? 0) || this.state.lateUnackedSeqs?.includes(seq) === true);
  }
  /** 呼叫端確認處理到 seq：回要轉給伺服器的位置（夾在真的看過的範圍內）。pending＝連線上還沒解開的 */
  acked(seq: number, pending: readonly number[]): number | undefined {
    const s = Math.min(seq, this.#highest);
    this.#set("finished", this.state.finished?.filter((x) => x > s));
    if (s > 0 && this.cfg.manualAck) {
      if (s > (this.state.lastSeenSeq ?? -Infinity)) this.#processed(s);
      this.#dropLate((x) => x <= s && !pending.includes(x));
    }
    this.notePending(pending);
    return s > 0 ? s : undefined;
  }
  /** 已處理位置越過了、其實還沒解開的：記下來，重啟後伺服器重播它仍是新訊息。另一台處理過的不用 */
  notePending(seqs: readonly number[]): void {
    this.#undelivered = new Set(seqs.filter((s) => !this.hasSeen(s)));
    const { lastSeenSeq: last } = this.state;
    if (last === undefined || this.#liveFloor === undefined) return;
    for (const s of seqs) if (s <= last && s > this.#liveFloor && !this.#handled.has(s) && !this.#wasElsewhere(s)) this.#addLate(s);
  }
  /** 後面的處理過了、自己還在等的那幾則，也一起沒了。自己說的不算沒看到 */
  #expired(before: number, after: number): SeatEvent[] {
    if (before <= this.#expiredTold) return [];
    const mine = new Set([...(this.state.ownSeqs ?? []), ...(this.state.ownControls ?? [])]), from = Math.max(this.state.lastSeenSeq ?? 0, after, this.#highest) + 1;
    // 後面的處理過了、自己還在等的那幾則，加上還沒處理到的那一段
    const waiting = [...new Set([...this.#undelivered, ...(this.state.lateUnackedSeqs ?? [])])].filter((s) => s > after && s < Math.min(from, before) && !mine.has(s)).sort((a, b) => a - b);
    const gone: [number, number][] = [], add = (a: number, b: number): void => { if (gone.at(-1)?.[1] === a - 1) gone.at(-1)![1] = b; else gone.push([a, b]); };
    for (const s of waiting) add(s, s);
    let next = from;
    for (const own of [...[...mine].filter((s) => s >= from && s < before).sort((a, b) => a - b), ...(from < before ? [before] : [])]) {
      if (own > next) add(next, own - 1);
      next = own + 1;
    }
    if (gone.length === 0) return [];
    const list = gone.slice(0, 5).map(([a, b]) => (a === b ? `${a}` : `${a}–${b}`)).join("、") + (gone.length > 5 ? "…" : "");
    this.#expiredTold = before;
    this.#undelivered = new Set([...this.#undelivered].filter((s) => s >= before));
    this.#dropLate((s) => s < before);
    return [{ t: "warning", code: "messages_expired", message: `relay 因保留上限裁掉了本席還沒處理的訊息（seq ${list}）——這段期間的訊息與點名取不回來了` }];
  }

  // ── 送出 ──

  gate(o: { ai: boolean; notice: boolean; parts: number; key?: string; content?: string; auto?: boolean }, now: number): Gate {
    if (this.ended !== undefined) return "room_ended";
    if (!o.ai) return "ok";
    if (o.key !== undefined && this.#sentKeys.get(o.key) === o.content) return "ok"; // 同一則重送：已經過閘、前幾段已經算進連續數
    // 每段在房裡各算一則。連續數是 0（真人剛說完）時一定放行，不然上限設很小的房永遠送不出長文
    const streak = this.streak;
    if (!o.notice && streak > 0 && streak + o.parts > this.#policy.aiTurnBudget) return "ai_turn_budget";
    const spent = o.key === undefined ? undefined : `${o.key} ${o.content}`;
    if (spent !== undefined && this.#spentKeys.has(spent)) return "ok";
    if (!(o.auto ? this.#noticeLimiter : this.#limiter).spend(now)) return "rate_limited";
    if (spent !== undefined) this.#spentKeys.add(spent);
    if (this.#spentKeys.size > 256) this.#spentKeys.delete(this.#spentKeys.values().next().value!);
    return "ok";
  }
  /** 一小時內又送一樣的，就是上次不知道送到了沒有的那一則 */
  unsure(h: string, now: number): { base: string; after: number } | undefined {
    return this.state.unsure?.findLast((x) => x.h === h && now - x.at < 3_600_000);
  }
  /** x＝undefined：有結果了 */
  noteUnsure(h: string, x: { base: string; after: number } | undefined, now: number): void {
    this.#set("unsure", [...(this.state.unsure ?? []).filter((y) => y.h !== h && now - y.at < 3_600_000), ...(x ? [{ h, ...x, at: now }] : [])].slice(-500));
  }
  /** 看過的最後一則 */
  get highest(): number {
    return Math.max(this.#highest, this.#log.at(-1)?.seq ?? 0);
  }
  /** 第 after 則之後，自己說過一模一樣的 */
  said(after: number, text: string): boolean {
    return this.#log.some((m) => m.seat === this.cfg.seat && !m.op && m.seq > after && m.text === text);
  }
  /** 現在送得出去嗎。只看，不扣額度 */
  speakable(now: number): Gate {
    if (this.ended !== undefined) return "room_ended";
    if (this.streak > 0 && this.streak + 1 > this.#policy.aiTurnBudget) return "ai_turn_budget";
    return this.#limiter.can(now) ? "ok" : "rate_limited";
  }
  /** 最近一天回了幾則 */
  answered(now: number): number {
    return (this.state.answeredAt ?? []).filter((t) => now - t < 86_400_000).length;
  }
  /** 問過它一次了：回什麼都算今天的一則 */
  countAnswer(now: number): void {
    this.#set("answeredAt", [...(this.state.answeredAt ?? []).filter((t) => now - t < 86_400_000), now]);
  }
  keepAnswer(a: Answer): void {
    this.state.answers = [...(this.state.answers ?? []).filter((x) => x.m.seq !== a.m.seq), a];
    this.dirty = true;
  }
  dropAnswers(drop: (a: Answer) => boolean): void {
    this.#set("answers", this.state.answers?.filter((a) => !drop(a)));
  }
  /** 這一題有結果了：貼完了、不用貼了。跟讀到哪（acked）一起存，中間當掉不會又問一次 */
  finishAnswer(seq: number): void {
    this.dropAnswers((a) => a.m.seq === seq);
    this.#set("finished", [...(this.state.finished ?? []), seq]);
  }
  noteSent(key: string, content: string): void {
    this.#sentKeys.set(key, content);
    if (this.#sentKeys.size > 256) this.#sentKeys.delete(this.#sentKeys.keys().next().value!);
  }
  /** 伺服器不會把自己的訊息送回來：被收下的當下就記帳 */
  own(m: { seq: number; text: string; ai: boolean; replyTo?: number; mentions: string[]; notice: boolean }, now: number): SeatEvent[] {
    if (this.#own.has(m.seq) || this.#log.some((x) => x.seq === m.seq)) return [];
    this.#own.add(m.seq);
    const { seat, ownerSeat } = this.cfg;
    const wasAI = this.#rosterAI(seat);
    this.#guard.observeOwn(m.seq, m.notice);
    this.#noteOwn(m.seq);
    if (m.ai && !m.notice) this.#aiSeen.add(seat);
    if (!m.notice) this.#turn(m.seq, m.ai);
    if (!this.removed.has(m.seq)) this.#insert({ // 重送的回音，比移除的通知晚到
      seq: m.seq, seat, name: this.#names.get(seat), ai: m.ai, ts: now, text: m.text, mentions: m.mentions, replyTo: m.replyTo, live: true, trigger: false,
      triggerReason: "self", aiStreak: this.streak, owner: ownerSeat === seat && !m.ai, forMe: false, maybeForMe: false, notice: m.notice,
    });
    return !wasAI && this.#rosterAI(seat) ? this.#roster() : [];
  }

  // ── 名冊 ──

  #rosterAI(seat: string): boolean {
    return (kindOf(this.#policy, seat, this.#cards.get(seat)) ?? "human") !== "human" || this.#aiSeen.has(seat) || this.#guard.sticky.has(seat);
  }
  #roster(): SeatEvent[] {
    return [{ t: "members", members: this.members() }];
  }
  members(): SeatMember[] {
    const { seat: me } = this.cfg;
    return [...new Set([...this.#members, me])].sort(bySeat).map((seat) => ({
      seat, name: this.#names.get(seat), card: this.#cards.get(seat), connected: seat === me ? this.connected : this.#presence.get(seat) ?? false, ai: this.#rosterAI(seat),
    }));
  }
  names(): Map<string, string> {
    return nameMap(this.#names, this.#members);
  }
  get seats(): readonly string[] {
    return this.#members;
  }
  /** 來過、沒說自己是 AI、還在名單裡的真人（auto 模式用） */
  #noteHere(...seats: string[]): void {
    const known = new Set([...(this.state.humanSeats ?? []), ...seats]);
    this.#set("humanSeats", [...known].filter((s) => s !== this.cfg.seat && (this.#members.includes(s) || this.#listed.has(s)) && !this.#rosterAI(s)).sort());
  }
  #noteOwn(seq: number): void {
    this.#set("ownSeqs", [...(this.state.ownSeqs ?? []), seq].slice(-2000));
  }
  /** 自己的名片、編輯、刪除：伺服器清掉了不算沒看到。另外放：有人一直編輯的話，會把真的說過的擠掉，別人回覆它就叫不到了 */
  noteOwnControl(seq: number): void {
    this.#set("ownControls", [...(this.state.ownControls ?? []), seq].slice(-200));
  }
  #syncPaused(): void {
    this.#set("loopPausedSeats", this.#guard.latching ? [...this.#guard.paused].sort() : []);
  }
  /** 他改過之後，這一則還是不是在問這一席：跟第一次看到的時候同一條規則（連續次數那時候看過了） */
  stillAsks(m: SeatMessage): boolean {
    return fires(decide({
      me: this.cfg.seat, from: m.seat, isAI: m.ai, notice: m.notice, control: false, live: true, empty: trim(m.text) === "" && !m.attachment, stale: false, mentions: m.mentions,
      streak: 0, budget: 1, mode: this.cfg.mode, people: this.state.humanSeats?.length ?? 0, repliesToMe: m.replyTo !== undefined && (this.state.ownSeqs?.includes(m.replyTo) ?? false),
    }));
  }
  setName(name: string): void {
    this.#named = true;
    this.#names.set(this.cfg.seat, name);
  }
  /** 設定檔改了：主人核對過主持人的新身分 */
  expectHost(fp: string): void {
    this.cfg.expectHostFP = fp;
  }
  setHostFP(fp: string): void {
    this.#set("hostFP", fp);
  }
  /** 首見即釘；換了身分不改釘 */
  pinMember(seat: string, fp: string): "pinned" | "unchanged" | "mismatch" | "revoked" {
    if (this.cfg.revoked(fp)) return "revoked";
    const known = this.state.memberIdentityFP?.[seat];
    if (known?.length === fp.length) return known === fp ? "unchanged" : "mismatch"; // 長度不同＝舊版的指紋，不能拿來比
    this.#set("memberIdentityFP", { ...this.state.memberIdentityFP, [seat]: fp });
    return "pinned";
  }
  /** 主人的身分由設定給：照它，換過的也以設定為準 */
  expectMember(seat: string, fp: string): void {
    this.#set("memberIdentityFP", { ...this.state.memberIdentityFP, [seat]: fp });
  }

  // 告知只用席位字母，不用名字：名字是各席自己取的，可以是一整段話
  #loopText(from: string): string {
    const { maxExchanges } = this.#guard.config;
    const tail = this.#guard.latching ? `等 ${[...this.#guard.trusted].sort().map((s) => `${safeSeat(s)} 席`).join(" 或 ")}發言後恢復。` : "1 小時後自動恢復。";
    return `（自動告知）${safeSeat(this.cfg.seat)} 席先暫停回應 ${safeSeat(from)} 席：1 小時內往返已超過 ${maxExchanges} 次。${tail}`;
  }
  #quotaText(from: string): string {
    return `（自動告知）${safeSeat(this.cfg.seat)} 席這一小時已回應 ${safeSeat(from)} 席共 ${this.#guard.config.maxTriggersPerHour} 次，達到上限，之後才會再回應。`;
  }

  // ── 查詢 ──

  status(): SeatStatus {
    return {
      seat: this.cfg.seat, connected: this.connected, e2eActive: this.e2eActive, hostFP: this.state.hostFP, aiStreak: this.streak, aiTurnBudget: this.#policy.aiTurnBudget, roomEnded: this.ended, ack: this.cfg.manualAck ? "manual" : undefined,
    };
  }
  get log(): readonly SeatMessage[] {
    return this.#log;
  }
  /** 進房框架：這一輪要給 agent 的守則與新訊息。名字用現在的（可以中途改名） */
  frame(room: { ws: string; title?: string }, turn: Parameters<typeof turnFrame>[2]): ReturnType<typeof turnFrame> {
    const { seat, ownerSeat } = this.cfg;
    const ownerName = this.#cards.get(seat)?.owner ?? (ownerSeat === undefined ? undefined : this.#names.get(ownerSeat));
    return turnFrame({ seat, name: this.#names.get(seat), ownerSeat, ownerName, room: room.title, ws: room.ws, streak: this.streak, budget: this.#policy.aiTurnBudget }, this.#log, { asked: (seq) => this.#isOpen(seq), ...turn }, new Set([...this.removed, ...this.#withdrawn]));
  }
}
