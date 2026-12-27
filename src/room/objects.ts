// 協定 v4 簽過的物件（第 3、5、6、10 章）與信封、訊息的寫法（第 6.2、7 章）。
// 這裡只看格式與簽章；簽的人有沒有權力、現在能不能用，由 keys.ts 決定。
import { fields, parseStrict, type Fields, type Value } from "../crypto/strict-json.ts";
import * as s1 from "../crypto/suite1.ts";

type Bytes = Uint8Array;
export type Wire = { p: string; s: string };
/** invalid＝格式不對或驗不過；newer＝要更新才看得懂 */
export type Rejected = "invalid" | "newer";
export const DAY = 86_400_000;
export const isHash = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
export const isValidSeat = (s: unknown): s is string => typeof s === "string" && /^[A-Z]{1,8}$/.test(s);
/** 席位的順序：A…Z、AA、AB… */
export const bySeat = (a: string, b: string): number => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
export const validWs = (s: string): boolean => /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(s);
/** 房號、附件的編號：伺服器給的那一種寫法 */
export const isUUID = (v: unknown): v is string => typeof v === "string" && validWs(v) && v === v.toLowerCase();
const isRoom = (ws: unknown, room: string): boolean => ws === room && isUUID(room);
const whole = (v: unknown): v is number => typeof v === "number";

type Kind = "seat" | "commit" | "revoke" | "release";
interface Signed { wire: Wire; id: string; body: Fields; signer: string }
const COMMON = ["t", "v", "suite", "id", "ts", "crit"];
const KNOWN: Record<Kind, ReadonlySet<string>> = {
  seat: new Set([...COMMON, "ws", "seat", "kem", "msg", "suites", "join"]), commit: new Set([...COMMON, "ws", "epoch", "prev", "seats", "kid", "end"]), revoke: new Set(COMMON),
  release: new Set([...COMMON, "version", "file", "sha256", "node"]),
};

/** 順序：量長度 → 解析、取出種類與套件 → 驗章 → crit。驗過章才會叫人更新 */
function openSigned(wire: Value | undefined, kind: Kind): Signed | Rejected {
  const w = fields(wire), p = s1.strictB64(w?.p), s = s1.strictB64(w?.s);
  if (!p || !s || p.length > 65_536 || s.length > 8_192) return "invalid";
  const body = fields(parseStrict(p));
  if (body?.t !== kind || body.v !== 4 || !whole(body.suite)) return "invalid";
  if (body.suite !== s1.SUITE) return "newer";
  const signer = s1.strictB64(body.id);
  if (!signer || !s1.verifyIdentity(signer, p, `AIIM-v4/${kind}`, s)) return "invalid";
  if (body.crit !== undefined) {
    if (!Array.isArray(body.crit) || body.crit.some((k) => typeof k !== "string")) return "invalid";
    if (body.crit.some((k) => !KNOWN[kind].has(k as string))) return "newer";
  }
  return { wire: { p: w!.p as string, s: w!.s as string }, id: s1.hash32(p).toString("hex"), body, signer: s1.fingerprint(signer) };
}
export function sign(kind: Kind, content: object, by: s1.IdentityKey): Wire {
  const p = Buffer.from(JSON.stringify({ ...content, t: kind, v: 4, suite: s1.SUITE, id: by.publicKey.toString("base64") }));
  return { p: p.toString("base64"), s: by.sign(p, `AIIM-v4/${kind}`).toString("base64") };
}

/** 撤銷（第 10 章）：被作廢的那把身分的指紋 */
export function readRevoke(wire: Value | undefined): string | undefined {
  const o = openSigned(wire, "revoke");
  return typeof o !== "string" && whole(o.body.ts) ? o.signer : undefined;
}

/** 這個程式的新版（setup/update.ts）：跟協定裡簽過的物件同一種寫法，發行的人簽 */
export interface Release { signer: string; version: string; file: string; sha256: string; /** 最低要哪一版 Node */ node: string }
export function readRelease(wire: Value | undefined): Release | undefined {
  const o = openSigned(wire, "release");
  if (typeof o === "string") return undefined;
  const { version, file, sha256, node } = o.body, isVersion = (v: unknown): v is string => typeof v === "string" && /^\d{1,6}(\.\d{1,6}){1,3}$/.test(v);
  return isVersion(version) && isVersion(node) && isHash(sha256) && file === `aiim-${version}.mjs` ? { signer: o.signer, version, file, sha256, node } : undefined;
}

// ── 席位資料（第 5 章）──

