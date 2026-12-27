// 一直連著：斷了就退避重連，並把「還沒交代完」的已讀狀態帶到下一條連線。自己的席位資料也在這裡管：連線之前先公布好，開著的時候每 7 天換一份
//（協定 v4 第 5、9 章）。對照 ReconnectingWorkspaceSession.swift。
import type { IdentityKey } from "../crypto/suite1.ts";
import { dial } from "../net/link.ts";
import { DeadLinks, ROOM_OVER, RelayError, isVague, redeem, type PendingLink, type RelayHTTP } from "../net/relay-http.ts";
import { AckGate } from "./ack-gate.ts";
import type { Body } from "./body.ts";
import { Connection, END, SendError, type ConnectionOptions, type SendOptions } from "./connection.ts";
import { CannotSave } from "./keys.ts";

/** 2、4、8、16，之後固定 30 秒；±25% 抖動（同一個事件把大家一起踢掉時錯開），不超過上限 */
export const backoff = (attempt: number, jitter = Math.random()): number => Math.min(30, Math.min(30, 2 ** Math.min(Math.max(attempt, 1), 5)) * (0.75 + 0.5 * jitter));
/** 撐過這麼久才把退避歸零：不然一連上就被踢（兩個程序搶同一席）會變成每 2 秒重連一次 */
const STABLE = 60_000;
/** 自己的席位資料被換成別台的：多久之後再看一次 */
const TAKE_BACK = 1_500;
/** 多久之後再看一次席位資料該不該換（秒）：平常一小時；連不上的一分鐘；伺服器一時不收的 5、15、45、60 秒 */
export const recordCheck = (reached: boolean, refused: number): number => (!reached ? 60 : refused === 0 ? 3600 : Math.min(60, 5 * 3 ** (refused - 1)));

export interface SessionOptions extends Pick<ConnectionOptions, "keys" | "reads" | "emit" | "saved"> {
  relay: URL; http: RelayHTTP; identity: IdentityKey;
  /** 還沒換成的邀請連結：連線之前先換。settle＝有結果了，換成的是哪一條（沒有＝原本那一把照用）；回 false＝這台存不下，先不算 */
  links?: { list: readonly PendingLink[]; settle: (link?: PendingLink) => boolean };
  /** 手動已讀：交出去的訊息保留到呼叫端確認；之前確認到哪、還沒確認的晚到 */
  manual?: { ackedThrough: number; keep: readonly number[] };
  /** 晚到交出的只靠逐則確認放（自動已讀的席） */
  exactLate: boolean;
  /** 這一席在另一個地方打開了：讓多久再連（毫秒）。沒有人在旁邊按「在這裡繼續」；不讓的話兩邊每幾秒互踢一次，都做不了事 */
  yieldFor?: number;
}
const YIELD = 600_000, NO_KEY_FILE = "這台寫不進這間房的鑰匙檔（空間滿了，或權限不對）";

export class RoomSession {
  readonly #o: SessionOptions;
  #current: Connection | undefined;
  #started = false;
  #stopped = false;
  #attempt = 0;
  #timer: NodeJS.Timeout | undefined;
  #upkeep: NodeJS.Timeout | undefined;
  #publishing = false;
  /** 上一次為什麼沒公布成：同一個原因只說一次 */
  #trouble: string | undefined;
  /** 伺服器一時做不到（出錯、太頻繁）、或嫌時間不準：連續第幾次 */
  #refusedTimes = 0;
  /** 伺服器說太頻繁：這個時間以前不要再來 */
  #notBefore = 0;
  /** 伺服器說連結那一把已經不能用了，原因。上一次其實換成了的話，自己那一把連得上，這個就用不到 */
  #linkProblem: DeadLinks | undefined;

  #ackedThrough: number;
  #keep: ReadonlySet<number>;
  /** 之前的連線結束時還沒解開、還沒逐則確認的 */
  #carried = new Set<number>();
  readonly #exactAcked = new Set<number>();

  constructor(o: SessionOptions) {
    this.#o = o;
    this.#ackedThrough = o.manual?.ackedThrough ?? 0;
    this.#keep = new Set(o.manual?.keep);
  }
  get current(): Connection | undefined {
    return this.#current;
  }
  start(): void {
    if (this.#started) return;
    this.#started = true;
    void this.#connect();
  }
  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#timer);
    clearTimeout(this.#upkeep);
    this.#current?.close();
  }
  reconnect(why: string): void {
    this.#current?.close(why);
  }
  #retry(): void {
    if (!this.#stopped) this.#timer = setTimeout(() => void this.#connect(), Math.max(backoff(++this.#attempt) * 1000, this.#notBefore - Date.now()));
  }
  #slowDown(e: unknown): void {
    if (e instanceof RelayError && e.wait > 0) this.#notBefore = Date.now() + Math.min(e.wait, 3600) * 1000;
  }

