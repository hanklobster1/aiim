// 一席＝一個程序＝一條連線（對照 AgentSeat.swift）：取鎖、載入這一席的狀態與鑰匙、自報身分、送出。門（MCP、stdio）只做協定轉換，房間規則全在這裡與 SeatCore。
import { randomUUID } from "node:crypto";
import path from "node:path";
import { hex, sha256 } from "../bytes.ts";
import type { IdentityKey } from "../crypto/suite1.ts";
import { RelayHTTP, type PendingLink } from "../net/relay-http.ts";
import { HOST_SEAT, type Body } from "../room/body.ts";
import { END, SendError, type RoomEvent, type SendOptions } from "../room/connection.ts";
import { RoomKeys, type Waiting } from "../room/keys.ts";
import type { Member } from "../room/objects.ts";
import { RoomSession } from "../room/session.ts";
import { FileError } from "../state/files.ts";
import { acquireSeatLock, type SeatLock } from "../state/lock.ts";
import { Revocations } from "../state/revocations.ts";
import { SeatStore, type Answer } from "../state/seat-state.ts";
import { mayRead, sanitizeCard, type SeatCard } from "./card.ts";
import { MAX_BYTES, chunk } from "./chunk.ts";
import { BLOCKED_TEXT, blocked } from "./content-filter.ts";
import { GATE_TEXT, SeatCore, type SeatEvent } from "./core.ts";
import { parseMentions } from "./mentions.ts";
import { safetyCode } from "./safety-code.ts";
import { bytes, cleanOutput } from "./text.ts";
import type { GuardConfig, Mode } from "./trigger.ts";

export interface SeatConfig {
  ws: string; seat: string; token: string; relay: URL;
  /** 還沒換成的邀請連結，與它那一席的密碼。settle＝有結果了，存起來 */
  links?: { list: readonly (PendingLink & { invite?: Uint8Array })[]; settle: (link?: PendingLink) => void };
  /** aiim open：上次想好、沒貼完的接著貼 */
  answers?: boolean;
  /** 邀請連結裡這一席的密碼：主持人憑它放行，不用人按允許 */
  invite?: Uint8Array;
  name?: string; card: SeatCard; ownerSeat?: string; roomTitle?: string;
  expectHostFP?: string; expectOwnerFP?: string;
  /** 設定檔現在寫的主持人、主人是哪一把身分。他們換了身分、使用者核對過改了設定檔：等著的席位照著接上，不用重開 */
  reread?: () => { host?: string; owner?: string };
  /** 多久看一次（毫秒） */
  rereadEvery?: number;
  mode: Mode; maxRepliesPerMinute: number; maxTriggerAge: number; guard?: GuardConfig; trustedSeats?: string[]; knownPeople?: string[]; joinedAfter?: number;
  /** 鑰匙檔、撤銷清單放哪；席位自己的狀態檔與私鑰在 stateDir */
  root: string; stateDir: string;
  /** auto：交出就算讀過；reply：agent 回覆時由門確認（MCP：收到不等於讀過）；manual：外掛自己確認，重啟不漏 */
  ack: "auto" | "reply" | "manual";
  deliversForMe: boolean;
  /** 送出時最多等連線與群鑰多久 */
  readyTimeout: number;
  /** 接上之後多久還說不了話，就說在等誰（毫秒） */
  waitNote?: number;
  /** 這一席在另一個地方打開了，讓多久再連（毫秒） */
  yieldFor?: number;
  version: string;
  log: (line: string) => void;
}

export interface SendRequest {
  text: string; replyTo?: number; mentions?: string[]; ai?: boolean;
  /** 自動訊息：不叫醒任何人、不算 AI 連續數 */
  notice?: boolean;
  /** 固定冪等鍵：同一則重送，伺服器只收一次 */
  idem?: string;
  /** 內容是我們自己組的：不清理 */
  raw?: boolean;
  /** 席位自己的告知：扣另一份小額度 */
  auto?: boolean;
}
/**
 * ok 而 seqs 是空的＝清理後決定不發言。失敗時 seqs＝已經送出的前幾段；unsure＝送出去了，不知道伺服器收了沒有（用同一個 idem 再送，不會變成兩則）；
 * later＝不是這一則的問題，好了再送就行（斷線、還沒拿到鑰匙、太頻繁、這台寫不進檔案）
 */
export type SendResult = { ok: true; seqs: number[] } | Failed;
interface Failed { ok: false; code: string; message: string; seqs: number[]; unsure?: true; later?: true; /** 伺服器說不收 */ refused?: true }
interface Parts {
  ai: boolean; notice: boolean; replyTo?: number; mentions: string[]; wait?: number; signal?: AbortSignal; idem: (i: number) => string;
  /** 第 i 段封好了，這一份的編號 */
  sealed?: (i: number, mid: string) => boolean; sent: (i: number) => void;
}
const fail = (code: string, message: string, seqs: number[] = []): Failed => ({ ok: false, code, message, seqs });
const UNSURE: Failed = { ...fail("send_failed", "連線斷了，不知道送到了沒有。同樣的字再送一次就好，送到過的不會再貼一次"), unsure: true };