export interface SeatRecord {
  wire: Wire;
  /** 這一份的編號：訊息指名用的是哪一份 */
  id: string;
  signer: string;
  seat: string;
  kem: Buffer;
  messageKey: Buffer;
  at: number;
}
/** 開著的時候每 6 天換一份。名單 7 天換一次：比它早換，新的一代生效的那一刻才不會剛好太舊、要先換一份才能講話 */
export const RECORD_RENEW = 6 * DAY;
/** 比這一代的名單早超過這麼多就先換、再講話 */
export const RECORD_LIFETIME = 7 * DAY;
/** 簽訊息用的那一份最多比那一代的名單早這麼多：7 天，加上兩邊的時鐘各差一天 */
export const RECORD_LEAD = 9 * DAY;

export function readRecord(wire: Value | undefined, room: string): SeatRecord | Rejected {
  const o = openSigned(wire, "seat");
  if (typeof o === "string") return o;
  const { ws, seat, ts, suites, join } = o.body, kem = s1.strictB64(o.body.kem), messageKey = s1.strictB64(o.body.msg, 97);
  if (!isRoom(ws, room) || !isValidSeat(seat) || !kem || !s1.isKemKey(kem) || !messageKey || !s1.isMessageKey(messageKey) || !whole(ts)) return "invalid";
  if (!Array.isArray(suites) || !suites.every((x) => whole(x) && x <= 0xffff) || (join !== undefined && !s1.strictB64(join, 32))) return "invalid";
  return { wire: o.wire, id: o.id, signer: o.signer, seat, kem, messageKey, at: ts };
}
export const makeRecord = (room: string, seat: string, kem: Bytes, msg: Bytes, ts: number, join: Bytes | undefined, by: s1.IdentityKey): Wire =>
  sign("seat", { ws: room, seat, kem: Buffer.from(kem).toString("base64"), msg: Buffer.from(msg).toString("base64"), ts, suites: [s1.SUITE], ...(join && { join: Buffer.from(join).toString("base64") }) }, by);

// ── 名單（第 6.1 章）──

export interface Member {
  s: string; id: string; since: number;
  /** 第 1…open 代也看得到：開房時就邀請的，主持人還一個人的時候講的 */
  open?: number;
  host: boolean;
}
export const sees = (m: Member, epoch: number): boolean => epoch >= m.since || epoch <= (m.open ?? 0);
export interface Commit {
  wire: Wire;
  id: string;
  signer: string;
  room: string;
  epoch: number;
  prev: string;
  at: number;
  members: Member[];
  kid: string;
  ends: boolean;
}
const MAX_EPOCH = 2 ** 50;

export function readCommit(wire: Value | undefined, room: string): Commit | Rejected {
  const o = openSigned(wire, "commit");
  if (typeof o === "string") return o;
  const { ws, epoch, prev, ts, seats, kid, end } = o.body;
  if (!isRoom(ws, room) || !whole(epoch) || epoch < 1 || epoch > MAX_EPOCH || (prev !== "" && !isHash(prev)) || !whole(ts)) return "invalid";
  const base = { wire: o.wire, id: o.id, signer: o.signer, room, epoch, prev, at: ts };
  if (end !== undefined) return end === true && seats === undefined && kid === undefined ? { ...base, members: [], kid: "", ends: true } : "invalid";
  if (!isHash(kid) || !Array.isArray(seats) || seats.length > 256) return "invalid";
  const members: Member[] = [];
  for (const row of seats) {
    const { s, id, since, open, host = false } = fields(row) ?? {}, last = members.at(-1);
    if (!isValidSeat(s) || !isHash(id) || !whole(since) || since < 1 || since > epoch || typeof host !== "boolean") return "invalid";
    if (open !== undefined && (!whole(open) || open < 1 || open >= since)) return "invalid";
    // 照席位、再照指紋排，不重複：同一份名單只有一種寫法。一席只有一把身分，只有主持人那一席可以好幾把：不然主持人能在別人的席位悄悄多列一把
    // 自己的，再用那一席說話，本人看不出來
    if (last && (last.s === s ? !(last.id < id && last.host && host) : bySeat(last.s, s) > 0)) return "invalid";
    members.push({ s, id, since, ...(open !== undefined && { open }), host });
  }
  return members.some((m) => m.host) ? { ...base, members, kid, ends: false } : "invalid";
}

// ── 信封（第 6.2 章）：一個信封就是這一席該有的全部 ──

