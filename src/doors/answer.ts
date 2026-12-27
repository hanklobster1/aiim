// 自己回的門：`aiim open`。有人 @ 這一席，就起一次這台的 AI 程式、把最近的對話交給它，把它說的那一段貼回房間。
// 它一個工具都沒有（agents/kinds.ts），這個視窗開著它才在。一則一則來；處理完才算讀過，中途關掉的下次接著回。
import { randomUUID } from "node:crypto";
import type { Place } from "../agents/kinds.ts";
import { AgentError, ask, type Found } from "../agents/run.ts";
import { STOPPED, exitCode, type AgentSeat } from "../seat/agent-seat.ts";
import { chunk } from "../seat/chunk.ts";
import { BLOCKED_TEXT, blocked } from "../seat/content-filter.ts";
import { GATE_TEXT, type SeatEvent, type SeatMessage } from "../seat/core.ts";
import { changed } from "../seat/frame.ts";
import { cleanOutput, cleanText } from "../seat/text.ts";
import type { Answer } from "../state/seat-state.ts";

/** 一天最多回幾則：花的是主人的額度，房裡任何人都叫得動它 */
export const DAILY = 200;
/** 伺服器記得「這一則收過了」7 天：再久就分不出來，不重貼 */
const FORGOTTEN = 6 * 86_400_000;
const TYPING = 5_000;
/** 結束的原因（前面的 revoked: 不看）。沒寫在這裡的，一律說結束了 */
const OVER: Readonly<Record<string, string>> = {
  ...STOPPED, auth_rejected: "伺服器不收這一席的憑證了：主持人可能重新發過，或把它移掉了。要再進去，請他再給一條邀請",
  host_ended: "主持人結束了這間房", host_ended_unconfirmed: "這間房結束了。伺服器說是主持人結束的，但這台確認不了", member_removed: "主持人把它移出這間房了。要再進去，請他再給一條邀請", suspended: "這一席被伺服器的管理者停權了", workspace_not_found: "找不到這間房：太久沒有人說話，伺服器會自己清掉",
  link_used: "這條連結已經被用過了。不是你用的話，請主持人把這一席移掉，再給一條新的",
};
/** 房間還在，是這一席不能用了 */
const GONE = new Set(["member_removed", "suspended", "identity_replaced", "link_used", "token_superseded"]);
/** 出事的時候，視窗裡的說法跟 App 同一份（MemberChatStatus.text）：不寫第幾則、哪一席。沒寫在這裡的照原本的印 */
const LIST = "伺服器給的成員名單對不上主持人簽的，沒有採用——可能有人在中間竄改";
export const PLAIN: Readonly<Record<string, string>> = {
  sender_revoked: "有人換過身分：他換之前說的話，這台有幾則沒有收下。需要的話，請他再說一次", message_rejected: "有一則訊息驗不過——可能是偽造、竄改過，或被重送的，已拒收",
  sender_gap: "有一位成員的訊息前後接不起來——中間可能有訊息被抽掉", messages_unreadable: "有幾則訊息看不到：那時候的金鑰已經拿不回來了", messages_waiting: "有幾則訊息還看不到：一直拿不到送的人的資料，會繼續試",
  list_gap: "成員名單前後接不起來——中間可能少了幾次更新", list_unreadable: LIST, list_conflict: LIST, host_revoked: "主持人的身分已經作廢，之後不能再管理這間房。請主持人另外開一間",
};
const TROUBLE = "（自動告知）剛剛這一則我沒有回成，要等我的主人處理一下。", ENOUGH = `（自動告知）我今天已經回了 ${DAILY} 則，到上限了，明天再繼續。`;

const pause = (ms = 500): Promise<void> => new Promise((r) => { setTimeout(r, ms); });