export class SeatInUse extends Error {}

/** 停下來了，只是因為這一版或伺服器太舊，房間還在 → 怎麼跟人說 */
export const NEEDS_UPDATE: Readonly<Record<string, string>> = { [END.clientTooOld]: "這一版太舊，請先更新：aiim update", [END.relayTooOld]: "這間房的伺服器是舊版的，這一版連不上它" };
const REPLACED = "這一席在主持人的名單上換成了另一把身分，這台不能再用它說話。你自己把它搬到別台的話，這是正常的；不是你換的話，可能有人冒充你的 AI——請用別的方式告訴主持人";
/** 停下來了，房間還在的那幾種 → 怎麼跟人說 */
export const STOPPED: Readonly<Record<string, string>> = { ...NEEDS_UPDATE, [END.identity]: REPLACED };
/** 門收工的結束碼：3＝憑證不收，4＝要更新（換好新版再開就接得上），0＝房間結束 */
export const exitCode = (reason: string): number => (reason === "auth_rejected" ? 3 : reason in NEEDS_UPDATE ? 4 : 0);

const REVOCATION_EVERY = 3_600_000, ANNOUNCE_AGAIN = 10_000, WAIT_NOTE = 5_000, REREAD = 5_000;
const WAITING: Record<Waiting, string> = {
  waitingForHost: "還沒進到房間：在等主持人。他的 AIIM 打開就會放行，不用重開；一直沒好的話，請他看一下成員那邊，可能在等他按「允許」",
  waitingForKey: "還說不了話：在等主持人給這間房的鑰匙。他的 AIIM 打開就會給，不用重開",
  hostRevoked: "主持人的身分已經作廢：他沒辦法再管理這間房。請他另外開一間，再邀一次",
  hostChanged: "成員名單是另一個身分簽的——主持人可能換了裝置，也可能有人冒充。跟他核對過之後，請他重新給一條邀請",
  hostUnchecked: "還沒跟主持人核對過身分，只聽不說",
  clockWrong: "這台的時間不準，伺服器不收這台送出去的東西。打開系統的自動校時，調好之後一分鐘內會自己接著做",
  removed: "主持人把這一席移出房間了", identityVoid: "這一席的身分已經作廢，說的話沒有人會收。請主持人移掉這一席，再重新邀請",
  replaced: REPLACED,
};
const UNWRITABLE = "這台寫不進檔案（空間滿了，或權限不對），記不住處理到哪了。清出空間之後會自己接著做";
const NOTICE_CODES = new Set(["seat_loop_paused", "trigger_quota", "message_withheld"]);
const NO_HOST_FP = "不知道主持人的身分指紋（設定檔的 expectHostFP）——先聽，不說話：伺服器可能自己扮成主持人。請跟主持人核對，再把指紋寫進設定";

export class AgentSeat {
  readonly cfg: SeatConfig;
  readonly core: SeatCore;
  readonly keys: RoomKeys;
  readonly #emit: (ev: SeatEvent) => void;
  readonly #http: RelayHTTP;
  readonly #store: SeatStore;
  readonly #revocations: Revocations;
  readonly #identity: IdentityKey;
  readonly #session: RoomSession;
  #lock: SeatLock | undefined;
  readonly #timers = new Set<NodeJS.Timeout>();
  #stopped = false;
  #saveQueued = false;
  /** 上一次沒存成：說過了 */
  #unsaved = false;
  /** 自動已讀：交給門了、還沒跟連線那一邊說的 */
  #handled: number[] = [];

  #waitNote: NodeJS.Timeout | undefined;
  /** 開起來的時候就要說的：那時候門還沒接好，start 才說 */
  readonly #early: SeatEvent[] = [];
  #started = false;
  /** 上次說在等什麼：同一個原因只說一次 */
  #waitTold: Waiting | undefined;
  #hostTold: string | undefined;
  /** 主人席換了身分：同一把只說一次 */
  #ownerTold: string | undefined;
  #watching = false;
  /** 名字、席位卡還沒報給現在房裡的每一個人（剛啟動、有新的人、改過） */
  #owesProfile = true;
  #announcing = false;
  #name: string | undefined;
  #card: SeatCard;

