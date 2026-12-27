// 一條連線上的協定（協定 v4 第 6.3、6.4、7 章，成員那一半）。用完就丟，重連另外開一條；鑰匙、名單、看過的訊息都在 RoomKeys。對照 WorkspaceTransport.swift。
//   - 收：照伺服器給的順序。缺群鑰、缺席位資料的先扣著、已讀停在它前面，拿到就照原本的位置重跑。
//   - 送：一次一則，前一則有明確的結果才送下一則。伺服器說換代了，就等新的名單進來、同一個 idem 重新封一次。
import { randomUUID } from "node:crypto";
import { parseObject, str, whole, word, type Json } from "../bytes.ts";
import type { Link } from "../net/link.ts";
import type { Grant, SeatCard } from "../seat/card.ts";
import { cleanText, displayName } from "../seat/text.ts";
import type { AckGate } from "./ack-gate.ts";
import { HOST_SEAT, checked, decodeBody, encodeBody, replyTarget, type Body, type RoomPolicy, type WireMessage } from "./body.ts";
import { CannotSend, type Opening, type Refusal, type RoomKeys } from "./keys.ts";
import { MAX_BODY, bySeat, isHash, isValidSeat, readCommit, type Commit, type Member, type SeatRecord } from "./objects.ts";

export type RoomEvent =
  /** members：主持人簽的名單上的席位。cursor：伺服器記著的這一席讀到哪（別台裝置讀的也算）。after：這台處理到哪，伺服器從這裡接著給 */
  | { t: "welcome"; members: string[]; seq: number; cursor: number; after: number }
  | { t: "message"; m: WireMessage }
  /** 送的人沒同意交給這位 AI：內容拿掉了，其他照舊 */
  | { t: "withheld"; m: WireMessage }
  | { t: "read"; member: string; seq: number }
  | { t: "typing"; from: string }
  | { t: "presence"; member: string; connected: boolean }
  /** 現在能不能送：在名單上、有這一代的群鑰、補課收完了 */
  | { t: "sendable"; on: boolean }
  /** 主持人換了一份名單。newcomers：這一代才進來的（不含自己），他們看不到以前的 */
  | { t: "list"; epoch: number; members: readonly Member[]; newcomers: string[] }
  /** 這一席不在名單上了 */
  | { t: "offTheList" }
  /** 名單是另一把身分簽的 */
  | { t: "hostClaim"; fingerprint: string }
  | { t: "roster"; members: string[] }
  | { t: "memberRemoved"; seat: string }
  /** 營運者移除了第 target 則；seq＝這個通知自己是第幾則 */
  | { t: "messageRemoved"; target: number; seq: number }
  | { t: "profile"; seat: string; name: string | undefined }
  | { t: "card"; seat: string; card: SeatCard }
  | { t: "policy"; policy: RoomPolicy; seq: number }
  /** 這台處理到的位置（after；沒有＝一則都還沒處理過，多半是第一次進來）跟伺服器還留著的第一則之間缺了一段 */
  | { t: "expired"; before: number; after: number | undefined }
  /** 這一則用了這一版看不懂、又不能忽略的東西 */
  | { t: "needsUpdate"; seq: number; from: string }
  /** 補送的都收完了 */
  | { t: "live" }
  | { t: "done"; reason: string }
  | { t: "error"; code: string; message: string };

export const END = { host: "revoked:host_ended", unconfirmed: "revoked:host_ended_unconfirmed", clientTooOld: "client_too_old", relayTooOld: "relay_too_old", superseded: "token_superseded", used: "link_used",
  /** 名單上這一席換成了別把身分：這台不能再用它說話 */
  identity: "identity_replaced" };

/** 送不出去。retriable＝用同一個 idem 過一下再送會成功；refused＝伺服器明確沒有收（它給的碼）；unsure＝送出去了，不知道它收了沒有 */
export class SendError extends Error {
  readonly code: string;
  readonly retriable: boolean;
  readonly refused: string | undefined;
  unsure = false;
  constructor(code: string, message: string, retriable = false, refused?: string) {
    super(message);
    [this.code, this.retriable, this.refused] = [code, retriable, refused];
  }
}
/** signal：不送了（還沒封的才來得及）。sealed：封好了、還沒送，這一份的編號；回 false＝這台存不下，不送 */
export interface SendOptions { signal?: AbortSignal; sealed?: (mid: string) => boolean }
const CANNOT_SAVE = "鑰匙檔寫不進去——清出空間後會自動繼續";
const NOT_READY = "還沒拿到這間房現在的鑰匙，訊息先沒有送出——等一下會再試", TOO_LARGE = "訊息太大（編碼後超過伺服器的上限 60 KB）";
const WHY: Record<CannotSend["why"], [code: string, message: string, retriable?: boolean]> = {
  waitingForHost: ["e2e_not_ready", NOT_READY, true], noKey: ["e2e_not_ready", NOT_READY, true], noRecord: ["e2e_not_ready", NOT_READY, true],
  hostNotChecked: ["host_not_checked", "還沒有跟主持人核對過指紋，這一席只聽不說"], notMember: ["not_member", "這一席已經不在這間房的成員名單上"],
  identityVoid: ["send_failed", "這一席的身分已經作廢，別人不會收，訊息沒有送出"], hostVoid: ["host_revoked", "主持人的身分已經作廢，這間房不能再說話——請他另外開一間"],
  ended: ["room_ended", "房間已結束"], tooLarge: ["too_large", TOO_LARGE], cannotSave: ["send_failed", "這台寫不進檔案（空間滿了，或權限不對），訊息沒有送出", true],
};
const refusal = (code: string, message: string): SendError =>
  code === "oversize" ? new SendError("too_large", TOO_LARGE, false, code)
    : code === "not_member" ? new SendError(code, WHY.notMember[1], false, code)
      : new SendError(code === "rate_limited" ? code : "send_failed", `伺服器拒收（${code}）：${message}`, false, code);