  async #connect(): Promise<void> {
    if (!(await this.#exchange()) || !(await this.#publish())) return this.#retry();
    if (this.#stopped) return;
    // 還沒換成、房間就結束了：伺服器只認得連結那一把，問主持人的證明要拿它
    const { keys, relay } = this.#o, bad = this.#linkProblem, http = bad?.why === ROOM_OVER && bad.token !== undefined ? this.#o.http.with(bad.token) : this.#o.http;
    let since: number | undefined;
    const gate = new AckGate({ exactLate: this.#o.exactLate, releasedThrough: this.#o.manual ? this.#ackedThrough : 0, keep: this.#keepForGate() });
    if (this.#o.manual) gate.request(this.#ackedThrough); // 斷線的時候確認的，伺服器還不知道
    const c = new Connection({
      ...this.#o, gate, fetchRecord: (h) => http.seatRecord(h), fetchEnd: () => http.ended(),
      // 那一台送出去的晚到：換回來，不然之後的信封都封給它。等一下再看：它正要接手這一席的話，這條連線馬上會被關掉，當場換回去會互搶
      replaced: () => void setTimeout(() => { if (this.#current === c && c.relayHas && !keys.isMine(c.relayHas)) void this.#keepFresh(c, c.relayHas); }, TAKE_BACK).unref(),
      emit: (ev) => {
        if (this.#stopped && ev.t !== "done") return;
        if (ev.t === "error" && ev.code === "auth_rejected" && this.#linkProblem?.why !== undefined) ev = { t: "done", reason: this.#linkProblem.why }; // 換不成、自己那一把也不收：不用一直重連
        if (ev.t === "welcome") {
          [since, this.#linkProblem] = [Date.now(), undefined];
          this.#settle(); // 自己那一把進得來：不用再換了
          void this.#keepFresh(c, c.relayHas ?? []);
        }
        if (ev.t === "done") { // 終局：不再重連
          this.#stopped = true;
          queueMicrotask(() => c.close());
        }
        this.#o.emit(ev);
      },
      onEnd: () => {
        this.#carried = new Set([...[...this.#carried].filter((s) => s > c.processedHigh), ...gate.pending].filter((s) => !this.#exactAcked.has(s)));
        this.#current = undefined;
        clearTimeout(this.#upkeep);
        if (c.replaced && !this.#stopped) {
          const ms = this.#o.yieldFor ?? YIELD;
          this.#attempt = 0;
          this.#o.emit({ t: "error", code: "connection_replaced", message: `這一席在另一個地方打開了（另一台電腦，或同一份設定又起了一次）：先讓給它，${Math.round(ms / 60_000)} 分鐘後再試` });
          this.#timer = setTimeout(() => void this.#connect(), ms);
          return;
        }
        if (since !== undefined && Date.now() - since >= STABLE) this.#attempt = 0;
        this.#retry();
      },
    });
    this.#current = c;
    // 有群鑰的最新一代、這台處理到第幾則：伺服器從那裡接著給。不靠它記的已讀位置——從備份還原的比那個位置舊
    c.attach(dial(relay, `/v1/workspace/${keys.room}/ws?epoch=${keys.keyedEpoch}&after=${keys.acked ?? 0}`, http.headers, { text: (t) => c.receive(t), down: (...why) => c.down(...why) }));
  }

  // ── 憑證、席位資料 ──

  /** 剛加入的：把連結裡的憑證換掉。回 false＝連不上，等一下再試 */
  async #exchange(): Promise<boolean> {
    const { links, http } = this.#o;
    if (!links) return true;
    try {
      const now = await redeem(http, links.list);
      if (this.#stopped) return false; // 停掉之後才回來：別的程序可能已經在用這個資料夾，不能再動
      if (!this.#settle(now.link)) return this.#say("key_file_unwritable", NO_KEY_FILE), false;
      this.#o.http = now.http;
    } catch (e) {
      this.#slowDown(e);
      if (e instanceof DeadLinks) this.#linkProblem = e;
      else if (e instanceof RelayError && e.code === END.clientTooOld && !this.#stopped) { // 這一版太舊，連換憑證都不收：說出來。連結留著，更新之後照樣用
        this.#stopped = true;
        this.#o.emit({ t: "done", reason: END.clientTooOld });
      } else if (!isVague(e)) return false; // 不認得、沒說為什麼：可能是一時的。先拿自己那一把連看看，連結留著
    }
    return !this.#stopped;
  }
  #settle(link?: PendingLink): boolean {
    try { if (this.#o.links?.settle(link) === false) return false; } catch { /* 寫不進去：要用的那一把早就存著，下次打開再問一次就知道 */ }
    this.#o.links = undefined;
    return true;
  }
  #say(code: string, message: string): void {
    if (this.#trouble !== code && !this.#stopped) this.#o.emit({ t: "error", code, message });
    this.#trouble = code;
  }
  /**
   * 該換就換一份、公布出去。回 false＝現在連不上，或這台的鑰匙檔寫不進去，不用連。
   * 伺服器說不行的（憑證作廢、房間結束、版本太舊）照樣去連：連線那一邊才說得出原因。一時做不到的也是：連線照樣用，過一下再公布。
   */
  async #publish(relayHas?: readonly string[]): Promise<boolean> {
    const { keys, http, identity } = this.#o;
    if (this.#publishing || Date.now() < this.#notBefore) return true;
    this.#publishing = true;
    try {
      for (let i = 0; i < 3 && !this.#stopped; i++) {
        const r = keys.recordToPublish(identity, relayHas, Date.now()), newer = r && (await http.postSeat(r));
        if (newer === undefined) {
          if (r && !keys.published(r.id, Date.now())) throw new CannotSave(); // 伺服器已經換成新的，這台卻還只能用舊的簽：說不了話
          [this.#trouble, this.#refusedTimes] = [undefined, 0];
          return true;
        }
        if (!keys.refusedRecord(newer)) throw new CannotSave(); // 它手上有比較新的（同一席的另一台、或這台的時鐘往回調過）：做一份更新的
      }
      this.#refusedTimes++; // 每一次都有更新的（另一台也一直在換）：過一下再看
      return true;
    } catch (e) {
      this.#slowDown(e);
      if (e instanceof CannotSave) this.#say("key_file_unwritable", NO_KEY_FILE);
      if (!(e instanceof RelayError)) return false; // 連不上：原樣留著，下次再送同一份
      if (e.refused) keys.refusedRecord(0, e.code === "bad_time"); // 沒有明講不收的，不知道它收了沒有：原樣留著
      if (!e.refused || e.code === "bad_time") this.#refusedTimes++;
      if (e.code === "bad_time") this.#say("clock_wrong", "這台的時間不準，伺服器不收。請打開系統的自動校時");
      return true;
    } finally {
      this.#publishing = false;
    }
  }
  /** 連著的時候：伺服器手上的不是這一份（同一席的另一台換掉了）就重新公布；之後每小時看一次該不該換 */
  async #keepFresh(c: Connection, relayHas: readonly string[]): Promise<void> {
    const { keys } = this.#o, busy = this.#publishing, ok = await this.#publish(relayHas), now = keys.ownRecord; // busy＝上一條連線送出去的還沒有回音
    if (this.#current !== c) return;
    if (ok && this.#refusedTimes === 0) keys.tidy(Date.now()); // 伺服器嫌時間不準的時候不清：會清錯
    c.keysChanged();
    clearTimeout(this.#upkeep);
    // 沒換成的、等回音的時候又被換掉的：照伺服器手上現在那一份再看
    const again = busy || (c.relayHas !== undefined && !keys.isMine(c.relayHas)), done = ok && !again && this.#refusedTimes === 0 && now;
    this.#upkeep = setTimeout(() => void this.#keepFresh(c, done ? [now] : c.relayHas ?? relayHas), Math.max((again ? 5 : recordCheck(ok, this.#refusedTimes)) * 1000, this.#notBefore - Date.now()));
  }

  // ── 已讀 ──

  #keepForGate(): Set<number> {
    return new Set([...this.#keep, ...(this.#o.exactLate ? this.#carried : [])].filter((s) => !this.#exactAcked.has(s)));
  }
  /** 還沒處理完的（AckGate.pending）：現在這條連線的，加上之前的連線留下、這條還沒處理到的 */
  pending(): number[] {
    const c = this.#current;
    if (!c) return [...this.#carried].sort((a, b) => a - b);
    const still = new Set(c.gate.pending);
    for (const s of this.#carried) if (s <= c.processedHigh && !still.has(s)) this.#carried.delete(s);
    return [...new Set([...this.#carried, ...still])].filter((s) => !this.#exactAcked.has(s)).sort((a, b) => a - b);
  }
  ack(through: number, exact: readonly number[], keep?: readonly number[]): void {
    this.#ackedThrough = Math.max(this.#ackedThrough, through);
    for (const s of exact) this.#carried.delete(s), this.#exactAcked.add(s);
    while (this.#exactAcked.size > 4096) this.#exactAcked.delete(this.#exactAcked.values().next().value!);
    if (keep) {
      this.#keep = new Set(keep);
      this.#current?.gate.setKeep(this.#keepForGate());
    }
    this.#current?.ack(through, exact);
  }
  async send(b: Body, idem?: string, o?: SendOptions): Promise<number> {
    if (!this.#current) throw new SendError("reconnecting", "沒有連線（重連中）", true);
    return this.#current.send(b, idem, o);
  }
}