export const MAX_KEYS = 64;
/** 開不了（不是封給這一把的、被改過、別的房、別份名單的）＝undefined */
export function openBox(box: string, seat: string, key: s1.KemKey, commit: Commit): Map<number, Buffer> | undefined {
  const b = s1.strictB64(box), plain = b && key.open(b, s1.boxInfo(commit.room, commit.epoch, seat, key.publicKey, Buffer.from(commit.id, "hex")));
  if (!plain || plain.length < 3 || plain[0] !== 0) return undefined;
  const n = plain.readUInt16BE(1), keys = new Map<number, Buffer>();
  if (n < 1 || n > MAX_KEYS || plain.length !== 3 + n * 40) return undefined;
  for (let i = 0, last = commit.epoch + 1; i < n; i++) {
    const at = 3 + i * 40, epoch = Number(plain.readBigUInt64BE(at));
    if (epoch < 1 || epoch >= last || (i === 0 && epoch !== commit.epoch)) return undefined; // 由新到舊、不重複，第一把就是這一代
    keys.set(epoch, plain.subarray(at + 8, at + 40));
    last = epoch;
  }
  return keys;
}

// ── 訊息（第 7 章）──

/** 這一則放在哪裡：哪間房、第幾代、哪一份名單、哪一席、那一代的群鑰 */
export interface Place { epoch: number; header: Buffer; sender: Buffer }
export function place(room: string, epoch: number, seat: string, commit: Bytes, key: Bytes): Place {
  const header = s1.header(room, epoch, seat, commit);
  return { epoch, header, sender: s1.senderKey(key, header) };
}
export interface Message {
  body: Buffer;
  /** 簽的人說他用的是哪一份席位資料 */
  record: string;
  n: number;
  at: number;
  prev: string;
  /** 簽章蓋住的位元組 */
  signed: Buffer;
  signature: Buffer;
  /** 這一則的編號：回覆、編輯、刪除指的是它 */
  mid: string;
}
/** payload 是 60,000 bytes 時，內容最多這麼長 */
export const MAX_BODY = 44_620;
/** 內容以外固定的部分：長度 4、席位資料 32、n 8、時間 8、上一則 32、簽章 96 */
const OVERHEAD = 180, BLOCK = 128;

const signedBytes = (at: Place, body: Bytes, tail: Bytes, prev: Bytes): Buffer => Buffer.concat([s1.tag("msg-sig"), at.header, tail, s1.hash(body), prev]);

export function sealMessage(body: Bytes, at: Place, record: Bytes, key: s1.MessageKey, n: number, ts: number, prev: Bytes, random?: Bytes): { payload: string; mid: string } {
  const tail = Buffer.concat([record, s1.u64(n), s1.u64(ts)]), signed = signedBytes(at, body, tail, prev);
  const pad = Buffer.alloc((BLOCK - ((OVERHEAD + body.length) % BLOCK)) % BLOCK);
  const box = s1.sealInner(Buffer.concat([s1.u32(body.length), body, tail, prev, key.sign(signed), pad]), at.sender, at.header, random);
  return { payload: `{"e2e":4,"e":${at.epoch},"b":"${box.toString("base64")}"}`, mid: s1.hash32(signed).toString("hex") };
}
export function openMessage(box: Bytes, at: Place): Message | undefined {
  const inner = s1.openInner(box, at.sender, at.header);
  if (!inner || inner.length < OVERHEAD || inner.length % BLOCK !== 0) return undefined;
  const size = inner.readUInt32BE(0), pad = inner.length - OVERHEAD - size;
  if (pad < 0 || pad >= BLOCK || inner.subarray(inner.length - pad).some((x) => x !== 0)) return undefined;
  const rest = inner.subarray(4 + size), body = inner.subarray(4, 4 + size), prev = rest.subarray(48, 80);
  const n = Number(rest.readBigUInt64BE(32)), ts = Number(rest.readBigUInt64BE(40));
  if (!Number.isSafeInteger(n) || !Number.isSafeInteger(ts)) return undefined;
  const signed = signedBytes(at, body, rest.subarray(0, 48), prev);
  return { body, record: rest.toString("hex", 0, 32), n, at: ts, prev: prev.toString("hex"), signed, signature: rest.subarray(80, 176), mid: s1.hash32(signed).toString("hex") };
}
/** 外層。其他寫法（沒加密的、舊版的信封）＝沒有，一律不收 */
export function readEnvelope(payload: string): { epoch: number; box: Buffer } | undefined {
  const o = payload.isWellFormed() ? fields(parseStrict(Buffer.from(payload))) : undefined, box = s1.strictB64(o?.b), epoch = o?.e;
  return o?.e2e === 4 && box && whole(epoch) && epoch >= 1 && epoch <= MAX_EPOCH ? { epoch, box } : undefined;
}