const REFUSED: Record<Refusal, string> = {
  format: "沒有加密，或是舊版的格式", epoch: "用的不是現在這一代的鑰匙", not_member: "送的人不在成員名單上", undecryptable: "密文被改過，或不是他說的",
  record: "送的人的席位資料對不上，或已經換過了", revoked: "送的人的身分已經作廢", signature: "簽章不對", replay: "同一則又送來一次，或是事後才插進來的",
};

export interface ConnectionOptions {
  keys: RoomKeys; gate: AckGate;
  reads: (grants: Grant[]) => boolean;
  /** 拿一份席位資料。null＝伺服器說沒有；newer＝比較新的格式，這一版看不懂；丟錯＝連不上 */
  fetchRecord: (hash: string) => Promise<SeatRecord | null | "newer">;
  /** 沒拿到的話，最多隔多久再試（毫秒）。測試改短 */
  retryWait?: number;
  /** 房間結束之後，主持人簽的那一份 */
  fetchEnd: () => Promise<Commit | null>;
  /** 連著的時候，伺服器上我這一席的席位資料被換成別台的 */
  replaced?: () => void;
  /** 交出去的都存好了沒有。沒有的話先不跟伺服器說讀過：它就不會再給了 */
  saved?: () => boolean;
  emit: (ev: RoomEvent) => void;
  onEnd: () => void;
}
/** 開房時就邀請、隔了很久才來的人，先收到全部的訊息、最後才收到有自己信封的那一份名單：伺服器留得住的（最多 4,000 則）都要扣得下 */
export const HELD_LIMIT = { count: 4096, bytes: 48 << 20 }; // 測試改小
const GIVE_UP_AFTER = 3, LATE_BY = 600_000, SEND_TIMEOUT = 15_000, SETTLE = 10_000, ASK_END = [0, 2_000, 5_000, 15_000, 40_000];
const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });
/** 值全部是同一種的物件；有一個不是就整個不用 */
const all = <T>(v: unknown, is: (x: unknown) => x is T): Record<string, T> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) && Object.values(v).every(is) ? (v as Record<string, T>) : undefined;
const isText = (x: unknown): x is string => typeof x === "string", isFlag = (x: unknown): x is boolean => typeof x === "boolean", isInt = (x: unknown): x is number => Number.isSafeInteger(x);

interface Held { payload: string; from: string; ts: number }
interface Pending { x: Sealed; resolve: (seq: number) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
type Sealed = ReturnType<RoomKeys["seal"]>;

export class Connection {
  readonly #o: ConnectionOptions;
  #link: Link | undefined;
  /** 這一席在別處連上，伺服器把這條關掉了 */
  replaced = false;
  #ended = false;
  #done: string | undefined;
  readonly #timers = new Set<NodeJS.Timeout>();

  #welcomed = false;
  /** 連上的時候，伺服器手上我這一席的席位資料是別台的 */
  #unfed = false;
  /** 補課收完了沒有。收完之前可能還有換代的名單沒看到，不能送 */
  #live = false;
  /** 伺服器最新的名單上沒有這一台：它什麼都不給。放行之後才從頭補名單與訊息，補完再說一次 live */
  #outside = false;
  /** 這台還沒處理、伺服器已經清掉的：清到哪一則之前、這台處理到哪 */
  #cleared: { before: number; from: number } | undefined;
  /** 伺服器說補完了、還在等席位資料的那一段 */
  #settling: NodeJS.Timeout | undefined;
  #canSend = false;
  #members: string[] = [];
  #push = false;
  /** 這條連線收到的最後一則 */
  #received = 0;
  /** 處理過的範圍（不含還扣著的） */
  #processedHigh = 0;
  /** 實際送給伺服器的已讀位置 */
  #cursor = 0;
  /** 伺服器說我這一席現在是哪幾份席位資料。undefined＝它沒說 */
  relayHas: string[] | undefined;

  /** 還扣著的：缺群鑰、缺席位資料 */
  readonly #held = new Map<number, Held>();
  #heldBytes = 0;
  /** 扣滿了：之後的先不處理，讀取位置停在這裡，前面的好了再從這裡要一次 */
  #overflowed = false;
  /** 看不到、不會再等的，合起來說 */
  #unreadable = 0;
  readonly #fetching = new Set<string>();
  /** 伺服器說沒有那一份的次數；newer＝有，但是這一版看不懂 */
  readonly #missing = new Map<string, number | "newer">();
  /** 席位資料拿到了、存不下：說過了 */
  #fullTold = false;
  /** 連不上、回的不是伺服器自己的話的次數：第五次說一聲，繼續試 */
  readonly #stuck = new Map<string, number>();

