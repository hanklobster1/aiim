// 這一席在這間房的鑰匙（協定 v4 第 5–8 章，成員的那一半）：收名單、開信封、封訊息、驗訊息。對照 RoomKeys.swift，檔案的格式也一樣：
// 同一席換成 App 裡那一個執行檔（或換回來），接著用同一份。
//
// 每個動作都是同步的，從頭做到尾才輪到下一個：不會檢查完、用之前剛好換了鑰匙。連線、重試、顯示的文字都不在這裡。
// 改過的狀態先寫進檔案才算數；寫不進去，手上的不動。
import fs from "node:fs";
import path from "node:path";
import { b64, parseObject } from "../bytes.ts";
import { IdentityKey, hash32, joinProof, KemKey, kid, MessageKey, verifyMessage } from "../crypto/suite1.ts";
import { readPrivate, writePrivate } from "../state/files.ts";
import * as o from "./objects.ts";
import { SeenMessages } from "./seen.ts";

// ── 存在檔裡的（位元組都是 B64）──
interface Epoch {
  id: string; at: number; members: o.Member[]; kid: string; ends: boolean;
  /** 這一代從這一則之後開始 */
  start: number;
  /** 伺服器說的那個位置（start 取小的，中間沒給我看的就看不出來了） */
  said?: number;
  key?: string;
  /** 被下一代取代的時間 */
  replacedAt?: number;
  /** 簽這一份的身分 */
  by?: string;
}
export interface Own { record: o.Wire; id: string; fingerprint: string; at: number; kem: string; message: string }
interface Known {
  s: string; fp: string; key: string; at: number;
  /** 第一次用它簽的那一則：在它之後，更舊的那一份簽的不收 */
  used?: number;
}
export interface Saved {
  epochs: Record<string, Epoch>;
  own?: Own;
  /** 做好了、還不知道伺服器收了沒有 */
  next?: Own;
  /** 現在那一份還沒過期也要換 */
  renew?: boolean;
  oldKems: { id: string; kem: string; until: number }[];
  records: Record<string, Known>;
  /** 認定的主持人（指紋）。hostChecked＝邀請連結寫的、或使用者核對過的 */
  host?: string;
  hostChecked: boolean;
  /** 連結、設定檔上次寫的是哪一把 */
  given?: string;
  /** 邀請連結裡這一席的密碼 */
  invite?: string;
  /** 伺服器說它手上那一份更新：下一份的時間要比這個大 */
  recordFloor?: number;
  n: number;
  prev: string;
  /** 上一則還不知道送到了沒有時，它前面那一則 */
  before?: string;
  /** Swift 版才用得到的，原樣留著 */
  agents: object;
}
const KEEP = 90 * o.DAY, KEEP_OLD_KEM = 14 * o.DAY;
/** 一席最多留幾份席位資料：要比伺服器留的（256）多，不然剛拿回來要用的那一份又被擠掉，會一直重拿 */
const RECORDS_PER_SEAT = 300;
const bin = (s: string): Buffer => Buffer.from(s, "base64");
const hexOf = (s: string): string => bin(s).toString("hex"), ofHex = (s: string): string => Buffer.from(s, "hex").toString("base64");
const digest = (payload: string): string => hash32(Buffer.from(payload)).toString("hex");
const isRecord = (v: unknown): boolean => typeof v === "object" && v !== null && !Array.isArray(v);
function readSaved(text: string): Saved | undefined {
  const s = parseObject(text) as Saved | null;
  return s && isRecord(s.epochs) && isRecord(s.records) && Array.isArray(s.oldKems) && typeof s.n === "number" && typeof s.prev === "string" ? s : undefined;
}

export type Adoption =
  /** gap＝跟手上那一份接不起來，中間可能少了幾份 */
  | { is: "adopted"; epoch: number; isNew: boolean; hasKey: boolean; gap: boolean }
  | { is: "known" | "ended" | "conflict" | "revokedHost" | "cannotSave" }
  | { is: "notHost"; signer: string };
export type Refusal = "format" | "epoch" | "not_member" | "undecryptable" | "record" | "revoked" | "signature" | "replay";
export type Opening =
  | { is: "message"; message: o.Message; signer: string; gap: boolean }
  /** early＝加入之前的，本來就看不到 */
  | { is: "early" | "waitList" }
  | { is: "waitKey"; epoch: number }
  | { is: "waitRecord"; id: string }
  | { is: "refused"; why: Refusal };