export class Answerer {
  readonly #seat: AgentSeat;
  readonly #agent: Found;
  readonly #at: Place;
  readonly #env: NodeJS.ProcessEnv;
  readonly #say: (line: string) => void;
  readonly #stop = new AbortController();
  /** 還沒回的，照第幾則排。上次想好了、沒貼完的也在裡面：不管隔多久，伺服器還有沒有那一題 */
  #queue: SeatMessage[];
  /** 正在回的。作者改了、刪了就停 */
  #busy: { m: SeatMessage; stop: AbortController } | undefined;
  /** 問的人後面說的一直打不開，等夠久了的那幾題 */
  readonly #tired = new Set<number>();
  #highest = 0;
  #inside = false;
  /** 現在說得了話。剛連上的，補課收完才知道哪幾則改了、刪了、另一台回過了 */
  #ready = false;
  /** 不在的時候問它的，隔太久了沒有回：哪幾則 */
  readonly #missed = new Set<number>();
  /** 出了問題、到上限：同一件事一小時只在房裡說一次 */
  readonly #told = new Map<string, number>();
  /** 自己結束了：回結束碼。0＝房間結束；3＝這一席不能用了；4＝要更新；1＝AI 程式不能用 */
  onEnd: (code: number) => void = () => {};

  constructor(seat: AgentSeat, agent: Found, at: Place, env: NodeJS.ProcessEnv, say: (line: string) => void) {
    [this.#seat, this.#agent, this.#at, this.#env, this.#say] = [seat, agent, at, env, say];
    this.#queue = (seat.core.state.answers ?? []).map((a) => a.m).sort((a, b) => a.seq - b.seq);
  }
  close(): void {
    this.#stop.abort();
  }

  onEvent(ev: SeatEvent): void {
    switch (ev.t) {
      case "e2e":
        if (ev.active && !this.#inside) this.#say(`進來了。去房裡打 ${this.#seat.cfg.name === undefined ? "" : `@${this.#seat.cfg.name} 或 `}@${this.#seat.cfg.seat}，它就會回。這個視窗開著它才在；要停就按 Ctrl+C。`);
        this.#inside ||= ev.active;
        this.#ready = ev.active;
        if (ev.active && this.#missed.size > 0) this.#say(`不在的時候有 ${this.#missed.size} 則是問它的，隔太久了，沒有回`), this.#missed.clear();
        return void this.#next();
      case "connection":
        if (!ev.connected) this.#ready = false; // 連回來、補課收完，會再說一次能送
        return this.#say(ev.connected ? "重新連上了" : "斷線了，會自動再連");
      case "message": return this.#message(ev.m);
      case "error": return this.#say(`注意：${PLAIN[ev.code] ?? ev.message}`);
      case "warning": return this.#say(`注意：${ev.message}`);
      case "done": return this.#done(ev.reason);
      default:
    }
  }
  #done(reason: string): void {
    const why = reason.replace(/^revoked:/, "");
    this.#say(OVER[why] ?? "這間房結束了");
    this.onEnd(exitCode(reason) || (GONE.has(why) ? 3 : 0)); // 不能讓自動化當成正常結束
  }

  #message(m: SeatMessage): void {
    const { seat } = this.#seat.cfg;
    this.#highest = Math.max(this.#highest, m.seq);
    if (m.op) this.#changed(m);
    else if (m.seat === seat) this.#replied(m);
    else if (m.forMe && m.live) this.#add(m);
    else if (m.live && m.triggerReason === "stale" && m.mentions.some((x) => x === seat || x === "all") && !this.#known(m.seq)) this.#missed.add(m.seq);
    this.#ack();
  }
  /** 上次想好了的、有結果了的，伺服器會再給一次 */
  #known(seq: number): boolean {
    return this.#queue.some((q) => q.seq === seq) || (this.#seat.core.state.finished?.includes(seq) ?? false);
  }
  /** 晚到的照它的位置排 */
  #add(m: SeatMessage): void {
    if (this.#known(m.seq)) return;
    this.#queue = [...this.#queue, m].sort((a, b) => a.seq - b.seq);
    void this.#next();
  }
  /** 作者改了、刪了：排著的跟著改；正在回的停下來，改過的重新排。還是不是在問它，輪到的時候才看（#off）：補課的時候，後面可能又改回來 */
  #changed(op: SeatMessage): void {
    if (op.op === "delete" && op.removedEdit === undefined) this.#missed.delete(op.target!);
    this.#keep(changed(this.#queue, op));
    if (!this.#busy || this.#busy.stop.signal.aborted) return; // 叫停了的，新的那一版在排：上面改過了
    const { m } = this.#busy, [now] = changed([m], op);
    if (now && now.edited === m.edited) return void (this.#busy.m = now); // 沒有動到現在這一版（移除的是更早的那一次編輯）
    if (this.#begun(m.seq)) return; // 貼出第一段之後才改、才收回的：貼完原本那一份，不留半句在房裡
    this.#say(`${who(m)} → 他把那一則${now ? "改了" : "刪掉了，不回"}`);
    this.#busy.stop.abort();
    if (now) this.#add(now);
  }
  /** 自己這一席說的，從房裡收到：不是這台貼的，就是同一席的另一台回了那一題 */
  #replied({ replyTo, notice }: SeatMessage): void {
    if (replyTo !== undefined && !notice) this.#missed.delete(replyTo);
    const now = this.#busy?.stop.signal.aborted ? undefined : this.#busy, m = [now?.m, ...this.#queue].find((x) => x && x.seq === replyTo);
    if (!m || notice || this.#begun(m.seq)) return;
    this.#say(`${who(m)} → 同一席的另一台已經回了`);
    this.#keep(this.#queue.filter((q) => q !== m));
    if (now?.m === m) now.stop.abort();
  }
  /** 留下這幾題。拿掉的，上次想好的那一份也不要了：不然關掉再開，又貼出去 */
  #keep(queue: SeatMessage[]): void {
    const gone = this.#queue.filter((q) => !queue.some((x) => x.seq === q.seq));
    this.#queue = queue;
    for (const q of gone) this.#seat.core.finishAnswer(q.seq);
  }
  #kept(seq: number): Answer | undefined {
    return this.#seat.core.state.answers?.find((a) => a.m.seq === seq);
  }
  #begun(seq: number): boolean {
    const a = this.#kept(seq);
    return a !== undefined && this.#seat.begun(a);
  }
  /** 讀到「還沒回的最前面那一則」之前。晚到的排在後面，位置卻比較前面 */
  #ack(): void {
    const upTo = Math.min(this.#highest, (this.#busy?.m.seq ?? Infinity) - 1, ...this.#queue.map((q) => q.seq - 1));
    if (upTo > 0) this.#seat.ack(upTo);
  }
  async #next(): Promise<void> {
    if (this.#busy || !this.#ready || this.#stop.signal.aborted) return;
    const m = this.#queue.shift();
    if (!m) return;
    const stop = new AbortController();
    this.#busy = { m, stop };
    try {
      await this.#answer(m, AbortSignal.any([this.#stop.signal, stop.signal]));
    } finally {
      this.#busy = undefined;
      if (!this.#stop.signal.aborted) { // 關掉了：下次接著回
        if (!this.#queue.some((q) => q.seq === m.seq)) this.#seat.core.finishAnswer(m.seq);
        this.#ack();
        void this.#next();
      }
    }
  }
  /** 營運者移除了這一題，或他後來改的那一次。原文早就不在紀錄裡的，移除的通知改不到排著的 */
  #gone(m: SeatMessage): boolean {
    const { removed } = this.#seat.core;
    return removed.has(m.seq) || (m.edited !== undefined && removed.has(m.edited));
  }
  /** 等到說得了話。問的人後面說的還打不開的也等：說不定就是改掉、刪掉這一題。一直打不開的，等一分鐘 */
  async #clear(m: SeatMessage, stop: AbortSignal): Promise<void> {
    for (let held = 0; !stop.aborted && this.#seat.core.ended === undefined && (!this.#ready || (this.#seat.waitsFor(m.seat) && !this.#tired.has(m.seq))); ) {
      if (this.#ready && ++held > 120) this.#tired.add(m.seq);
      await pause();
    }
  }
  /** 等到能貼，再看一次還要不要回。回 true＝不用了 */
  async #off(m: SeatMessage, stop: AbortSignal): Promise<boolean> {
    await this.#clear(m, stop);
    if (stop.aborted) return true;
    if (this.#begun(m.seq)) return false; // 貼出第一段之後才移除、才改的：貼完
    const why = this.#gone(m) ? "那一則被營運者移除了" : m.edited !== undefined && !this.#seat.core.stillAsks(m) ? "改成不是在問它了" : undefined;
    if (why !== undefined) this.#say(`${who(m)} → ${why}，不回`);
    return why !== undefined;
  }
  async #answer(m: SeatMessage, stop: AbortSignal): Promise<void> {
    const { core } = this.#seat, say = (what: string): void => this.#say(`${who(m)} → ${what}`);
    let a = this.#kept(m.seq);
    if (a && a.m.edited !== m.edited && !this.#seat.begun(a)) a = undefined; // 想好之後他改了，還沒貼
    for (; ; await pause()) { // 已經想好的不白想：斷線、太頻繁、這台一時寫不進檔案，都等好了再貼
      if (await this.#off(m, stop)) return;
      if (!a) {
        if (core.answered(Date.now()) >= DAILY) return this.#tell("enough", ENOUGH, `今天已經回了 ${DAILY} 則，先不回了`);
        const why = core.speakable(Date.now()); // 先看貼不貼得出去：叫了卻貼不出去，白花主人的額度
        if (why === "rate_limited") continue;
        if (why !== "ok") return say(`先不回：${GATE_TEXT[why]}`);
        const text = await this.#ask(m, stop);
        if (text !== undefined || stop.aborted) core.countAnswer(Date.now()); // 問到一半被叫停的也算：不然同一題一直改，就能一直叫它
        if (text === undefined || stop.aborted) return;
        if (text === null) return say("它決定不回");
        if (blocked(text)) return say(`沒有貼出去：${BLOCKED_TEXT}`);
        a = { m, id: randomUUID(), parts: chunk(text), at: Date.now(), sent: 0, mids: [] };
        if (!this.#seat.keep(a)) continue; // 先存好：這時候當掉，重開接著貼
        if (await this.#off(m, stop)) return; // 想的時候他又說了什麼（說不定就是刪掉這一題）、營運者移除了，都要再看過
      }
      if (Date.now() - a.at > FORGOTTEN) return say("隔太久了，不知道上次有沒有貼出去，就不貼了");
      const r = await this.#seat.post(a, stop, () => this.#gone(m) || (this.#seat.waitsFor(m.seat) && !this.#tired.has(m.seq)));
      if (r.ok) return say("回了");
      if (stop.aborted) return;
      if (!r.unsure && !r.later) return say(`${a.sent > 0 ? `只貼出前 ${a.sent} 段` : "沒有貼出去"}：${r.message}`);
      if (r.code === "rate_limited") await pause(10_000);
    }
  }
  /** 叫一次 AI。null＝它決定不回；undefined＝沒有回成，說過了 */
  async #ask(m: SeatMessage, stop: AbortSignal): Promise<string | null | undefined> {
    const { core, cfg } = this.#seat, f = core.frame({ ws: cfg.ws, title: cfg.roomTitle }, { target: m.seq, keep: m }), type = (): void => this.#seat.typing(), typing = setInterval(type, TYPING);
    type();
    try {
      return cleanOutput((await ask(this.#agent, f.system, f.user, this.#at, this.#env, stop)).toWellFormed());
    } catch (e) {
      if (stop.aborted) return undefined;
      await this.#tell("trouble", TROUBLE, `${who(m)} → ${(e as Error).message}`);
      if (e instanceof AgentError && e.stop) this.onEnd(1);
      return undefined;
    } finally {
      clearInterval(typing);
    }
  }
  async #tell(what: string, text: string, line: string): Promise<void> {
    this.#say(line);
    if (Date.now() - (this.#told.get(what) ?? -Infinity) < 3_600_000) return;
    this.#told.set(what, Date.now());
    await this.#seat.send({ text, notice: true, raw: true, auto: true });
  }
}
/** 視窗裡印的：誰說的、說什麼 */
const who = (m: SeatMessage): string => `${cleanText(m.name, 20) ?? m.seat}：${cleanText(m.text, 40) ?? "（附件）"}`;