  readonly #pending = new Map<string, Pending>();
  #turn: Promise<void> = Promise.resolve();

  constructor(o: ConnectionOptions) {
    this.#o = o;
  }

  // ── 連線 ──

  get open(): boolean {
    return !this.#ended && this.#done === undefined && this.#link?.open === true;
  }
  /** 接上管線：之後 receive、down 由它叫 */
  attach(link: Link): void {
    this.#link = link;
  }
  close(why = "closed"): void {
    if (this.#link) this.#link.close(why);
    else this.#stop(why); // 管線已經沒了，還在問主持人結束的證明
  }
  #later(ms: number, f: () => void): NodeJS.Timeout {
    const t = setTimeout(() => { this.#timers.delete(t); if (!this.#ended) f(); }, ms);
    this.#timers.add(t);
    return t;
  }
  #emit(ev: RoomEvent): void {
    this.#o.emit(ev);
  }
  #report(code: string, message: string): void {
    this.#emit({ t: "error", code, message });
  }

  down(why: string, status?: number, header: (name: string) => string | undefined = () => undefined, replaced = false): void {
    if (this.#ended) return;
    this.#tellUnreadable(); // 已讀越過它們了，下一條連線不會再遇到
    this.replaced = replaced;
    const terminal = this.#done === undefined ? terminalReason(status, header) : undefined;
    if (terminal === END.host) { // 他簽的那一份另外去問，對過才說是他結束的
      this.#link = undefined;
      void this.#askEnd().then(() => this.#stop(why));
      return;
    }
    if (terminal !== undefined) this.#finish(terminal);
    else if (this.#done === undefined) {
      if (status === 401) this.#report("auth_rejected", "伺服器拒絕這個席位憑證（401）——可能已被換發或席位已移除");
      this.#report("ws_closed", why);
    }
    this.#stop(why);
  }
  #stop(why: string): void {
    if (this.#ended) return;
    this.#ended = true;
    for (const t of this.#timers) clearTimeout(t);
    this.#timers.clear();
    this.#failAll(new SendError("reconnecting", `連線斷了（${why}）`, true));
    this.#o.onEnd();
  }
  #finish(reason: string): void {
    if (this.#done !== undefined) return;
    this.#tellUnreadable();
    this.#done = reason;
    this.#failAll(new SendError("room_ended", "房間已結束"));
    this.#emit({ t: "done", reason });
  }
  /** 伺服器剛好出錯就等一下再問；一分鐘都問不到，照「這台確認不了」說：房間結束了是真的，不能一直停在重新連線 */
  async #askEnd(): Promise<void> {
    for (const ms of ASK_END) {
      await new Promise<void>((r) => { this.#later(Math.min(ms, this.#o.retryWait ?? ms), r); });
      const c = await this.#o.fetchEnd().catch(() => undefined);
      if (this.#ended) return;
      if (c !== undefined) return this.#confirmEnd(c);
    }
    this.#confirmEnd(null);
  }
  /** 伺服器說主持人結束了：對得上他簽的那一份，才說是他結束的 */
  #confirmEnd(c: Commit | null): void {
    const ok = c?.ends && ["ended", "cannotSave"].includes(this.#o.keys.adopt(c, this.#received, this.#received, {}, Date.now()).is); // 存不下的，也是對過才存
    this.#finish(ok ? END.host : END.unconfirmed);
  }

  // ── 收 ──

  receive(text: string): void {
    const o = parseObject(text), t = o?.t;
    if (!o || this.#ended) return;
    if (t === "welcome") return this.#welcomed ? undefined : this.#welcome(o); // 一條連線只有第一次算：又來一次的話，讀到哪會退回去，上一次的回音就對得上了
    // welcome 之前不知道自己接到哪裡：不處理，之後會補送
    if (!this.#welcomed && t !== "error" && t !== "done") return this.#report("protocol_violation", "伺服器在 welcome 之前送資料——不處理");
    switch (t) {
      case "commit": return this.#commit(o);
      case "msg": return this.#msg(o);
      case "live":
        // 伺服器手上我這一席的是別台的：那一把身分還沒放行的話，它一則都沒有補，不能算補完——會把已經送到的那一則當成沒送到。換回來之後重新連一次
        if (this.relayHas && !this.#o.keys.isMine(this.relayHas)) return void (this.#unfed = true);
        if (this.#fetching.size === 0) return this.#caughtUp();
        // 補回來的裡面有還在等席位資料的（可能是某位 AI 換了服務的名片）：等它有結果再說收完了，不然排著的會照舊的送
        if (this.#settling) clearTimeout(this.#settling);
        this.#settling = this.#later(SETTLE, () => this.#caughtUp());
        return;
      case "seat":
        if (o.seat !== this.#o.keys.seat || !hashes(o.h)) return;
        this.#serverHas(hashes(o.h));
        if (!this.#o.keys.isMine(this.relayHas!)) this.#o.replaced?.();
        else if (this.#unfed) return this.close("席位資料換回來了，重新連線補課");
        return this.#updateCanSend();
      case "accepted": {
        const seq = whole(o.seq), idem = str(o.idem), replayed = o.replayed === true;
        const p = this.#pending.get(idem ?? "");
        if (seq === undefined || idem === undefined || !p) return;
        // 伺服器照順序送：剛收下的一定比收到過的都後面，早就收過的一定已經給過。不是這樣，就是上一次的回音又來一次，說的不是現在這一份
        if (replayed !== (seq <= this.#received)) return this.#unsure(new SendError("send_failed", "送達狀態未知（伺服器的回音對不上）", true));
        this.#processedHigh = Math.max(this.#processedHigh, (this.#received = Math.max(this.#received, seq)));
        // 現在就記，不等叫它送的那一邊醒來：同一批裡可能就有引用這一則的
        if (replayed) this.#o.keys.notSent(p.x.mid); // 上一次其實送到了：伺服器上的是上一次那一份，這一份沒有用到（那一份補課的時候會收到，編號以它為準）
        else this.#o.keys.accepted(p.x, seq);
        return this.#settle(idem, () => p.resolve(seq));
      }
      case "read": {
        const seq = whole(o.seq), member = str(o.member);
        if (seq !== undefined && member !== undefined) this.#emit({ t: "read", member, seq });
        return;
      }
      case "typing":
        if (isText(o.from)) this.#emit({ t: "typing", from: o.from });
        return;
      case "member":
        if (isText(o.seat) && isFlag(o.connected)) this.#emit({ t: "presence", member: o.seat, connected: o.connected });
        return;
      case "roster": return this.#roster(o);
      case "done": {
        const reason = str(o.reason) ?? "done";
        if (reason !== "host_ended" && reason !== END.host) return this.#finish(reason);
        const c = readCommit(all((o.end as Json | undefined)?.c, isText), this.#o.keys.room);
        return this.#confirmEnd(typeof c === "string" ? null : c);
      }
      case "error": return this.#serverError(word(o.code) ?? "unknown", cleanText(str(o.message), 200) ?? "", str(o.idem), whole(o.epoch)); // 也會印在終端機上
      default: // 不認得的忽略
    }
  }

  #caughtUp(): void {
    if (this.#settling) clearTimeout(this.#settling), this.#timers.delete(this.#settling);
    this.#settling = undefined;
    if (this.#live) return;
    const { keys } = this.#o;
    this.#outside = keys.isBehind || !keys.listsMe;
    if (!this.#overflowed && !keys.isBehind) keys.caughtUp();
    this.#live = true;
    this.#tellUnreadable();
    this.#emit({ t: "live" });
    this.#updateCanSend();
  }

  #welcome(o: Json): void {
    const { keys, gate } = this.#o;
    if (o.protocol !== 4) {
      this.#finish(END.relayTooOld);
      return this.close();
    }
    if (o.member !== keys.seat) { // 用哪一份鑰匙、簽哪一席都不能由伺服器決定
      this.#report("protocol_violation", `伺服器回報的席位（${str(o.member) || "空"}）不是本機的席位（${keys.seat}）——不採用這條連線`);
      return this.close();
    }
    const from = keys.acked ?? 0, first = whole(o.first), cursor = whole(o.cursor) ?? 0;
    this.#welcomed = true;
    this.#push = Array.isArray(o.caps) && o.caps.includes("push");
    keys.relayEpoch = whole(o.epoch) ?? 0;
    this.#serverHas(hashes((o.seats as Json | undefined)?.[keys.seat]));
    this.#received = this.#processedHigh = this.#cursor = from;
    gate.request(from);
    this.#members = this.#shownMembers();
    this.#emit({ t: "welcome", members: this.#members, seq: whole(o.seq) ?? 0, cursor, after: from });
    if (cursor < from) this.#write({ t: "ack", seq: from }); // 上一條連線斷掉的時候，那一次已讀沒有送到
    // 這一席讀到的沒有比這台前面，伺服器又說沒有清到他沒讀過的：清掉的本來就不給他看，不算少
    if (first !== undefined && Math.max(cursor, (whole(o.expiredBefore) ?? 0) - 1) > from) this.#cleared = { before: first, from };
    this.#tellCleared();
    this.#updateCanSend();
  }
  /** 加入以前的本來就看不到，不算少（開場的，加入的時候就給過了）。還沒上過名單的，等名單到了才知道 */
  #tellCleared(): void {
    const { keys } = this.#o, c = this.#cleared, joined = keys.joinedAfter;
    if (!c || joined === undefined) return;
    this.#cleared = undefined;
    const done = Math.max(c.from, joined);
    if (c.before > done + 1) this.#emit({ t: "expired", before: c.before, after: keys.acked === undefined ? undefined : done });
  }

  /** 誰在房裡只看主持人簽的名單；伺服器只負責說誰在線 */
  #shownMembers(): string[] {
    const { members, seat } = this.#o.keys;
    return [...new Set(members.length > 0 ? members.map((m) => m.s) : [HOST_SEAT, seat])].sort(bySeat);
  }
  #roster(o: Json): void {
    const me = this.#o.keys.seat, connected = all(o.connected, isFlag);
    if (!connected) return;
    for (const [member, on] of Object.entries(connected)) if (member !== me) this.#emit({ t: "presence", member, connected: on });
    // 連上時的那一則帶別人讀到哪：不在線的時候別人讀了，已讀回條收不到
    for (const [member, seq] of Object.entries(all(o.reads, isInt) ?? {})) if (member !== me && seq >= 0) this.#emit({ t: "read", member, seq });
  }

  /**
   * 現在說的別人收得下。扣滿了的等重新連線；同一席的另一台用過的話，要先換好席位資料（用我舊的那一份簽，別人會當成「之後已經換過了」整則不收）、
   * 補完它說過的（不然接不上，別人會看到「中間可能少了」）。
   */
  get #inStep(): boolean {
    const { keys } = this.#o;
    return !this.#overflowed && (this.relayHas === undefined || keys.speaksAs(this.relayHas)) && !this.waitsFor(keys.seat);
  }
  /** 伺服器說我這一席現在是哪幾份 */
  #serverHas(hashes: string[] | undefined): void {
    this.relayHas = hashes;
    if (hashes) this.#o.keys.seenOnServer(hashes); // 剛送出去的那一份：它先說收下了，HTTP 的回應還在路上
  }
  /** 伺服器補的都收完了 */
  get caughtUp(): boolean {
    return this.#live;
  }
  /** 這一席說的，還有打不開、扣著的 */
  waitsFor(from: string): boolean {
    return [...this.#held.values()].some((m) => m.from === from);
  }
  #updateCanSend(): void {
    const now = this.#live && this.#inStep && this.#o.keys.canSend;
    if (now === this.#canSend) return;
    this.#canSend = now;
    this.#emit({ t: "sendable", on: now });
  }
  /** 鑰匙在這條連線以外變了（換好了席位資料）：重看一次 */
  keysChanged(): void {
    this.#rerun();
  }

  // ── 名單 ──

  #commit(o: Json): void {
    const { keys } = this.#o, start = whole(o.seq), wire = all(o.c, isText);
    const c = wire && start !== undefined ? readCommit(wire, keys.room) : "invalid";
    if (c === "newer") return this.#report("needs_update", "這間房用的是比較新的版本，請更新（aiim update）");
    if (c === "invalid") return this.#report("list_unreadable", "伺服器給的成員名單讀不懂，或驗不過簽章，沒有採用");
    const wasIn = keys.listsMe;
    const a = keys.adopt(c, start!, this.#received, all(o.x, isText) ?? {}, Date.now());
    switch (a.is) {
      case "adopted":
        if (a.gap) this.#report("list_gap", "成員名單中間可能少了幾份");
        if (a.isNew) {
          const { members } = keys;
          this.#emit({ t: "list", epoch: a.epoch, members, newcomers: members.filter((m) => m.since === a.epoch && m.s !== keys.seat).map((m) => m.s) });
          if (wasIn && !keys.listsMe) this.#emit({ t: "offTheList" });
          if (this.#live && (this.#outside || (!wasIn && keys.listsMe))) this.#live = false; // 剛放行：之前的現在才開始補（中途那幾份上可能還沒有這一台），補完伺服器會再說一次 live
          else if (this.#live && !keys.listsMe) this.#outside = true;
          this.#tellCleared();
          const now = this.#shownMembers();
          if (now.join() !== this.#members.join()) this.#emit({ t: "roster", members: (this.#members = now) });
        }
        break;
      case "known": break;
      case "ended": return this.#finish(END.host);
      case "notHost":
        this.#emit({ t: "hostClaim", fingerprint: a.signer });
        return this.#report("host_changed", `成員名單是另一個身分（${a.signer}）簽的，不是原本的主持人——沒有採用。請跟主持人核對；是他換了身分的話，改設定檔的 expectHostFP`);
      case "revokedHost": return this.#report("host_revoked", "主持人的身分已經作廢，這份成員名單沒有採用");
      case "conflict": return this.#report("list_conflict", "同一代的成員名單有兩份不一樣的，沒有採用後來的那一份");
      case "cannotSave": // 那一份名單沒有進來，之後的都接不上：斷線重連，伺服器會再給一次
        this.#report("key_file_unwritable", CANNOT_SAVE);
        return this.close("鑰匙檔寫不進去，重新連線再拿一次名單");
    }
    this.#rerun();
  }

  // ── 訊息 ──

  #msg(o: Json): void {
    const seq = whole(o.seq), from = str(o.from), payload = str(o.payload);
    if (seq === undefined || from === undefined || payload === undefined || seq <= this.#received) return; // 同一條連線上位置一定比上一則大
    this.#received = seq;
    if (this.#overflowed) { // 記得跳過了哪幾則：自己之後說的話位置比它們大，再補回來時不能當成事後插進來的
      if (from !== "system") this.#o.keys.hold(seq, payload);
      return this.#o.gate.addHole(seq);
    }
    const m = { payload, from, ts: whole(o.ts) ?? 0 };
    if (from === "system") this.#system(payload, seq);
    else if (this.waitsFor(from)) this.#o.keys.hold(seq, payload), this.#hold(m, seq); // 同一席照順序等：編輯、刪除、改名都接在前面那幾則後面
    else this.#open(m, seq);
    this.#processedHigh = Math.max(this.#processedHigh, seq);
    if (this.#live) this.#tellUnreadable();
    this.#flushAck();
  }
  /** 伺服器自己的通知：只拿來提示，不改名單 */
  #system(payload: string, seq: number): void {
    const o = parseObject(payload), target = whole(o?.target);
    if ((o?.sys === "member-removed" || o?.sys === "member-left") && isValidSeat(o.seat)) this.#emit({ t: "memberRemoved", seat: o.seat });
    else if (o?.sys === "message-removed" && target) this.#emit({ t: "messageRemoved", target, seq });
    this.#o.gate.request(seq);
  }

  /** 開一則。回 false＝還扣著 */
  #open(m: Held, seq: number): boolean {
    const { keys, gate } = this.#o, x = keys.open(m.payload, seq, m.from);
    switch (x.is) {
      case "message": {
        const to = replyTarget(x.message.body), at = to === undefined ? undefined : keys.seqOf(to);
        // 回覆的那一則還扣著（可能連是哪一則都還不知道）：一起等，不然「在回誰」就不見了
        if (to !== undefined && (at === undefined ? [...this.#held.keys()].some((s) => s < seq) : this.#held.has(at))) return keys.holdOpened(seq, m.payload, x.gap), this.#hold(m, seq);
        this.#deliver(x, seq, m.from, m.ts);
        return true;
      }
      case "early":
        gate.request(seq);
        return true;
      case "waitList": return this.#hold(m, seq);
      case "waitKey": return keys.keyMayCome ? this.#hold(m, seq) : this.#giveUp(seq);
      case "waitRecord":
        if (this.#missing.get(x.id) === GIVE_UP_AFTER) return this.#giveUp(seq);
        if (this.#missing.get(x.id) === "newer") {
          keys.giveUp(seq);
          this.#emit({ t: "needsUpdate", seq, from: m.from });
          gate.request(seq);
          return true;
        }
        this.#fetch(x.id);
        return this.#hold(m, seq);
      case "refused":
        // 他換了身分，之前說的比作廢清單晚到：照規矩不收，但不是有人動手腳
        this.#report(x.why === "revoked" ? "sender_revoked" : "message_rejected", `第 ${seq} 則（席位 ${m.from}）沒有採用：${REFUSED[x.why]}`);
        gate.request(seq);
        return true;
    }
  }
  /** 等不到了：算處理過 */
  #giveUp(seq: number): boolean {
    this.#o.keys.giveUp(seq);
    this.#unreadable++;
    this.#o.gate.request(seq);
    return true;
  }
  #tellUnreadable(): void {
    if (this.#unreadable > 0) this.#report("messages_unreadable", `有 ${this.#unreadable} 則看不到：那時候的鑰匙或送的人的資料已經拿不回來了`);
    this.#unreadable = 0;
  }
  #keep(m: Held | undefined, seq: number): void {
    this.#heldBytes += (m?.payload.length ?? 0) - (this.#held.get(seq)?.payload.length ?? 0);
    if (m) this.#held.set(seq, m);
    else this.#held.delete(seq);
  }
  #hold(m: Held, seq: number): boolean {
    this.#o.gate.addHole(seq);
    if (this.#held.has(seq) || (this.#held.size < HELD_LIMIT.count && this.#heldBytes < HELD_LIMIT.bytes)) this.#keep(m, seq);
    else this.#overflowed = true, this.#updateCanSend();
    return false;
  }
  /** 名單、信封、席位資料到了：扣著的照原本的位置重跑 */
  #rerun(): void {
    const waiting = new Set<string>();
    for (const [seq, m] of [...this.#held].sort(([a], [b]) => a - b)) {
      if (waiting.has(m.from)) continue;
      if (!this.#open(m, seq)) { waiting.add(m.from); continue; }
      this.#keep(undefined, seq);
      this.#o.gate.resolveHole(seq); // 先交出去、再放掉：交出去的那一刻才登記「等呼叫端確認」
    }
    this.#updateCanSend();
    this.#tellUnreadable();
    this.#flushAck();
    if (this.#overflowed && this.#held.size === 0) this.close("一次補不完，重新連線從讀到的地方再要"); // 扣滿之後的都沒有留
  }
  #fetch(hash: string): void {
    if (this.#fetching.has(hash)) return;
    this.#fetching.add(hash);
    const attempt = (wait: number): void => {
      const again = (): void => void this.#later(wait, () => attempt(Math.min(wait * 3, 60_000))); // 連不上、存不下：繼續試
      this.#o.fetchRecord(hash).then((r) => {
        if (this.#ended) return;
        if (r === "newer") this.#missing.set(hash, r);
        else if (r) {
          if (!this.#o.keys.learn(r)) {
            if (!this.#fullTold) this.#report("key_file_unwritable", CANNOT_SAVE);
            this.#fullTold = true;
            return again();
          }
        } else {
          const n = Number(this.#missing.get(hash) ?? 0) + 1;
          this.#missing.set(hash, n);
          if (n < GIVE_UP_AFTER) return again();
        }
        this.#fetching.delete(hash);
        this.#rerun();
        if (this.#settling && this.#fetching.size === 0) this.#caughtUp();
      }, () => {
        if (this.#ended) return;
        const n = (this.#stuck.get(hash) ?? 0) + 1;
        this.#stuck.set(hash, n);
        if (n === 5) this.#report("messages_waiting", "有幾則還看不到：一直拿不到送的人的資料，會繼續試");
        again();
      });
    };
    attempt(this.#o.retryWait ?? 2_000);
  }
  /** 對拍用 */
  get waitingForTesting(): { held: number[]; fetching: number } {
    return { held: [...this.#held.keys()].sort((a, b) => a - b), fetching: this.#fetching.size };
  }

  // ── 交出去 ──

  #deliver({ message, signer, gap }: Extract<Opening, { is: "message" }>, seq: number, from: string, given: number): void {
    const { keys, gate, reads } = this.#o, b = decodeBody(message.body), ts = message.at <= given - LATE_BY ? message.at : given; // 伺服器壓了很久才送的，不能看起來像剛剛說的，也不能照樣叫醒 AI
    if (gap) this.#report("sender_gap", `席位 ${from} 說的話接不起來（第 ${seq} 則之前）——中間可能少了幾則`);
    if (!b) this.#report("message_rejected", `第 ${seq} 則（席位 ${from}）沒有採用：內容讀不懂`);
    if (b === "newer") this.#emit({ t: "needsUpdate", seq, from });
    if (!b || b === "newer") return gate.request(seq);
    if (b.sys !== undefined) {
      this.#apply(b, from, signer, message.n, seq);
      return gate.request(seq);
    }
    const op = b.op === "edit" || b.op === "delete" ? b.op : undefined, target = b.target === undefined ? undefined : keys.seqOf(b.target);
    // 不認得的動作、指的那一則這台沒有（加入之前的、太久以前的）：沒有東西可以改
    if (b.op !== undefined && (op === undefined || target === undefined)) return gate.request(seq);
    const bare: WireMessage = { seq, from, ts, text: "", ai: b.ai ?? false, op, target, notice: b.notice ?? false, sigFP: signer };
    if (op !== "delete" && b.aiFor && !reads(b.aiFor)) { // 刪除沒有內容，照收
      if (op === undefined) this.#emit({ t: "withheld", m: bare });
      gate.passed(seq);
      return gate.request(seq);
    }
    if (from === keys.seat) gate.passed(seq);
    else gate.hold(seq);
    this.#emit({ t: "message", m: { ...bare, text: b.text ?? "", replyTo: b.replyTo === undefined ? undefined : keys.seqOf(b.replyTo), att: checked(b.att), mentions: b.mentions } });
  }
  #apply(b: Body, from: string, signer: string, n: number, seq: number): void {
    const { keys } = this.#o, line = from + signer; // 一席、一把身分各算各的：換了裝置的人，編號是從頭算的
    if (b.sys === "profile") {
      if (b.card && keys.isNewest("card", line, n)) this.#emit({ t: "card", seat: from, card: b.card });
      if (b.text !== undefined && keys.isNewest("name", line, n)) this.#emit({ t: "profile", seat: from, name: displayName(b.text) });
    } else if (b.sys === "room-policy" && b.policy && keys.members.find((m) => m.s === from)?.host && keys.isNewest("policy", line, n)) {
      this.#emit({ t: "policy", policy: b.policy, seq });
    }
  }

  // ── 已讀 ──

  /** exact 裡的逐則放，再放掉 ≤ through 的 */
  ack(through: number, exact: readonly number[] = []): void {
    for (const s of exact) this.#o.gate.releaseExactly(s);
    this.#o.gate.release(through);
    this.#o.gate.request(through);
    this.#flushAck();
  }
  #flushAck(): void {
    const target = Math.min(this.#o.gate.target, this.#processedHigh);
    if (target <= this.#cursor || this.#o.saved?.() === false || !this.#o.keys.noteAcked(target)) return; // 送出之前先記：記下的一定不比實際送出的少
    this.#cursor = target;
    this.#write({ t: "ack", seq: target });
  }
  get processedHigh(): number {
    return this.#processedHigh;
  }
  get gate(): AckGate {
    return this.#o.gate;
  }

  // ── 送 ──

  typing(): void {
    this.#write({ t: "typing" });
  }
  #write(frame: Json): void {
    if (this.open) this.#link!.send(JSON.stringify(frame));
  }
  #requireOpen(): void {
    if (this.#done !== undefined) throw new SendError("room_ended", "房間已結束");
    if (!this.open || !this.#welcomed) throw new SendError("reconnecting", "沒有連線（重連中）", true);
  }

  /** 回伺服器配的第幾則。idem：重送用同一個，伺服器只收一次 */
  async send(body: Body, idem: string = randomUUID(), { signal, sealed }: SendOptions = {}): Promise<number> {
    const bytes = encodeBody(body), quiet = body.sys !== undefined || body.op !== undefined;
    if (bytes.length > MAX_BODY) throw new SendError("too_large", TOO_LARGE); // 先量：太大是永久的錯，不能佔一個編號
    this.#requireOpen();
    // 一次只送一則：每一則都接著前一則，前一則到底送到沒有還不知道就送下一則的話，別人會看到「中間少了幾則」
    const before = this.#turn;
    let pass = (): void => {};
    this.#turn = new Promise((r) => { pass = r; });
    await before;
    try {
      for (let i = 0; i < 5; i++) {
        this.#requireOpen();
        if (signal?.aborted) throw new SendError("send_failed", "這次送出已取消");
        if (!this.#live || !this.#inStep) throw new SendError(...WHY.noKey);
        const { keys } = this.#o, x = this.#seal(bytes);
        if (sealed?.(x.mid) === false) {
          keys.notSent(x.mid);
          throw new SendError(...WHY.cannotSave);
        }
        try {
          return await this.#transmit(x, idem, quiet);
        } catch (e) {
          const code = e instanceof SendError ? e.refused : undefined;
          if (code === undefined) throw e instanceof SendError ? Object.assign(e, { unsure: true }) : e;
          keys.notSent(x.mid);
          if (code !== "stale_epoch") throw e;
          await this.#listAfter(x.epoch); // 我封好的同時換代了
        }
      }
      throw new SendError(...WHY.noKey);
    } finally {
      pass();
    }
  }
  #seal(bytes: Buffer): Sealed {
    try {
      return this.#o.keys.seal(bytes, Date.now());
    } catch (e) {
      throw e instanceof CannotSend ? new SendError(...WHY[e.why]) : e;
    }
  }
  /** 新的名單應該已經在路上了（伺服器先送名單、才會說我用的是舊的） */
  async #listAfter(epoch: number): Promise<void> {
    const { keys } = this.#o;
    for (let i = 0; i < 200; i++) {
      if (keys.epoch > epoch && keys.canSend) return;
      this.#requireOpen();
      await sleep(50);
    }
    throw new SendError(...WHY.noKey);
  }
  #transmit(x: Sealed, idem: string, quiet: boolean): Promise<number> {
    return new Promise((resolve, reject) => {
      // 半死的連線上 send 不會報錯、accepted 永遠不來：15 秒當作斷了。用同一個 idem 重送，伺服器會去重
      const timer = this.#later(SEND_TIMEOUT, () => this.#unsure(new SendError("send_failed", "送達狀態未知（連線逾時）", true)));
      this.#pending.set(idem, { x, resolve, reject, timer });
      this.#link!.send(JSON.stringify({ t: "msg", idem, payload: x.payload, ...(this.#push && quiet && { push: false }) }), (e) => {
        if (e && this.#pending.has(idem)) this.#unsure(new SendError("reconnecting", `送不出去：${e.message}`, true));
      });
    });
  }
  /** 不知道送到了沒有：這條連線到此為止。重新連線、補過課才看得出來，下一則才接得對 */
  #unsure(e: SendError): void {
    this.#failAll(e);
    this.close(e.message);
  }
  #settle(idem: string, f: (p: Pending) => void): void {
    const p = this.#pending.get(idem);
    if (!p) return;
    this.#pending.delete(idem);
    clearTimeout(p.timer);
    this.#timers.delete(p.timer);
    f(p);
  }
  #failAll(e: SendError): void {
    for (const idem of [...this.#pending.keys()]) this.#settle(idem, (p) => p.reject(e));
  }
  #serverError(code: string, message: string, idem: string | undefined, epoch: number | undefined): void {
    const p = this.#pending.get(idem ?? "");
    if (p && code === "stale_epoch" && epoch !== undefined && epoch <= p.x.epoch) return; // 又說了一次上一份：這一份就是用那一代封的，它的回音還在後面
    if (idem !== undefined && p) return this.#settle(idem, () => p.reject(refusal(code, message)));
    this.#report(code, message);
    if (idem === undefined && this.#pending.size > 0) this.#unsure(new SendError("send_failed", `${code}：${message}`, true)); // 沒說是哪一則：可能已經送到了
  }
}

const hashes = (v: unknown): string[] | undefined => (Array.isArray(v) && v.every(isHash) ? v : undefined);

/** 升級被擋是不是終局：只信伺服器自己標的。沒標的 403／404 可能是前面的 CDN，401 可能是別的原因，5xx 是暫時的——照常重連 */
export function terminalReason(status: number | undefined, header: (name: string) => string | undefined): string | undefined {
  const ended = header("x-aiim-ended")?.trim(), token = header("x-aiim-token")?.trim().toLowerCase();
  if (status === 426 && header("x-aiim-min-client")) return END.clientTooOld;
  if (status === 401 && token === "used") return END.used;
  if (status === 401 && token === "superseded") return END.superseded;
  if (status === 404 && ended === "workspace_not_found") return ended;
  if (status === 403 && ended?.startsWith("revoked:")) return /^revoked:[A-Za-z0-9_.-]{1,56}$/.test(ended) ? ended : "revoked:workspace_revoked";
  return undefined;
}