/** 不能送的原因 */
export class CannotSend extends Error {
  readonly why: "waitingForHost" | "ended" | "noRecord" | "notMember" | "hostNotChecked" | "noKey" | "tooLarge" | "cannotSave" | "identityVoid" | "hostVoid";
  constructor(why: CannotSend["why"]) {
    super(why);
    this.why = why;
  }
}
/** 寫不進鑰匙檔 */
export class CannotSave extends Error {}
/** 還說不了話，卡在哪裡 */
export type Waiting = "identityVoid" | "hostRevoked" | "hostChanged" | "hostUnchecked" | "clockWrong" | "waitingForHost" | "waitingForKey" | "removed" | "replaced";

export class RoomKeys {
  readonly room: string;
  readonly seat: string;
  #state: Saved = { epochs: {}, oldKems: [], records: {}, hostChecked: false, n: 0, prev: b64(Buffer.alloc(32)), agents: {} };
  #text = "";
  #file: string | undefined;
  /** 手上有一個更正還沒存進檔案 */
  #unsaved = false;
  readonly #revoked: (fp: string) => boolean;
  readonly #seen: SeenMessages;
  /** 每一席、每一把身分的最後一則（這次開著才記）：看得出中間少了幾則 */
  readonly #tails = new Map<string, { seq: number; mid: string; epoch: number }>();
  readonly #gaps = new Set<number>();
  /** 每一席、每一種通知（名字、名片、房規）最後套用的那一則的 n。重新連線會從已讀位置重播，舊的不能蓋掉新的 */
  readonly #applied = new Map<string, number>();
  /** 有人提出來的新主持人身分（不是認定的那一把簽的名單） */
  claimedHost: string | undefined;
  /** 還不認得主持人的時候，收到一份已經作廢的身分簽的名單 */
  #voidHost = false;
  /** 伺服器說這台的時間不準，不收自己的席位資料 */
  clockIsWrong = false;
  /** 伺服器那邊是第幾代（連上時它說的） */
  relayEpoch = 0;