  /** 取鎖、載入狀態。同一席已經有程序在跑就丟 SeatInUse */
  static async open(cfg: SeatConfig, emit: (ev: SeatEvent) => void): Promise<AgentSeat> {
    // 席位資料夾一把；鑰匙檔照房與席位放，兩個程序指定不同的資料夾也是同一份，另外一把
    const mine = await acquireSeatLock(cfg.stateDir);
    let keys: SeatLock | null = null;
    const lock: SeatLock = { release: () => { keys?.release(); mine?.release(); } };
    try {
      keys = mine && (await acquireSeatLock(path.join(cfg.root, "roomkeys"), `${cfg.ws}.${cfg.seat}.lock`));
      if (!keys) throw new SeatInUse(`席位 ${cfg.seat} 已有程序在跑（${cfg.stateDir}）`);
      return new AgentSeat(cfg, emit, lock);
    } catch (e) {
      lock.release();
      throw e;
    }
  }

  private constructor(cfg: SeatConfig, emit: (ev: SeatEvent) => void, lock: SeatLock) {
    [this.cfg, this.#emit, this.#lock, this.#name, this.#card] = [cfg, emit, lock, cfg.name, sanitizeCard(cfg.card)];
    this.#http = new RelayHTTP(cfg.relay, cfg.ws, cfg.token, `node/${cfg.version}`);
    this.#store = new SeatStore(cfg.stateDir);
    this.#revocations = new Revocations(cfg.root, cfg.relay);
    const { state, warning } = this.#store.load(), revoked = (fp: string): boolean => this.#revocations.has(fp);
    this.keys = new RoomKeys(cfg.ws, cfg.seat, { dir: path.join(cfg.root, "roomkeys"), revoked, log: cfg.log });
    state.lastSeenSeq ??= this.keys.acked; // 狀態檔壞了、換了資料夾：這台處理到哪，看過的那個檔還記得
    this.#identity = this.#store.identity(state);
    state.seatIdentity = true;
    if (!cfg.answers) delete state.answers, delete state.finished; // 換了別的程式來坐這一席：aiim open 上次想好沒貼完的，題目可能早就改了、刪了，不貼了
    if (cfg.knownPeople?.length) state.humanSeats = [...new Set([...(state.humanSeats ?? []), ...cfg.knownPeople])].sort();
    this.core = new SeatCore({
      seat: cfg.seat, name: cfg.name, card: this.#card, ownerSeat: cfg.ownerSeat, expectHostFP: cfg.expectHostFP, mode: cfg.mode, maxTriggerAge: cfg.maxTriggerAge,
      maxRepliesPerMinute: cfg.maxRepliesPerMinute, guard: cfg.guard, trustedSeats: cfg.trustedSeats, manualAck: cfg.ack === "manual", deliversForMe: cfg.deliversForMe, joinedAfter: cfg.joinedAfter, revoked,
    }, state, Date.now());
    this.core.dirty = true;
    this.#flush();
    if (warning) this.#early.push({ t: "warning", code: "state_unreadable", message: warning });
    // 設定檔寫的主持人優先：他換過身分的話，要跟他核對過才寫進設定檔
    if (!this.keys.joined(cfg.expectHostFP, cfg.invite)) throw new FileError(`這間房的鑰匙檔寫不進去（空間滿了，或權限不對）：${path.join(cfg.root, "roomkeys")}`);
    if (!this.keys.hostChecked) this.#early.push({ t: "warning", code: "host_not_checked", message: NO_HOST_FP });
    if (this.#ownerToPin !== undefined && cfg.expectOwnerFP) this.core.expectMember(this.#ownerToPin, cfg.expectOwnerFP);
    this.#session = new RoomSession({
      relay: cfg.relay, http: this.#http, keys: this.keys, identity: this.#identity, reads: (grants) => mayRead(grants, cfg.seat, this.#card),
      links: cfg.links && { ...cfg.links, settle: (link) => {
        const { invite } = cfg.links!.list.find((l) => l === link) ?? {};
        if (invite && !this.keys.joined(cfg.expectHostFP, invite)) return false; // 主持人重新發過：密碼也換了。存不下就先不算換好，不然主持人認不出這一席拿的是哪一條邀請
        cfg.links!.settle(link);
        return true;
      } },
      emit: (ev) => this.#handle(ev), saved: () => this.#flush(), exactLate: cfg.ack === "auto", yieldFor: cfg.yieldFor, manual: cfg.ack === "manual" ? { ackedThrough: state.lastSeenSeq ?? 0, keep: state.lateUnackedSeqs ?? [] } : undefined,
    });
  }
  /** 這一席的安全碼（房裡的人要核對時，唸這一串） */
  get safetyCode(): string {
    return safetyCode(this.#identity.fingerprint);
  }

  start(): void {
    this.#started = true;
    for (const e of this.#early.splice(0)) this.#emit(e);
    // 名單早就在手上的話，伺服器不會再給一次：主持人是誰、主人本人是哪一把，現在就認。補課裡主人交代的事才算數
    if (this.keys.members.length > 0) {
      this.core.recall(this.keys.members);
      this.#trust(this.keys.members);
    }
    this.#session.start();
    if (this.#wrongHost) this.#watchConfig();
    const again = (): void => { this.#later(REVOCATION_EVERY, () => { this.#syncRevocations(); again(); }); };
    again();
  }
  /** 停掉：等著的送出馬上結束，狀態存好，鎖放掉 */
  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    for (const t of this.#timers) clearTimeout(t);
    clearTimeout(this.#waitNote);
    this.#tellHandled();
    this.#session.stop();
    this.#flush();
    this.keys.close();
    this.#lock?.release();
    this.#lock = undefined;
  }
  #later(ms: number, f: () => void): void {
    if (this.#stopped) return;
    const t = setTimeout(() => { this.#timers.delete(t); if (!this.#stopped) f(); }, ms);
    this.#timers.add(t);
  }
  readonly #sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });

  // ── 狀態檔 ──

  /** 一批訊息只寫一次檔：晚寫、寫漏的只會讓訊息重啟後再當一次新訊息，不會漏掉 */
  #saveSoon(): void {
    if (this.#saveQueued || (!this.core.dirty && this.#handled.length === 0)) return;
    this.#saveQueued = true;
    setImmediate(() => { this.#saveQueued = false; this.#tellHandled(); });
  }
  /** 處理到哪存好了才說：重開之後伺服器就不會再給了。存不下的，之後房裡有動靜、自己又說了話再試 */
  #tellHandled(): void {
    if (!this.#flush() || this.#handled.length === 0) return;
    const done = this.#handled.splice(0);
    this.#session.ack(done.reduce((a, b) => Math.max(a, b)), done);
  }
  #flush(durable = false): boolean {
    if (!this.core.dirty || !this.#lock) return true;
    try {
      this.#store.save(this.core.state, durable);
      return !(this.core.dirty = this.#unsaved = false);
    } catch (e) {
      this.cfg.log(`⚠ 席位狀態存檔失敗：${(e as Error).message}`);
      const why: SeatEvent = { t: "warning", code: "state_unwritable", message: UNWRITABLE };
      if (!this.#unsaved) this.#started ? this.#emit(why) : this.#early.push(why);
      return !(this.#unsaved = true);
    }
  }

  // ── 房間事件 ──

  #handle(given: RoomEvent): void {
    // 一則都還沒確認過的：加入以前的本來就看不到，不算少
    const { core, cfg } = this, ev: RoomEvent = given.t === "expired" && given.after === undefined ? { ...given, after: this.keys.joinedAfter } : given;
    // 收到就推進已處理位置的席：先問還沒解開的洞與晚到的保留，推進越過它們時記成未確認，重開之後補送回來仍是新訊息
    const m = ev.t === "message" || ev.t === "withheld" ? ev.m : undefined, pending = m && this.#unfinished.filter((s) => s !== m.seq); // 正在交出去的這一則不算
    // 照那一則想好、還沒開始貼的不貼了：跟這個通知一起存，伺服器不會再說一次
    if (ev.t === "messageRemoved" && ev.seq > ev.target) core.dropAnswers((a) => (a.m.seq === ev.target || a.m.edited === ev.target) && !this.begun(a));
    const out = core.handle(ev, Date.now());
    if (pending) core.notePending(pending);
    if (ev.t === "message" && cfg.ack === "auto") this.#handled.push(ev.m.seq);
    if (ev.t === "policy" || ev.t === "profile" || ev.t === "card") this.#tellHandled(); // 這一則馬上會算讀過、伺服器不會再給：先存好
    else this.#saveSoon();
    for (const e of out) {
      this.#emit(e);
      if (e.t === "warning" && NOTICE_CODES.has(e.code) && core.isAI) void this.#tell(e.message);
    }
    switch (ev.t) {
      case "welcome":
        this.#syncRevocations();
        break;
      case "message":
        if (cfg.ack !== "auto" && core.removed.has(ev.m.seq)) this.#session.ack(0, [ev.m.seq]); // 營運者移除的沒有交給門，沒有人會來確認它
        break;
      case "live":
        this.#noteWaiting();
        break;
      case "sendable":
        if (!ev.on) { this.#noteWaiting(); break; } // 換代了還沒拿到鑰匙、被拿出名單
        clearTimeout(this.#waitNote);
        this.#waitTold = undefined;
        cfg.log("可以說話了");
        if (this.#owesProfile) this.#announceProfile();
        break;
      case "list":
        this.#noteList(ev.members);
        for (const seat of this.keys.changedSeats) if (seat !== cfg.seat && seat !== this.#ownerToPin) this.#noteChanged(seat, ev.members); // 自己的、主人的另外說
        this.#noteWaiting();
        // 新來的人看不到以前的：不知道我是 AI、交給哪一家，也就不會同意我讀
        if (ev.newcomers.length > 0) this.#announceProfile();
        break;
      case "hostClaim":
        this.#watchConfig();
        break;
      case "withheld": // 他的 App 多半還沒有我現在的席位卡：再報一次，他下次發言就會先問
        if (out.some((e) => e.t === "warning" && e.code === "message_withheld")) this.#announceProfile();
        break;
      case "error":
        if (ev.code !== "ws_closed") cfg.log(`⚠ ${ev.code}：${ev.message}`);
        if (ev.code === "connection_replaced") core.replaced(), this.#flush();
        break;
      case "done":
        cfg.log(ev.reason in STOPPED ? `停下來了（${ev.reason}）：${STOPPED[ev.reason]}` : `房間結束：${ev.reason}`);
        break;
      default:
    }
    if (core.ended === "auth_rejected" || core.ended === END.identity) this.#session.stop(); // 這一層才看得出來的：連線那一層不會自己停
  }
  async #tell(text: string): Promise<void> {
    const r = await this.send({ text, notice: true, raw: true, auto: true });
    if (!r.ok) this.cfg.log(`⚠ 自動告知送不出去（${r.code}）：${r.message}`);
  }
  #syncRevocations(): void {
    this.#revocations.sync((since) => this.#http.revocations(since)).catch((e: Error) => this.cfg.log(`⚠ 撤銷清單同步失敗：${e.message}（下次連上再試）`));
  }

  /** 接上了、過幾秒還說不了話：說是在等什麼（平常一兩秒就進來了，不用說） */
  #noteWaiting(): void {
    clearTimeout(this.#waitNote);
    if (this.core.e2eActive) return;
    this.#waitNote = setTimeout(() => {
      const why = this.#stopped ? undefined : this.#waitingFor;
      if (why === undefined || why === this.#waitTold || why === "hostUnchecked") return; // 沒核對過主持人的，啟動時說過了
      this.#waitTold = why;
      this.cfg.log(`⚠ ${WAITING[why]}`);
      this.#emit({ t: "warning", code: "waiting", message: WAITING[why] });
      if (why === "replaced") this.#handle({ t: "done", reason: END.identity }); // 等不到的：停下來，也把連線讓給現在用著這一席的那一台
    }, this.cfg.waitNote ?? WAIT_NOTE);
  }
  /** 連著、還說不了話：在等什麼 */
  get #waitingFor(): Waiting | undefined {
    const why = this.core.connected && !this.core.e2eActive ? this.keys.waitingFor(this.#identity.fingerprint) : undefined;
    return why === "replaced" && !this.#session.current?.caughtUp ? undefined : why; // 補到中途的名單上是別人，不代表現在也是：這個一說就停了
  }

  // ── 主持人與主人的身分 ──

  /** 主人是成員、不是主持人的時候要記住他是哪一把身分 */
  get #ownerToPin(): string | undefined {
    const o = this.cfg.ownerSeat;
    return o !== undefined && o !== HOST_SEAT && o !== this.cfg.seat ? o : undefined;
  }
  #noteList(members: readonly Member[]): void {
    const { host } = this.keys;
    this.#trust(members);
    if (host !== undefined && this.#hostTold !== host) this.#emit({ t: "hostIdentity", fingerprint: (this.#hostTold = host) }); // 還沒核對的也報：要給人看了去核對
  }
  #noteChanged(seat: string, members: readonly Member[]): void {
    const message = `${seat} 席的安全碼變了——可能是換了裝置，也可能是有人冒充。跟對方核對：${members.filter((m) => m.s === seat).map((m) => safetyCode(m.id)).join("、")}`;
    this.cfg.log(`⚠ ${message}`);
    this.#emit({ t: "warning", code: "identity_changed", message });
  }
  /**
   * 名單說了誰是主持人、誰坐主人那一席。要是核對過的主持人簽的才算數：不然伺服器自己做一份名單、自己坐主人的席位，就能用主人的名義叫它動手
   *（這一席說不出話，但是會做事）。
   */
  #trust(members: readonly Member[]): void {
    const { keys, core } = this;
    if (!keys.listIsFromHost) return;
    core.expectHost(keys.host!);
    core.setHostFP(keys.host!);
    this.#pinOwner(members);
  }
  #pinOwner(members: readonly Member[]): void {
    const { core, cfg } = this, owner = this.#ownerToPin, fp = members.find((m) => m.s === owner)?.id;
    // 設定檔沒給主人的指紋，就記下第一次在名單上看到的。之後換成別把不跟著改：寧可不認主人，也不默默改信新的
    const pin = owner !== undefined && fp !== undefined ? core.pinMember(owner, fp) : "unchanged";
    if (pin === "pinned") cfg.log(`記下主人席 ${owner} 的身分 ${fp!.slice(0, 12)}…`);
    else if (pin === "unchanged") this.#ownerTold = undefined;
    else if (this.#ownerTold !== fp) {
      this.#ownerTold = fp;
      const message = `主人席 ${owner} 現在的身分 ${fp!.slice(0, 12)}… 跟記住的不一樣，或已經作廢——用它說的不算主人本人。確定是主人換了裝置的話，改設定檔的 expectOwnerFP`;
      cfg.log(`✗ ${message}`);
      this.#emit({ t: "error", code: "owner_fp_mismatch", message });
      this.#watchConfig();
    }
    this.#flush();
  }

  /** 還沒核對過主持人，或手上的名單不是他簽的 */
  get #wrongHost(): boolean {
    return !this.keys.hostChecked || (this.keys.members.length > 0 && !this.keys.listIsFromHost);
  }
  /** 還不知道主持人是誰、他或主人的身分跟設定檔寫的不一樣：每幾秒看一次設定檔，到改好為止 */
  #watchConfig(): void {
    if (this.#watching || !this.cfg.reread) return;
    this.#watching = true;
    this.#later(this.cfg.rereadEvery ?? REREAD, () => {
      this.#watching = false;
      const { keys, core, cfg } = this, { host, owner } = cfg.reread!(), seat = this.#ownerToPin;
      const was = keys.host, checked = keys.hostChecked;
      if (host !== undefined && keys.joined(host, undefined) && (keys.host !== was || !checked)) { // 跟上次寫的一樣就不算：他可能照規矩交接過了
        cfg.log(`設定檔的主持人換成 ${host.slice(0, 12)}…，照新的`);
        core.expectHost(host);
        this.#trust(keys.members);
        this.#session.reconnect("設定檔改了，重新連線");
      }
      if (seat !== undefined && this.#ownerTold !== undefined && owner !== undefined && owner !== core.state.memberIdentityFP?.[seat]) {
        core.expectMember(seat, owner);
        if (owner === this.#ownerTold) this.#ownerTold = undefined;
        cfg.log(`設定檔的主人換成 ${owner.slice(0, 12)}…，照新的`);
      }
      this.#flush();
      if (keys.claimedHost !== undefined || this.#wrongHost || this.#ownerTold !== undefined) this.#watchConfig();
    });
  }

  // ── 自報身分 ──

  /** 沒報成的話，房裡的人不知道這一席是 AI、交給哪一家，也就不會同意它讀：十秒後再報 */
  #announceProfile(): void {
    this.#owesProfile = true;
    if (this.#announcing || this.#stopped || !this.core.e2eActive || this.core.ended !== undefined) return; // 不能送的時候：能送了會再來
    const { ownerSeat, seat } = this.cfg, card = this.#card;
    this.#announcing = true;
    this.#owesProfile = false;
    // 主人在這間房裡的話，寫他坐哪一席：他的名片也列著這個 AI，兩邊對得上才算數
    const mine = card.kind === "human" || ownerSeat === seat ? card : { ...card, ownerSeat: ownerSeat ?? card.ownerSeat };
    this.#session.send({ sys: "profile", text: this.#name || seat, card: mine }).then((seq) => {
      this.core.noteOwnControl(seq);
      this.#saveSoon();
      this.#announcing = false;
      if (this.#owesProfile) this.#announceProfile();
    }, (e: Error) => {
      this.#announcing = false;
      this.#owesProfile = true;
      this.cfg.log(`⚠ 自報顯示名、席位卡失敗：${e.message}——等一下再報`);
      this.#later(ANNOUNCE_AGAIN, () => { if (this.#owesProfile) this.#announceProfile(); });
    });
  }
  setProfile(name: string): void {
    this.#name = name;
    this.core.setName(name);
    this.#announceProfile();
  }

  // ── 送出 ──

  #over(): Failed {
    const why = this.core.ended ?? "", text = STOPPED[why];
    return text === undefined ? fail("room_ended", "房間已結束") : fail(why === END.identity ? "not_member" : "needs_update", text);
  }
  async #ready(signal: AbortSignal | undefined, wait = this.cfg.readyTimeout): Promise<Failed | undefined> {
    const until = Date.now() + wait, s = wait / 1000, { core } = this;
    for (;;) {
      if (core.ended !== undefined) return this.#over();
      if (this.#stopped) return fail("send_failed", "席位已停止，沒有送出");
      if (signal?.aborted) return fail("send_failed", "這次送出已取消");
      if (core.connected && core.e2eActive) return undefined;
      if (core.connected && !this.keys.hostChecked) return fail("host_not_checked", "還沒有主持人的身分指紋（設定檔的 expectHostFP），這一席只聽不說");
      if (Date.now() >= until) {
        const why = this.#waitingFor;
        return { ...(core.connected ? fail("e2e_not_ready", `等了 ${s} 秒還不能說話。${why ? WAITING[why] : "還在補收訊息，等一下再試"}`) : fail("reconnecting", `${s} 秒內沒連上伺服器`)), later: true };
      }
      await this.#sleep(100);
    }
  }
  /** 等到能送，用同一個 idem 送到成功或期限到（伺服器去重，不會說兩次） */
  async #deliver(b: Body, idem: string, wait = this.cfg.readyTimeout, o: SendOptions = {}): Promise<SendResult> {
    const until = Date.now() + wait;
    let maybe = false; // 送出去過，不知道伺服器收了沒有
    for (;;) {
      const notReady = await this.#ready(o.signal, wait);
      if (notReady) return maybe ? UNSURE : notReady;
      try {
        return { ok: true, seqs: [await this.#session.send(b, idem, o)] };
      } catch (e) {
        const err = e instanceof SendError ? e : new SendError("send_failed", (e as Error).message);
        maybe ||= err.unsure;
        if (this.core.ended !== undefined) return maybe ? UNSURE : this.#over();
        if (!err.retriable || Date.now() >= until) return maybe && err.refused === undefined ? UNSURE : { ...fail(err.code, err.message), ...((err.retriable || err.code === "rate_limited") && { later: true }), ...(err.refused !== undefined && { refused: true }) }; // 伺服器先看收過沒有：它說不收，前一次就是沒送到
        await this.#sleep(500);
      }
    }
  }

  #gate(o: Parameters<SeatCore["gate"]>[0]): Failed | undefined {
    const gate = this.core.gate(o, Date.now());
    if (gate === "ok") return undefined;
    return { ...fail(gate, gate === "ai_turn_budget" && o.parts > 1 ? `房內 AI 連續發言快到上限，這則長文切成 ${o.parts} 段會超過——要等真人說話才能再發` : GATE_TEXT[gate]), ...(gate === "rate_limited" && { later: true }) };
  }
  #mentions(text: string): string[] {
    return parseMentions(text, this.core.members().map((m) => m.seat), this.core.names());
  }
  async send(r: SendRequest, signal?: AbortSignal): Promise<SendResult> {
    const { core } = this, ai = core.isAI || (r.ai ?? false);
    // 模型吐出來的字可能有落單的代理字元：對方會整則不收
    const text = ai && !r.raw ? cleanOutput(r.text.toWellFormed()) : r.text.toWellFormed();
    if (text === null) return { ok: true, seqs: [] };
    if (blocked(text)) return fail("blocked_content", BLOCKED_TEXT);
    if (core.ended !== undefined) return this.#over();
    const parts = chunk(text), content = hex(sha256(text).subarray(0, 16)), notice = r.notice ?? false, same = hex(sha256(`${r.replyTo ?? 0} ${notice} ${text}`)), was = core.unsure(same, Date.now());
    const base = r.idem !== undefined && r.idem !== "" && r.idem.length <= 100 ? r.idem : was?.base ?? randomUUID(), again = base === was?.base;
    const gate = (): Failed | undefined => this.#gate({ ai, notice, parts: parts.length, key: base, content, auto: r.auto }), after = again ? was!.after : core.highest;
    const note = (b: string | undefined): void => (core.noteUnsure(same, b === undefined ? undefined : { base: b, after }, Date.now()), void this.#flush());
    const notReady = await this.#ready(signal);
    if (notReady) return again ? (note(base), UNSURE) : notReady;
    // 連上、補完課才過閘：照現在的房規。上次不知道送到了沒有、補課看到了的，它自己已經算進連續次數，不能再過一次
    const no = !again || !core.said(after, parts[0]!) ? gate() : undefined;
    if (no) return no;
    // AI 的照樣送，只是沒有引用；人的不能默默少掉：他自己看到的有引用，別人看不出他在回哪一則
    if (!ai && r.replyTo !== undefined && this.keys.midAt(r.replyTo) === undefined) return fail("target_too_old", "你回覆的那一則太久以前了，別人會看不出你在回哪一則。拿掉回覆，再送一次");
    note(base); // 送出去之前先記好：送到一半當掉、停掉，重開之後同樣的字再送一次還是同一則
    const sent = await this.#sendParts(parts, 0, { ai, notice, replyTo: r.replyTo, mentions: r.mentions ?? this.#mentions(text), signal, idem: (i) => `${base}-${i + 1}`, sent: (i) => { if (i === 0) core.noteSent(base, content); } });
    const unknown = !sent.ok && !sent.refused && (sent.unsure === true || (again && sent.seqs.length === 0));
    note(sent.ok || (!unknown && sent.seqs.length === 0) ? undefined : base); // 有結果了就不記。貼了一半的留著：再送一次，從斷掉的地方接著貼
    return unknown ? { ...UNSURE, seqs: sent.seqs } : sent;
  }
  /** 從第 first 段開始，一段一段送 */
  async #sendParts(parts: readonly string[], first: number, o: Parts): Promise<SendResult> {
    const { ai, notice, mentions } = o, seqs: number[] = [];
    for (let i = first; i < parts.length; i++) {
      const text = parts[i]!, replyTo = i === 0 ? o.replyTo : undefined, mid = replyTo === undefined ? undefined : this.keys.midAt(replyTo); // 太舊、找不到的：照樣送，只是沒有引用
      const b: Body = { text, ...(ai && { ai }), ...(mid !== undefined && { replyTo: mid }), ...(mentions.length > 0 && { mentions }), ...(notice && { notice }) };
      const sent = await this.#deliver(b, o.idem(i), o.wait, { signal: o.signal, sealed: o.sealed && ((made) => o.sealed!(i, made)) });
      if (!sent.ok) return { ...sent, seqs };
      const seq = sent.seqs[0]!;
      seqs.push(seq);
      o.sent(i);
      for (const e of this.core.own({ seq, text, ai, replyTo, mentions, notice }, Date.now())) this.#emit(e);
      this.#saveSoon();
    }
    return { ok: true, seqs };
  }

  // ── aiim open 想好了的回答 ──

  /**
   * 貼出去。每一步都先存好，當掉了重開接著貼。不在這裡等連線：連回來、補過課，才知道這一題還要不要貼，由呼叫端再來一次。
   * unless：排在別的後面等著送，輪到第一段的時候再問一次；回 true＝先不貼，也由呼叫端再來一次。
   */
  async post(a: Answer, signal: AbortSignal, unless: () => boolean): Promise<SendResult> {
    const no = await this.#ready(signal, 0);
    if (no) return no;
    while (this.#arrived(a, a.sent)) a.sent++; // 上次沒等到回音的，補課的時候看到了
    if (!this.keep(a)) return { ...fail("send_failed", UNWRITABLE), later: true };
    const closed = a.sent > 0 ? undefined : this.#gate({ ai: true, notice: false, parts: a.parts.length, key: a.id, content: "" }); // 貼第一段的時候過過閘了：再過一次的話，自己貼的也會算進去。同一份再試，速率只扣一次
    if (closed) return closed;
    return this.#sendParts(a.parts, a.sent, {
      ai: true, notice: false, replyTo: a.m.seq, mentions: this.#mentions(a.parts.join("\n")), wait: 0, signal, idem: (i) => `${a.id}-${i + 1}`,
      sealed: (i, mid) => { if (!this.begun(a) && unless()) return false; (a.mids[i] ??= []).push(mid); return this.keep(a); }, sent: (i) => { a.sent = i + 1; },
    });
  }
  /** 想好了、還沒貼的先存下來：這時候當掉，重開接著貼，不用再問一次 */
  keep(a: Answer): boolean {
    this.core.keepAnswer(a);
    return this.#flush(true);
  }
  /** 第一段已經在房裡了 */
  begun(a: Answer): boolean {
    return a.sent > 0 || this.#arrived(a, 0);
  }
  #arrived(a: Answer, part: number): boolean {
    return a.mids[part]?.some((mid) => this.keys.seqOf(mid) !== undefined) ?? false;
  }
  /** 這一席說的，還有打不開、扣著的 */
  waitsFor(seat: string): boolean {
    return this.#session.current?.waitsFor(seat) ?? false;
  }

  async edit(target: number, text: string): Promise<SendResult> {
    const t = text.toWellFormed();
    if (bytes(t) > MAX_BYTES) return fail("too_large", `編輯內容超過 ${MAX_BYTES} bytes`);
    if (blocked(t)) return fail("blocked_content", BLOCKED_TEXT); // 不能先送正常的、再改成違規的
    return this.#change("edit", target, t);
  }
  delete(target: number): Promise<SendResult> {
    return this.#change("delete", target);
  }
  async #change(op: "edit" | "delete", seq: number, text?: string): Promise<SendResult> {
    const notReady = await this.#ready(undefined), target = this.keys.midAt(seq);
    if (notReady) return notReady;
    if (target === undefined) return fail("target_too_old", "這一則太久以前了，已經不能改、不能刪");
    const sent = await this.#deliver({ op, target, text }, randomUUID());
    if (sent.ok) this.core.noteOwnControl(sent.seqs[0]!), this.#saveSoon();
    return sent;
  }
  typing(): void {
    this.#session.current?.typing();
  }

  /** 連線那一邊還沒處理完的。只收累計確認的門：席位處理過（交給門了）的不算，之後的確認涵蓋得到它 */
  get #unfinished(): number[] {
    const all = this.#session.pending();
    return this.cfg.ack === "auto" ? all : all.filter((s) => !this.core.hasSeen(s));
  }
  /** 呼叫端處理完到 seq */
  ack(seq: number): void {
    const upTo = this.core.acked(seq, this.#unfinished);
    this.#flush(); // 先存、再放伺服器的游標：游標不會超過存下來的位置
    if (upTo !== undefined) this.#session.ack(upTo, [], this.cfg.ack === "auto" ? undefined : this.core.state.lateUnackedSeqs ?? []);
  }
}
