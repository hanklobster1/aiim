// 測試用的假主持人與假成員：做名單、封信封、講話。這個程式本身只當成員，所以放在 test/。
import { randomBytes } from "node:crypto";
import * as s1 from "../src/crypto/suite1.ts";
import * as o from "../src/room/objects.ts";

/** 一席在一台裝置上：身分，加上這幾天用的席位資料 */
export interface Own { wire: o.Wire; kem: string; message: string }
export class Person {
  readonly identity: s1.IdentityKey;
  readonly records: { id: string; at: number; key: s1.MessageKey; kem: s1.KemKey; own: Own }[] = [];
  readonly room: string;
  readonly seat: string;
  n = 0;
  prev = "0".repeat(64);
  constructor(room: string, seat: string, now: number, identity = new s1.IdentityKey()) {
    [this.room, this.seat, this.identity] = [room, seat, identity];
    this.renew(now);
  }
  get fp(): string { return this.identity.fingerprint; }
  get now(): Person["records"][number] { return this.records.at(-1)!; }
  renew(at: number, by = this.identity): Own {
    const kem = new s1.KemKey(), key = new s1.MessageKey(), wire = o.makeRecord(this.room, this.seat, kem.publicKey, key.publicKey, at, undefined, by);
    const own = { wire, kem: Buffer.from(kem.seed).toString("base64"), message: key.raw.toString("base64") };
    this.records.push({ id: s1.hash32(Buffer.from(wire.p, "base64")).toString("hex"), at, key, kem, own });
    return own;
  }
  say(body: Uint8Array, at: o.Place, ts: number, record = this.now, key = record.key): { payload: string; mid: string } {
    this.n = Math.max(this.n + 1, ts);
    const m = o.sealMessage(body, at, Buffer.from(record.id, "hex"), key, this.n, ts, Buffer.from(this.prev, "hex"));
    this.prev = m.mid;
    return m;
  }
}

export interface Row { s: string; id: string; since: number; open?: number; host?: boolean }
export interface Turn { epoch: number; key: Buffer; id: string; wire: o.Wire; at: number; seats: Row[] }
/** 一份名單。seats 照席位、再照指紋排 */
export function turn(room: string, epoch: number, prev: string, rows: Row[], ts: number, by: s1.IdentityKey, key = randomBytes(32), more: object = {}): Turn {
  const seats = rows.toSorted((a, b) => o.bySeat(a.s, b.s) || (a.id < b.id ? -1 : 1));
  const wire = o.sign("commit", { ws: room, epoch, prev, ts, kid: s1.kid(room, epoch, key), seats, ...more }, by);
  return { epoch, key, id: s1.hash32(Buffer.from(wire.p, "base64")).toString("hex"), wire, at: ts, seats };
}
/** keys：第幾代 → 群鑰 */
export function sealBox(room: string, t: { epoch: number; id: string }, seat: string, kem: Uint8Array, keys: ReadonlyMap<number, Uint8Array>): string {
  const rows = [...keys].sort(([a], [b]) => b - a).slice(0, o.MAX_KEYS);
  const plain = Buffer.concat([Buffer.of(0), s1.u16(rows.length), ...rows.flatMap(([e, k]) => [s1.u64(e), k])]);
  return s1.kemSeal(kem, s1.boxInfo(room, t.epoch, seat, kem, Buffer.from(t.id, "hex")), plain).toString("base64");
}
export const placeOf = (room: string, t: Turn, seat: string): o.Place => o.place(room, t.epoch, seat, Buffer.from(t.id, "hex"), t.key);