  /** dir 沒給＝只放記憶體。檔案在、卻讀不到（權限、磁碟）會丟錯：當成新的寫下去，會把原本那一份蓋掉 */
  constructor(room: string, seat: string, { dir, revoked = () => false, log = () => {} }: { dir?: string; revoked?: (fp: string) => boolean; log?: (s: string) => void } = {}) {
    [this.room, this.seat, this.#revoked] = [room, seat, revoked];
    this.#file = dir && path.join(dir, `${room}.${seat}.room`);
    this.#seen = new SeenMessages(dir && path.join(dir, `${room}.${seat}.seen`));
    const raw = this.#file && readPrivate(this.#file);
    if (!raw) return;
    const saved = readSaved((this.#text = raw.toString("utf8")));
    if (saved) this.#state = saved;
    else { // 內容壞了：改名留著、當成新的。重新公布席位資料，主持人就會再給一次信封
      fs.renameSync(this.#file!, `${this.#file}.corrupt-${Date.now()}`);
      log(`⚠ 房間的鑰匙檔讀不懂，已改名留著：${path.basename(this.#file!)}——重新跟主持人要`);
    }
  }
  /** 停掉之後不再寫：鎖放掉了，別的程序可能接著用這兩個檔 */
  close(): void {
    this.#file = undefined;
    this.#seen.close();
  }
  /** 存不進去＝false，手上的不變。keep＝手上照樣改，下一次一起存：這一改是更正，不改的話之後會接錯 */
  #change(edit: (s: Saved) => void, keep = false): boolean {
    const next = structuredClone(this.#state);
    edit(next);
    const text = JSON.stringify(next);
    try {
      if (text !== this.#text && this.#file) writePrivate(this.#file, text);
    } catch {
      if (keep) [this.#state, this.#unsaved] = [next, true];
      return false;
    }
    [this.#state, this.#text, this.#unsaved] = [next, text, false];
    return true;
  }

  // ── 主持人是誰、第幾代 ──

  /**
   * 邀請連結（設定檔）寫的：主持人的指紋、這一席的密碼。換了一把密碼＝主持人重新給的連結：席位資料要重做一份，證明寫在裡面。
   * 每次開起來都會給一次：跟上次一樣的不算，主持人之後可能照規矩交接給另一把身分了。
   */
  joined(host: string | undefined, invite: Uint8Array | undefined): boolean {
    const named = host !== undefined && host !== this.#state.given;
    if (!this.#change((s) => {
      if (named) [s.host, s.hostChecked, s.given] = [host, true, host]; // 已經在用的名單留著，新的那一份伺服器會再給
      if (!invite || s.invite === b64(invite)) return;
      this.#keepKem(s, s.next, Date.now()); // 送出去、不知道伺服器收了沒有：主持人可能封給它了
      [s.invite, s.next, s.renew] = [b64(invite), undefined, s.own && true];
    })) return false;
    if (named && this.claimedHost === host) this.claimedHost = undefined;
    return true;
  }
  get host(): string | undefined {
    return this.#state.host;
  }
  get hostChecked(): boolean {
    return this.#state.hostChecked;
  }
  /** 手上的名單是核對過的主持人的。剛改認了另一把、他的那一份還沒來的時候不是：不能拿來認誰是誰 */
  get listIsFromHost(): boolean {
    return this.#state.hostChecked && this.#listIsHis;
  }
  /** 手上最新的名單認的就是這位主持人：上面列著他，或就是他簽的 */
  get #listIsHis(): boolean {
    const { host, epochs } = this.#state, e = epochs[this.epoch];
    return e !== undefined && host !== undefined && (e.by === undefined || e.by === host || this.#hostsIn(this.epoch).includes(host));
  }
  #hostsIn(epoch: number): string[] {
    return this.#state.epochs[epoch]?.members.filter((m) => m.host).map((m) => m.id) ?? [];
  }
  #newest(which: (epoch: number, e: Epoch) => boolean): number {
    return Object.entries(this.#state.epochs).reduce((top, [n, e]) => (Number(n) > top && which(Number(n), e) ? Number(n) : top), 0);
  }
  get epoch(): number {
    return this.#newest(() => true);
  }
  /** 伺服器那邊有更新的一代、沒有給這一台：這把身分不在那一份名單上，或那一份沒有採用。手上這一份不能再拿來說話 */
  get isBehind(): boolean {
    return this.epoch < this.relayEpoch;
  }
  /** 有群鑰的最新一代（連線時告訴伺服器） */
  get keyedEpoch(): number {
    return this.#newest((_, e) => e.key !== undefined);
  }
  /** 這一代的名單上，哪幾席跟它上一次在名單上的時候不是同一把身分。中間拿出去過的也算：舊的作廢了，核對過新的才放回來 */
  get changedSeats(): string[] {
    const now = this.epoch, before = (seat: string): o.Member[] => this.#state.epochs[this.#newest((n, e) => n < now && e.members.some((m) => m.s === seat))]?.members.filter((m) => m.s === seat) ?? [];
    return [...new Set(this.members.filter((m) => { const was = before(m.s); return was.length > 0 && !was.some((x) => x.id === m.id); }).map((m) => m.s))];
  }
  /** 現在這一代的名單。空的＝還沒有（等主持人放行） */
  get members(): readonly o.Member[] {
    return this.#state.epochs[this.epoch]?.members ?? [];
  }
  /** 現在的名單上有沒有這一席、這台現在用的這把身分（換了身分、還沒重新點頭的不算） */
  get listsMe(): boolean {
    return this.members.some((m) => m.s === this.seat && m.id === this.#state.own?.fingerprint);
  }

  // ── 席位資料 ──

  /** 要公布的那一份；沒有＝現在那一份還好好的。relayHas：伺服器說我這一席現在是哪幾份（還不知道＝不比） */
  recordToPublish(by: IdentityKey, relayHas: readonly string[] | undefined, now: number): { id: string; wire: o.Wire } | undefined {
    const { own, next, renew, epochs, invite, recordFloor = 0 } = this.#state, listed = epochs[this.epoch]?.at ?? 0;
    if (own && !renew && !next && own.fingerprint === by.fingerprint && (relayHas?.includes(hexOf(own.id)) ?? true) && now - own.at < o.RECORD_RENEW && own.at >= listed - o.RECORD_LIFETIME) return undefined;
    if (next?.fingerprint === by.fingerprint && Math.abs(now - next.at) < o.DAY) return { id: hexOf(next.id), wire: next.record }; // 上一次做好、不知道收了沒有的：原樣再送
    const kem = new KemKey(), message = new MessageKey(), at = Math.max(now, (own?.at ?? 0) + 1, (next?.at ?? 0) + 1, recordFloor + 1);
    const join = invite === undefined ? undefined : joinProof(bin(invite), this.room, this.seat, by.fingerprint);
    const r = o.readRecord({ ...o.makeRecord(this.room, this.seat, kem.publicKey, message.publicKey, at, join, by) }, this.room);
    if (typeof r === "string") throw new Error("自己做的席位資料讀不回來");
    const made: Own = { record: r.wire, id: ofHex(r.id), fingerprint: r.signer, at, kem: b64(kem.seed), message: b64(message.raw) };
    if (!this.#change((s) => {
      this.#keepKem(s, s.next, now); // 上一份也許送到了、只是沒收到回應：主持人可能封給它了
      s.next = made;
    })) throw new CannotSave("寫不進鑰匙檔");
    return r;
  }
  #keepKem(s: Saved, old: Own | undefined, now: number): void {
    if (old) s.oldKems.push({ id: old.id, kem: old.kem, until: now + KEEP_OLD_KEM });
    s.oldKems = s.oldKems.filter((k) => k.until >= now);
  }
  /** 伺服器收下了：從現在起用它。回 false＝這台存不下，還是用原本那一份 */
  published(id: string, now: number): boolean {
    this.clockIsWrong = false;
    return !this.#state.next || this.#change((s) => {
      const n = s.next;
      if (!n || hexOf(n.id) !== id) return;
      this.#keepKem(s, s.own, now);
      [s.own, s.next, s.renew] = [n, undefined, undefined];
      s.records[id] = { s: this.seat, fp: n.fingerprint, key: b64(new MessageKey(bin(n.message)).publicKey), at: n.at };
    });
  }
  /** 伺服器明確不收（時鐘不對、比它手上的舊）：下次重做一份。after＝它手上那一份的時間。回 false＝這台存不下，下次還是同一份 */
  refusedRecord(after = 0, badClock = false): boolean {
    this.clockIsWrong = badClock;
    return this.#change((s) => {
      this.#keepKem(s, s.next, Date.now()); // 不收的可能是「再送一次」：第一次送到過，主持人已經封給它了
      [s.next, s.recordFloor] = [undefined, Math.max(s.recordFloor ?? 0, after)];
    });
  }
  /** 伺服器手上的就是「做好、還沒聽到回應」的那一份＝它收下了 */
  seenOnServer(hashes: readonly string[]): void {
    const { next } = this.#state;
    if (next && hashes.includes(hexOf(next.id))) this.published(hexOf(next.id), Date.now());
  }
  /** 現在說話，別人認不認得：伺服器手上的是我現在用來簽的那一份，或剛被它換掉、通知還沒到的 */
  speaksAs(hashes: readonly string[]): boolean {
    const { own, oldKems } = this.#state;
    return [own, ...oldKems].some((x) => x !== undefined && hashes.includes(hexOf(x.id)));
  }
  /** 伺服器手上那幾份裡有沒有這一台的（剛做好、還沒收到回應的也算） */
  isMine(hashes: readonly string[]): boolean {
    const { own, next, oldKems } = this.#state;
    return [own, next, ...oldKems].some((x) => x !== undefined && hashes.includes(hexOf(x.id)));
  }
  /** 現在用的那一份的編號 */
  get ownRecord(): string | undefined {
    return this.#state.own && hexOf(this.#state.own.id);
  }
  /** 回 false＝存不進去，還是不認得 */
  learn(r: o.SeatRecord): boolean {
    return r.id in this.#state.records || this.#change((s) => {
      s.records[r.id] = { s: r.seat, fp: r.signer, key: b64(r.messageKey), at: r.at };
      const same = Object.entries(s.records).filter(([, x]) => x.s === r.seat).sort(([, a], [, b]) => b.at - a.at);
      for (const [id] of same.slice(RECORDS_PER_SEAT)) if (id !== r.id) delete s.records[id]; // 剛拿到的再舊也先留著：有訊息在等它
    });
  }

  // ── 收名單 ──

  /** start＝伺服器說的位置；received＝收到它的時候已經收到第幾則；boxes＝附的、給這一席的信封（席位資料的編號 → 信封） */
  adopt(c: o.Commit, start: number, received: number, boxes: Readonly<Record<string, string>>, now: number): Adoption {
    if (this.#revoked(c.signer)) {
      this.#voidHost = true;
      return { is: "revokedHost" };
    }
    const top = this.epoch, known = this.#state.epochs[c.epoch], isNew = c.epoch > top;
    if (known && known.id !== ofHex(c.id)) return { is: "conflict" };
    if (!known && !this.#maySign(c)) {
      this.claimedHost = c.signer;
      return { is: "notHost", signer: c.signer };
    }
    // 這一份才讓我這一席進來：手上那幾份是主持人一個人的時候的，中間隔著沒有給我看的，接不起來是正常的。之後換過裝置的，這一份上面寫的是舊的那一台
    const rows = c.members.filter((m) => m.s === this.seat), joining = (rows.find((m) => m.id === this.#state.own?.fingerprint) ?? rows[0])?.since === c.epoch, gap = isNew && !joining && top > 0 && c.prev !== hexOf(this.#state.epochs[top]!.id);
    const saved = this.#change((s) => {
      if (!known) {
        // 起點取小的：伺服器不能說「這一份以後才生效」，讓被移除的人在那之前繼續插話
        s.epochs[c.epoch] = { id: ofHex(c.id), at: c.at, members: c.members, kid: c.kid, ends: c.ends, start: Math.min(start, received), said: start, by: c.signer, ...(!isNew && { replacedAt: now }) };
        if (isNew) {
          if (top) s.epochs[top]!.replacedAt = now;
          const hosts = c.members.filter((m) => m.host).map((m) => m.id);
          s.host = c.ends || hosts.includes(c.signer) ? c.signer : hosts[0]!; // 之後就看這一份上寫的：簽的人自己不在上面（交接出去了），就不再是主持人
        }
      }
      // 誰都封得出一個信封：每一把都要對得上那一代名單寫的
      for (const [epoch, key] of this.#openBox(boxes, c)) {
        const e = s.epochs[epoch];
        if (e && !e.key && kid(this.room, epoch, key) === e.kid) e.key = b64(key);
      }
      this.#expire(s, now);
      for (const n of Object.keys(s.epochs).map(Number).sort((a, b) => b - a).slice(o.MAX_KEYS)) delete s.epochs[n];
    });
    if (!saved) return { is: "cannotSave" };
    if (isNew) [this.claimedHost, this.#voidHost] = [undefined, false];
    if (this.#state.epochs[this.epoch]?.ends) return { is: "ended" };
    const hasKey = this.#state.epochs[c.epoch]?.key !== undefined;
    return isNew || hasKey ? { is: "adopted", epoch: c.epoch, isNew, hasKey, gap } : { is: "known" };
  }
  #expire(s: Saved, now: number): void {
    for (const [n, e] of Object.entries(s.epochs)) if (e.replacedAt !== undefined && now - e.replacedAt > KEEP) delete s.epochs[n];
  }
  /** 期限到了的群鑰、換下來的私鑰：沒有新的名單、也還沒輪到換席位資料，一樣要清掉 */
  tidy(now: number): void {
    this.#change((s) => {
      this.#expire(s, now);
      this.#keepKem(s, undefined, now);
    });
  }
  /** 比它舊的那一份名單上的主持人；一份都沒有的，要是認定的那一把；都沒有＝第一次看到，記下來。設定檔改認了別把（不在手上這一份的主持人裡）之後，只認那一把 */
  #maySign(c: o.Commit): boolean {
    const { host, epochs } = this.#state, before = this.#newest((n) => n < c.epoch), hosts = this.#hostsIn(before);
    if (host === undefined) return Object.keys(epochs).length === 0;
    if (c.epoch < this.epoch || before === 0) return c.signer === host || hosts.includes(c.signer);
    return hosts.includes(host) ? hosts.includes(c.signer) : c.signer === host;
  }
  #openBox(boxes: Readonly<Record<string, string>>, c: o.Commit): Map<number, Buffer> {
    const { own, next, oldKems } = this.#state;
    for (const mine of [own, next, ...oldKems]) {
      const box = mine && boxes[hexOf(mine.id)], keys = box && o.openBox(box, this.seat, new KemKey(bin(mine!.kem)), c);
      if (keys) return keys;
    }
    return new Map();
  }
  /** 還扣著的，鑰匙還有沒有可能拿到：最新一代的信封已經開了、裡面沒有＝不會有了。補到中途的那一代不算：後面的信封裡可能有 */
  get keyMayCome(): boolean {
    const e = this.#state.epochs[this.epoch];
    return this.isBehind || !e || (!e.key && !e.ends);
  }

  // ── 送 ──

  #sendable(): { at: o.Place; own: Own } {
    const { epochs, own, host, hostChecked } = this.#state, e = epochs[this.epoch];
    if (!e || this.isBehind) throw new CannotSend("waitingForHost");
    if (e.ends) throw new CannotSend("ended");
    if (!own) throw new CannotSend("noRecord");
    if (this.#revoked(own.fingerprint)) throw new CannotSend("identityVoid"); // 別人不會收：不要當成送出去了
    if (!this.listsMe) throw new CannotSend("notMember");
    if (!hostChecked && host !== own.fingerprint) throw new CannotSend("hostNotChecked"); // 可能是伺服器自己開的一間假房
    if (!this.#listIsHis) throw new CannotSend("waitingForHost"); // 改認了別的主持人：等他的那一份
    if ([...this.#hostsIn(this.epoch), host].some((fp) => fp !== undefined && this.#revoked(fp))) throw new CannotSend("hostVoid"); // 拿著那把身分的人有這一代的群鑰
    if (!e.key) throw new CannotSend("noKey");
    if (own.at < e.at - o.RECORD_LIFETIME) throw new CannotSend("noRecord");
    return { at: o.place(this.room, this.epoch, this.seat, bin(e.id), bin(e.key)), own };
  }
  get canSend(): boolean {
    try {
      this.#sendable();
      return true;
    } catch {
      return false;
    }
  }
  /** 補課都收完了還說不了話：卡在哪裡。me＝這一席的身分指紋。照 RoomStanding.swift 的順序 */
  waitingFor(me: string): Waiting | undefined {
    const { host, hostChecked, epochs } = this.#state, here = this.members.filter((m) => m.s === this.seat), listed = here.some((m) => m.id === me);
    if (this.#revoked(me)) return "identityVoid";
    if (host === undefined ? this.#voidHost : this.#revoked(host)) return "hostRevoked";
    if (this.claimedHost !== undefined) return "hostChanged";
    // 上過名單、現在不在了才是移除（整席不在）、換了別把身分。開房時就邀請的人，先收到的是只有主持人的那一份
    if (!listed && Object.values(epochs).some((e) => e.members.some((m) => m.s === this.seat && m.id === me))) return here.length === 0 ? "removed" : "replaced";
    if (!listed) return this.clockIsWrong ? "clockWrong" : "waitingForHost";
    if (!hostChecked) return "hostUnchecked";
    return this.canSend ? undefined : this.clockIsWrong ? "clockWrong" : this.isBehind ? "waitingForHost" : "waitingForKey";
  }
  /** 封一則。編號先存檔才用；存不進去就不送 */
  seal(body: Uint8Array, now: number): { payload: string; mid: string; n: number; epoch: number } {
    const { at, own } = this.#sendable();
    if (body.length > o.MAX_BODY) throw new CannotSend("tooLarge");
    const prev = this.#state.prev, n = Math.max(this.#state.n + 1, now);
    const { payload, mid } = o.sealMessage(body, at, bin(own.id), new MessageKey(bin(own.message)), n, now, bin(prev));
    if (!this.#change((s) => ([s.n, s.prev, s.before] = [n, ofHex(mid), prev]))) throw new CannotSend("cannotSave");
    return { payload, mid, n, epoch: at.epoch };
  }
  /** 明確沒有送出去：下一則接在它前面那一則後面 */
  notSent(mid: string): void {
    const { before, prev } = this.#state;
    if (before !== undefined && prev === ofHex(mid)) this.#change((s) => ([s.prev, s.before] = [before, undefined]), true);
  }
  /** 補課收完了：不知道結果的那一則不在裡面＝伺服器沒有收到，下一則接在它前面那一則後面（不然別人會看到「中間可能少了」） */
  caughtUp(): void {
    const { before, prev } = this.#state;
    if (before !== undefined) this.#change((s) => ([s.prev, s.before] = [this.#seen.seqOf(hexOf(prev)) === undefined ? before : prev, undefined]), true);
  }
  /** 自己這一則伺服器收下了、是第幾則 */
  accepted(m: { mid: string; n: number }, seq: number): void {
    const line = `${this.seat}.${this.#state.own?.fingerprint.slice(0, 16)}`; // 跟收訊息時同一條線：被擠出記錄之後換個位置再給一次，才認得出是舊的
    this.#seen.observe(m.mid, seq, m.n, line, true);
    this.#follow(line, seq, m.mid, this.epoch);
    if (this.#state.prev === ofHex(m.mid)) this.#change((s) => (s.before = undefined), true);
  }
  /** 收到自己說的（同一席的另一台、備份還原之前的）：之後的接在位置最後的那一則後面。先後看位置，不看編號——兩台的時鐘不會剛好一樣 */
  #saidElsewhere(m: o.Message, seq: number): void {
    const { n, prev, before } = this.#state, mid = ofHex(m.mid), last = this.#seen.seqOf(hexOf(before ?? prev)) ?? 0;
    if (mid !== prev && (seq > last || m.n > n)) this.#change((s) => {
      s.n = Math.max(s.n, m.n);
      if (seq > last) before === undefined ? (s.prev = mid) : (s.before = mid); // 自己的那一則還不知道送到了沒有：沒送到的話，接這一則
    }, true);
    else if (mid === prev && before !== undefined) this.#change((s) => (s.before = undefined), true); // 就是不知道送到了沒有的那一則：送到了
  }
  /** 這一席、這把身分最後一則是哪一則 */
  #follow(line: string, seq: number, mid: string, epoch: number): void {
    if ((this.#tails.get(line)?.seq ?? 0) < seq) this.#tails.set(line, { seq, mid, epoch });
  }

  // ── 收 ──

  /** 這一席看得到哪幾代。不在現在的名單上（被移除了）＝照最後一次在名單上的；從來沒在上面＝沒有 */
  get #mine(): o.Member | undefined {
    const rows = this.#state.epochs[this.#newest((_, e) => e.members.some((m) => m.s === this.seat))]?.members.filter((m) => m.s === this.seat);
    return rows?.find((m) => m.id === this.#state.own?.fingerprint) ?? rows?.[0];
  }

  /** seq、from 是伺服器蓋的。照第 7 章「收的人」的順序，任何一步不過就不收 */
  open(payload: string, seq: number, from: string): Opening {
    const was = this.#seen.heldAs(seq);
    // 先扣著一則看不懂的佔住位置，主持人移除他之後再把內容換成他新寫的：不收
    const x: Opening = was !== undefined && was !== digest(payload) ? { is: "refused", why: "replay" } : this.#open(payload, seq, from);
    if (x.is === "waitList" || x.is === "waitKey" || x.is === "waitRecord") this.hold(seq, payload); // 之後補得到的時候，才認得是扣著的那一則、不是事後插進來的
    else this.#seen.settle(seq);
    return x;
  }
  /** 還沒開就先扣著（同一席前面還有扣著的） */
  hold(seq: number, payload: string): void {
    if (this.#seen.heldAs(seq) === undefined) this.#seen.hold(seq, digest(payload));
  }
  /** 打開過了，還要等它回覆的那一則。gap＝第一次打開就看出前面少了幾則：重新連線再打開，就看不出來了 */
  holdOpened(seq: number, payload: string, gap: boolean): void {
    this.#seen.keep(seq, digest(payload));
    if (gap) this.#gaps.add(seq);
  }
  /** 扣著的這一則不等了 */
  giveUp(seq: number): void {
    this.#seen.settle(seq);
  }
  #open(payload: string, seq: number, from: string): Opening {
    const refused = (why: Refusal): Opening => ({ is: "refused", why }), env = o.readEnvelope(payload), { epochs, records } = this.#state;
    if (!env) return refused("format");
    const mine = this.#mine;
    if (!mine) return { is: "waitList" }; // 補課先給舊的名單，放行自己的那一份在後面：現在還說不出是不是加入以前的
    if (!o.sees(mine, env.epoch)) return { is: "early" };
    if (env.epoch > this.epoch) return { is: "waitList" }; // 那一代的名單還沒有進來（主持人換了身分、等人核對；這一版看不懂）：不是偽造的
    const inForce = this.#newest((_, e) => e.start < seq), e = epochs[inForce];
    if (!e || env.epoch !== inForce) return refused("epoch");
    const sender = e.members.filter((m) => m.s === from);
    if (sender.length === 0) return refused("not_member");
    if (!e.key) return { is: "waitKey", epoch: inForce };
    const m = o.openMessage(env.box, o.place(this.room, inForce, from, bin(e.id), bin(e.key)));
    if (!m) return refused("undecryptable");
    const r = records[m.record];
    if (!r) return { is: "waitRecord", id: m.record };
    const superseded = Object.values(records).some((x) => x.s === from && x.fp === r.fp && x.at > r.at && (x.used ?? Infinity) < seq);
    if (r.s !== from || !sender.some((x) => x.id === r.fp) || r.at < e.at - o.RECORD_LEAD || superseded) return refused("record");
    if (this.#revoked(r.fp)) return refused("revoked");
    if (!verifyMessage(bin(r.key), m.signed, m.signature)) return refused("signature");
    const line = `${from}.${r.fp.slice(0, 16)}`; // 一席、一把身分各算各的
    if (this.#seen.observe(m.mid, seq, m.n, line) === "replay") return refused("replay");
    if ((r.used ?? Infinity) > seq) this.#change((s) => (s.records[m.record]!.used = seq));
    if (from === this.seat && r.fp === this.#state.own?.fingerprint) this.#saidElsewhere(m, seq);
    // 沒有「上一則」的不算少：同一把身分從頭來過（重裝、把 AI 帶走再帶回來）
    // 主持人一個人時講的、到我進來之間，有沒給我看的：接不起來是正常的。看是哪一代的：我加入的那一份名單，伺服器可能已經清掉了
    const tail = this.#tails.get(line);
    const gap = (tail !== undefined && tail.seq < seq && (tail.epoch >= mine.since || env.epoch < mine.since) && tail.mid !== m.prev && /[^0]/.test(m.prev)) || this.#gaps.has(seq);
    this.#follow(line, seq, m.mid, env.epoch);
    return { is: "message", message: m, signer: r.fp, gap };
  }
  /** 編號 → 第幾則、第幾則 → 編號（最近 4,096 則）。線上寫的是編號，外掛與模型用的是第幾則 */
  seqOf(mid: string): number | undefined {
    return this.#seen.seqOf(mid);
  }
  midAt(seq: number): string | undefined {
    return this.#seen.midAt(seq);
  }
  /** 這一種、這一席，比套用過的都新 */
  isNewest(what: string, from: string, n: number): boolean {
    if (n <= (this.#applied.get(what + from) ?? -1)) return false;
    this.#applied.set(what + from, n);
    return true;
  }
  /** 我加入的那一代從第幾則之後開始。在那以前給我看的（開場），名單來之前就都給過了。還沒上過名單＝undefined */
  get joinedAfter(): number | undefined {
    const mine = this.#mine, e = mine && this.#state.epochs[mine.since];
    return mine && (e ? Math.max(e.start, e.said ?? 0) : 0);
  }
  /** 這台處理到第幾則（送給伺服器的已讀位置） */
  get acked(): number | undefined {
    return this.#seen.acked;
  }
  /** 記不住就不算（回 false）。更正還沒存進鑰匙檔的時候也是：這時當機的話，重開後補課不會再給那一則，又接回舊的 */
  noteAcked(seq: number): boolean {
    return (!this.#unsaved || this.#change(() => {})) && this.#seen.noteAcked(seq);
  }
  /** 對拍用 */
  get stateForTesting(): Saved {
    return this.#state;
  }
}
