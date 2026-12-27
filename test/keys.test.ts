// 鑰匙那一層、看過的訊息、撤銷清單（跟 Swift 對答案的在 parity.test.ts）。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import * as s1 from "../src/crypto/suite1.ts";
import { CannotSend, RoomKeys } from "../src/room/keys.ts";
import * as o from "../src/room/objects.ts";
import { CAPACITY, SeenMessages } from "../src/room/seen.ts";
import { Revocations, type RevocationPage } from "../src/state/revocations.ts";
import { Person, placeOf, sealBox, turn, type Row, type Turn } from "./host.ts";
import { RELAY } from "../src/site.ts";
import { WS, keys, setOwn, type KeyOp } from "./parity.ts";

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), "aiim-keys-")), text = (s: string): Uint8Array => Buffer.from(s), T0 = 1_790_000_000_000, { DAY } = o;
const record = (w: o.Wire): o.SeatRecord => { const r = o.readRecord({ ...w }, WS); assert.ok(typeof r !== "string"); return r; };
const commit = (w: o.Wire): o.Commit => { const c = o.readCommit({ ...w }, WS); assert.ok(typeof c !== "string", String(c)); return c; };

test("每一步都重開程式、從檔案讀回來，答案一樣", () => {
  // 只有「中間可能少了幾則」與「有人提出來的新主持人」是這次開著才記的
  const lasting = (rows: unknown[]): unknown[] => (rows as [unknown[], unknown[]][]).map(([out, state]) => [out[0] === "message" ? out.slice(0, 8) : out, state.toSpliced(5, 1)]);
  const all = JSON.parse(fs.readFileSync(new URL("./fixtures/parity-keys.json", import.meta.url), "utf8")) as { q: { room: string; seat: string; ops: KeyOp[] } }[];
  for (const { q } of all) {
    const dir = tmp(), ops = { ...q, ops: q.ops.filter((x) => x.op !== "revoke" && x.op !== "waiting") }; // 「在等什麼」要看有沒有人提出新主持人
    assert.deepEqual(lasting(keys(ops, dir, true)), lasting(keys(ops)));
    if (process.platform !== "win32") for (const f of fs.readdirSync(dir)) assert.equal(fs.statSync(path.join(dir, f)).mode & 0o777, 0o600);
  }
});

test("封訊息：編號一直往上、接在上一則後面；沒送出去就退回來", () => {
  const host = new Person(WS, "A", T0), me = new s1.IdentityKey(), k = new RoomKeys(WS, "B"), why = (f: () => unknown): string => { try { f(); return "可以"; } catch (e) { assert.ok(e instanceof CannotSend); return e.why; } };
  k.joined(host.fp, Buffer.alloc(32, 7));
  assert.equal(why(() => k.seal(text("x"), T0)), "waitingForHost");
  const mine = record(k.recordToPublish(me, undefined, T0)!.wire);
  assert.equal((JSON.parse(Buffer.from(mine.wire.p, "base64").toString()) as { join: string }).join, s1.joinProof(Buffer.alloc(32, 7), WS, "B", me.fingerprint).toString("base64"), "證明拿到的是這條連結");
  assert.equal(k.recordToPublish(me, undefined, T0 + 1000)!.id, mine.id, "還不知道收了沒有：同一份再送");
  k.published(mine.id, T0);
  assert.equal(k.recordToPublish(me, [mine.id], T0 + 1000), undefined);
  assert.ok(k.recordToPublish(me, ["f".repeat(64)], T0 + 1000), "伺服器上的不是手上這一份：重做");
  k.refusedRecord();
  const first = turn(WS, 1, "", [{ s: "A", id: host.fp, since: 1, host: true }, { s: "B", id: me.fingerprint, since: 1 }], T0, host.identity), c = commit(first.wire);
  assert.deepEqual(k.adopt(c, 0, 0, {}, T0), { is: "adopted", epoch: 1, isNew: true, hasKey: false, gap: false });
  assert.equal(why(() => k.seal(text("x"), T0)), "noKey");
  assert.deepEqual(k.adopt(c, 0, 0, { [mine.id]: sealBox(WS, first, "B", mine.kem, new Map([[1, first.key]])) }, T0), { is: "adopted", epoch: 1, isNew: false, hasKey: true, gap: false });
  const at = placeOf(WS, first, "B"), read = (payload: string): o.Message => o.openMessage(o.readEnvelope(payload)!.box, at)!;
  const a = k.seal(text('{"text":"1"}'), T0), b = k.seal(text('{"text":"2"}'), T0);
  assert.ok(b.n > a.n);
  k.notSent(b.mid);
  const d = read(k.seal(text('{"text":"3"}'), T0).payload);
  assert.deepEqual([d.prev, d.body.toString()], [a.mid, '{"text":"3"}'], "退回來之後，鏈沒有斷");
  assert.equal(why(() => k.seal(Buffer.alloc(o.MAX_BODY + 1), T0)), "tooLarge");
  assert.ok(k.seal(Buffer.alloc(o.MAX_BODY, 65), T0).payload.length <= 60_000);
});

test("一席只有一把身分；只有主持人那一席可以好幾把，每一把都要標 host", () => {
  const [A, A2, B, B2] = ["A", "A", "B", "B"].map((s) => new Person(WS, s, T0)) as [Person, Person, Person, Person], row = (p: Person, host = p.seat === "A") => ({ s: p.seat, id: p.fp, since: 1, ...(host && { host }) });
  const reads = (...rows: Row[]): boolean => typeof o.readCommit({ ...turn(WS, 1, "", rows, T0, A.identity).wire }, WS) !== "string";
  assert.deepEqual([reads(row(A), row(B)), reads(row(A), row(A2), row(B)), reads(row(A), row(B), row(B2)), reads(row(A), row(A2, false))], [true, true, false, false]);
});

test("交接：採用一份名單之後，誰能簽下一份只看這一份上的主持人；使用者改認了別把，就只認那一把", () => {
  const [A, A2, C, X] = ["A", "A", "C", "A"].map((s) => new Person(WS, s, T0)) as [Person, Person, Person, Person], c = { s: "C", id: C.fp, since: 1 }, row = (p: Person): Row => ({ s: "A", id: p.fp, since: 1, host: true });
  const begin = (): RoomKeys => { const k = new RoomKeys(WS, "C"); k.joined(A.fp, undefined); setOwn(k, C.now.own, T0); return k; }, adopt = (k: RoomKeys, t: Turn): string => k.adopt(commit(t.wire), 0, 0, { [C.now.id]: sealBox(WS, t, "C", C.now.kem.publicKey, new Map([[t.epoch, t.key]])) }, T0).is;
  const list = (n: number, prev: string, by: Person, ...hosts: Person[]): Turn => turn(WS, n, prev, [...hosts.map(row), c], T0 + n, by.identity), t1 = list(1, "", A, A);
  // 只列新的：之後新的簽才算，手上這一份照樣能用
  const k = begin(), t2 = list(2, t1.id, A, A2);
  assert.deepEqual([adopt(k, t1), adopt(k, t2), k.host, k.canSend, k.listIsFromHost], ["adopted", "adopted", A2.fp, true, true]);
  assert.deepEqual([adopt(k, list(3, t2.id, A, A)), adopt(k, list(3, t2.id, A2, A2))], ["notHost", "adopted"]);
  // 兩把一起列，舊的自己簽一份不列自己的
  const k2 = begin(), both = list(2, t1.id, A, A, A2), alone = list(3, both.id, A, A2);
  assert.deepEqual([adopt(k2, t1), adopt(k2, both), k2.host, adopt(k2, alone), k2.host, adopt(k2, list(4, alone.id, A, A)), adopt(k2, list(4, alone.id, A2, A2))], ["adopted", "adopted", A.fp, "adopted", A2.fp, "notHost", "adopted"]);
  // 改認了別把：不在手上這一份的主持人裡，就只認他
  const k3 = begin();
  adopt(k3, t1);
  k3.joined(X.fp, undefined);
  assert.deepEqual([k3.canSend, adopt(k3, list(2, t1.id, A, A)), adopt(k3, list(2, t1.id, X, X)), k3.canSend], [false, "notHost", "adopted", true]);
});

test("自己的身分、主持人的身分作廢了：不能送，說得出是哪一種；整席換成別把身分，不說成在等主持人", () => {
  const A = new Person(WS, "A", T0), [C, other] = ["C", "C"].map((s) => new Person(WS, s, T0)) as [Person, Person], gone = new Set<string>(), k = new RoomKeys(WS, "C", { revoked: (fp) => gone.has(fp) }), host = { s: "A", id: A.fp, since: 1, host: true };
  const why = (): string => { try { k.seal(text("x"), T0); return "可以"; } catch (e) { return (e as CannotSend).why; } }, t1 = turn(WS, 1, "", [host, { s: "C", id: C.fp, since: 1 }], T0, A.identity);
  k.joined(A.fp, undefined);
  setOwn(k, C.now.own, T0);
  k.adopt(commit(t1.wire), 0, 0, { [C.now.id]: sealBox(WS, t1, "C", C.now.kem.publicKey, new Map([[1, t1.key]])) }, T0);
  assert.deepEqual([k.canSend, k.waitingFor(C.fp)], [true, undefined]);
  gone.add(A.fp);
  assert.deepEqual([k.canSend, why(), k.waitingFor(C.fp)], [false, "hostVoid", "hostRevoked"]);
  gone.clear(), gone.add(C.fp);
  assert.deepEqual([k.canSend, why(), k.waitingFor(C.fp)], [false, "identityVoid", "identityVoid"]);
  gone.clear();
  const t2 = turn(WS, 2, t1.id, [host, { s: "C", id: other.fp, since: 2 }], T0, A.identity);
  k.adopt(commit(t2.wire), 0, 0, {}, T0);
  assert.equal(k.waitingFor(C.fp), "replaced");
  k.adopt(commit(turn(WS, 3, t2.id, [host], T0, A.identity).wire), 0, 0, {}, T0);
  assert.equal(k.waitingFor(C.fp), "removed");
});

test("扣著的位置：重開之後補來的內容換過了，不收；一樣的照收", () => {
  const A = new Person(WS, "A", T0), B = new Person(WS, "B", T0), C = new Person(WS, "C", T0), dir = tmp(), rows: Row[] = [{ s: "A", id: A.fp, since: 1, host: true }, { s: "B", id: B.fp, since: 1 }, { s: "C", id: C.fp, since: 1 }], t1 = turn(WS, 1, "", rows, T0, A.identity), t2 = turn(WS, 2, t1.id, [rows[0]!, rows[2]!], T0, A.identity);
  let k = new RoomKeys(WS, "C", { dir });
  const adopt = (t: Turn, at: number, keys: Turn[]): string => k.adopt(commit(t.wire), at, at, { [C.now.id]: sealBox(WS, t, "C", C.now.kem.publicKey, new Map(keys.map((x) => [x.epoch, x.key]))) }, T0).is;
  k.joined(A.fp, undefined);
  setOwn(k, C.now.own, T0);
  adopt(t1, 0, [t1]);
  k.learn(record(B.now.own.wire));
  const early = B.say(text('{"text":"早就說的"}'), placeOf(WS, t1, "B"), T0).payload; // 收到的時候解不開的，先扣著
  assert.equal(k.open('{"e2e":4,"e":900,"b":"AAAA"}', 1, "B").is, "waitList");
  k.hold(2, early); // 扣滿了、同一席前面還有扣著的，也是記這個
  adopt(t2, 2, [t2, t1]); // B 被移除了
  k = new RoomKeys(WS, "C", { dir });
  const late = B.say(text('{"text":"移除之後才寫的"}'), placeOf(WS, t1, "B"), T0).payload;
  assert.deepEqual([k.open(late, 1, "B"), k.open(early, 2, "B").is], [{ is: "refused", why: "replay" }, "message"]);
});

test("自己說過的，被擠出記錄之後伺服器換個位置再給一次：一樣認得出是舊的", () => {
  const A = new Person(WS, "A", T0), C = new Person(WS, "C", T0), k = new RoomKeys(WS, "C"), t1 = turn(WS, 1, "", [{ s: "A", id: A.fp, since: 1, host: true }, { s: "C", id: C.fp, since: 1 }], T0, A.identity);
  k.joined(A.fp, undefined);
  setOwn(k, C.now.own, T0);
  k.adopt(commit(t1.wire), 0, 0, { [C.now.id]: sealBox(WS, t1, "C", C.now.kem.publicKey, new Map([[1, t1.key]])) }, T0);
  k.learn(record(A.now.own.wire));
  const mine = k.seal(text('{"text":"我說的"}'), T0);
  k.accepted(mine, 1);
  for (let i = 2; i <= CAPACITY + 1; i++) k.accepted(k.seal(text("{}"), T0), i);
  assert.deepEqual(k.open(mine.payload, CAPACITY + 5, "C"), { is: "refused", why: "replay" });
});

test("開房時就邀請、晚到的人（open）：看得到第 1…open 代，中間的算加入之前的；名單、訊息接不起來是正常的", () => {
  const [A, B, C] = ["A", "B", "C"].map((s) => new Person(WS, s, T0)) as [Person, Person, Person], k = new RoomKeys(WS, "C"), host = { s: "A", id: A.fp, since: 1, host: true }, b = { s: "B", id: B.fp, since: 2 };
  const t1 = turn(WS, 1, "", [host], T0, A.identity), t2 = turn(WS, 2, t1.id, [host, b], T0 + 1, A.identity), t3 = turn(WS, 3, t2.id, [host, b, { s: "C", id: C.fp, since: 3, open: 1 }], T0 + 2, A.identity);
  const say = (s: string, t: typeof t1): string => A.say(text(s), placeOf(WS, t, "A"), T0).payload, [m1, m2, m3] = [say("歡迎", t1), say("跟 B 說的", t2), say("C 來了", t3)];
  k.joined(A.fp, undefined);
  setOwn(k, C.now.own, T0);
  k.learn(record(A.now.own.wire));
  assert.deepEqual(k.adopt(commit(t1.wire), 0, 0, {}, T0), { is: "adopted", epoch: 1, isNew: true, hasKey: false, gap: false });
  assert.equal(k.open(m1, 1, "A").is, "waitList");
  assert.deepEqual(k.adopt(commit(t3.wire), 2, 1, { [C.now.id]: sealBox(WS, t3, "C", C.now.kem.publicKey, new Map([[3, t3.key], [1, t1.key]])) }, T0), { is: "adopted", epoch: 3, isNew: true, hasKey: true, gap: false });
  const read = (payload: string, seq: number): unknown[] => { const x = k.open(payload, seq, "A"); return [x.is, x.is === "message" && x.gap]; };
  assert.deepEqual([read(m1, 1), read(m2, 2), read(m3, 3)], [["message", false], ["early", false], ["message", false]]);
});

test("晚到，連讓自己進來的那一份名單都清掉了：開場的跟之後的照樣不說少了；之後的真的少了，還是說", () => {
  const [A, C] = ["A", "C"].map((s) => new Person(WS, s, T0)) as [Person, Person], k = new RoomKeys(WS, "C"), host = { s: "A", id: A.fp, since: 1, host: true }, c = { s: "C", id: C.fp, since: 3, open: 1 };
  const t1 = turn(WS, 1, "", [host], T0, A.identity), t2 = turn(WS, 2, t1.id, [host], T0 + 1, A.identity), t3 = turn(WS, 3, t2.id, [host, c], T0 + 2, A.identity), t4 = turn(WS, 4, t3.id, [host, c], T0 + 3, A.identity);
  const say = (t: typeof t1): string => A.say(text("話"), placeOf(WS, t, "A"), T0).payload, m = [t1, t2, t4, t4, t4].map(say);
  k.joined(A.fp, undefined);
  setOwn(k, C.now.own, T0);
  k.learn(record(A.now.own.wire));
  k.adopt(commit(t1.wire), 0, 0, {}, T0);
  k.adopt(commit(t4.wire), 2, 1, { [C.now.id]: sealBox(WS, t4, "C", C.now.kem.publicKey, new Map([[4, t4.key], [1, t1.key]])) }, T0);
  assert.deepEqual([[0, 1], [2, 3], [4, 5]].map(([i, seq]) => { const x = k.open(m[i!]!, seq!, "A"); return x.is === "message" && x.gap; }), [false, false, true]);
});

test("開房時就邀請、晚到，之後又換了裝置：新的這台從頭補課，放行舊的那台的那一份名單不算接不起來", () => {
  const [A, old, C] = ["A", "C", "C"].map((s) => new Person(WS, s, T0)) as [Person, Person, Person], k = new RoomKeys(WS, "C"), host = { s: "A", id: A.fp, since: 1, host: true }, row = (id: string) => ({ s: "C", id, since: 3, open: 1 });
  const t1 = turn(WS, 1, "", [host], T0, A.identity), t2 = turn(WS, 2, t1.id, [host], T0 + 1, A.identity), t3 = turn(WS, 3, t2.id, [host, row(old.fp)], T0 + 2, A.identity), t4 = turn(WS, 4, t3.id, [host, row(C.fp)], T0 + 3, A.identity);
  k.joined(A.fp, undefined);
  setOwn(k, C.now.own, T0);
  assert.deepEqual([t1, t3, t4].map((t) => { const a = k.adopt(commit(t.wire), 0, 0, {}, T0); return a.is === "adopted" && a.gap; }), [false, false, false]);
});

test("上一則不知道送到了沒有：補課收完還沒看到＝沒送到，下一則接在它前面那一則後面。重開之後也記得", () => {
  const A = new Person(WS, "A", T0), C = new Person(WS, "C", T0), dir = tmp(), open = (): RoomKeys => new RoomKeys(WS, "C", { dir }), t1 = turn(WS, 1, "", [{ s: "A", id: A.fp, since: 1, host: true }, { s: "C", id: C.fp, since: 1 }], T0, A.identity);
  let k = open();
  k.joined(A.fp, undefined);
  setOwn(k, C.now.own, T0);
  k.adopt(commit(t1.wire), 0, 0, { [C.now.id]: sealBox(WS, t1, "C", C.now.kem.publicKey, new Map([[1, t1.key]])) }, T0);
  const prevOf = (payload: string): string => o.openMessage(o.readEnvelope(payload)!.box, placeOf(WS, t1, "C"))!.prev, one = k.seal(text("一"), T0);
  k.accepted(one, 1);
  k.seal(text("掉了"), T0);
  k = open();
  k.caughtUp();
  const two = k.seal(text("二"), T0);
  assert.equal(prevOf(two.payload), one.mid);
  k = open();
  assert.equal(k.open(two.payload, 2, "C").is, "message"); // 補課裡看到了：其實送到了
  k.caughtUp();
  assert.equal(prevOf(k.seal(text("三"), T0).payload), two.mid);
});

test("席位資料送到了、沒等到回應，隔很久重做一份：封給前一份的信封照樣開得了", () => {
  const A = new Person(WS, "A", T0), me = new s1.IdentityKey(), k = new RoomKeys(WS, "B"), rows = [{ s: "A", id: A.fp, since: 1, host: true }, { s: "B", id: me.fingerprint, since: 1 }], t1 = turn(WS, 1, "", rows, T0, A.identity);
  k.joined(A.fp, undefined);
  const lost = record(k.recordToPublish(me, undefined, T0)!.wire), again = record(k.recordToPublish(me, undefined, T0 + 2 * DAY)!.wire);
  assert.notEqual(again.id, lost.id);
  k.published(again.id, T0 + 2 * DAY);
  assert.deepEqual([k.isMine([lost.id]), k.isMine([again.id]), k.isMine(["f".repeat(64)]), k.isMine([])], [true, true, false, false]);
  assert.deepEqual(k.adopt(commit(t1.wire), 0, 0, { [lost.id]: sealBox(WS, t1, "B", lost.kem, new Map([[1, t1.key]])) }, T0 + 2 * DAY), { is: "adopted", epoch: 1, isNew: true, hasKey: true, gap: false });
});

test("席位資料 6 天一換（名單 7 天換一次，要比它早）：舊的那把信封鑰匙留 14 天；時鐘調回去、伺服器有更新的都做得出更新的一份", () => {
  const me = new s1.IdentityKey(), k = new RoomKeys(WS, "B");
  const publish = (now: number): o.SeatRecord => { const r = record(k.recordToPublish(me, undefined, now)!.wire); k.published(r.id, now); return r; };
  const first = publish(T0);
  assert.equal(k.recordToPublish(me, [first.id], T0 + 6 * DAY - 1), undefined);
  assert.ok(k.recordToPublish(me, [first.id], T0 + 6 * DAY));
  k.refusedRecord();
  k.stateForTesting.oldKems = [];
  const second = publish(T0 + 7 * DAY);
  assert.notEqual(second.id, first.id);
  assert.equal(k.stateForTesting.oldKems.length, 1);
  assert.ok(publish(T0 + 14 * DAY + 1).at > second.at);
  assert.ok(publish(T0 + 21 * DAY + 2));
  assert.equal(k.stateForTesting.oldKems.length, 2, "超過 14 天的丟掉");
  k.refusedRecord(T0 + 40 * DAY);
  k.stateForTesting.renew = true;
  assert.equal(record(k.recordToPublish(me, undefined, T0)!.wire).at, T0 + 40 * DAY + 1, "比伺服器手上那一份新");
});

test("鑰匙檔：寫不進去就不算；內容壞了改名留著；讀不到不當成新的", { skip: process.platform === "win32" }, () => {
  const dir = tmp(), logs: string[] = [], open = (): RoomKeys => new RoomKeys(WS, "B", { dir, log: (s) => logs.push(s) }), file = path.join(dir, `${WS}.B.room`);
  const k = open();
  assert.ok(k.joined("ab".repeat(32), undefined));
  fs.mkdirSync(`${file}.tmp-${process.pid}`); // 暫存檔的位置被佔住：寫不進去
  assert.equal(k.joined("cd".repeat(32), undefined), false);
  assert.equal(k.host, "ab".repeat(32), "手上的不變");
  fs.rmdirSync(`${file}.tmp-${process.pid}`);
  fs.chmodSync(file, 0o644);
  assert.throws(open, /權限/);
  fs.writeFileSync(file, "{壞的");
  fs.chmodSync(file, 0o600);
  assert.equal(open().host, undefined);
  assert.equal(fs.readdirSync(dir).filter((f) => f.includes(".corrupt-")).length, 1);
  assert.equal(logs.length, 1);
});

test("看過的：補送照收、換位置不收、事後插進來的不收；扣著的那幾則重開之後還認得", () => {
  const file = path.join(tmp(), "x.seen"), a = new SeenMessages(file);
  assert.equal(a.observe("m1", 1, 100, "B.x"), "fresh");
  assert.equal(a.observe("m1", 1, 100, "B.x"), "again");
  assert.equal(a.observe("m1", 5, 100, "B.x"), "replay");
  a.hold(6, "雜湊");
  assert.equal(a.observe("m9", 9, 900, "B.x"), "fresh");
  const b = new SeenMessages(file);
  assert.equal(b.observe("m7", 7, 700, "B.x"), "replay", "位置比收過的小，也沒有扣著");
  assert.deepEqual([b.heldAs(6), b.heldAs(7)], ["雜湊", undefined]);
  assert.equal(b.observe("m6", 6, 600, "B.x"), "fresh", "本來就扣著");
  assert.deepEqual([b.seqOf("m9"), b.midAt(9), new SeenMessages(file).seqOf("m6")], [9, "m9", 6]);
  fs.appendFileSync(file, "寫到一半");
  assert.equal(new SeenMessages(file).observe("m1", 3, 100, "B.x"), "replay");
});

test("看過的：被擠掉的，靠每一席最大的編號擋；檔案不會一直長", () => {
  const file = path.join(tmp(), "x.seen"), a = new SeenMessages(file), N = CAPACITY * 2 + 50;
  for (let i = 1; i <= N; i++) assert.equal(a.observe(`m${i}`, i, 1000 + i, "B.x"), "fresh");
  assert.equal(a.observe("m1", N + 1, 1001, "B.x"), "replay");
  const lines = fs.readFileSync(file, "utf8").split("\n").length;
  assert.ok(lines < CAPACITY * 2 + 10, String(lines));
  const b = new SeenMessages(file);
  assert.equal(b.observe("m1", N + 1, 1001, "B.x"), "replay");
  assert.equal(b.observe(`m${N}`, N, 1000 + N, "B.x"), "again");
  assert.equal(b.observe("new", N + 1, 1001 + N, "B.x"), "fresh");
});

test("撤銷清單：自己驗簽章，接著上次的位置拉；不照協定的一頁不採用", async () => {
  const dir = tmp(), id = new s1.IdentityKey(), url = new URL("https://r.example/"), wire = o.sign("revoke", { ts: 5 }, id), odd = o.sign("commit", { ts: 5 }, new s1.IdentityKey());
  const asked: number[] = [];
  const page = (since: number): Promise<RevocationPage> => { asked.push(since); return Promise.resolve({ now: since === 0 ? 500 : since, more: false, entries: since === 0 ? [{ at: 400, r: wire }, { at: 500, r: odd }] : [] }); };
  const r = new Revocations(dir, url);
  await r.sync(page);
  assert.equal(r.has(id.fingerprint), true);
  const again = new Revocations(dir, new URL("https://r.example"));
  assert.equal(again.has(id.fingerprint), true);
  await again.sync(page);
  assert.deepEqual(asked, [0, 500]);
  const other = new Revocations(tmp(), url), far = Date.now() + 9e12;
  await other.sync(() => Promise.resolve({ now: far, more: false, entries: [] }));
  await other.sync((since) => { assert.equal(since, 0, "空的一頁說自己在很遠的未來：不推進"); return Promise.resolve({ now: far, more: false, entries: [{ at: 1, r: wire }] }); });
  assert.equal(other.has(id.fingerprint), true, "那一筆是真的，照收");
  await other.sync((since) => { assert.equal(since, 0, "now 不是最後一筆的時間：不推進"); return Promise.resolve({ now: 0, more: false, entries: Array.from({ length: 101 }, () => ({ at: 1, r: odd })) }); });
});

test("撤銷清單的額度：一般的伺服器一輩子最多 10,000 筆；官方的每天補滿，被灌過垃圾之後真的那一筆照樣收得到", async () => {
  const wire = (): { fp: string; r: o.Wire } => { const id = new s1.IdentityKey(); return { fp: id.fingerprint, r: o.sign("revoke", { ts: 5 }, id) }; }, day = 86_400_000;
  const full = (relay: string, more: object): string => { const dir = tmp(); fs.writeFileSync(path.join(dir, "revocations.json"), JSON.stringify({ v: 1, revoked: [], cursors: { [relay]: 7 }, ...more }), { mode: 0o600 }); return dir; };
  const page = (...x: { r: o.Wire }[]) => (since: number): Promise<RevocationPage> => Promise.resolve(since === 7 ? { now: 9, more: false, entries: x.map(({ r }) => ({ at: 9, r })) } : { now: since, more: false, entries: [] });
  const saved = (dir: string): { revoked: string[]; cursors: Record<string, number> } => JSON.parse(fs.readFileSync(path.join(dir, "revocations.json"), "utf8")) as never;
  const other = "https://r.example", a = wire(), b = wire(), dir = full(other, { counts: { [other]: 10_000 } }), general = new Revocations(dir, new URL(other));
  await general.sync(page(a), T0);
  assert.deepEqual([general.has(a.fp), saved(dir).cursors[other]], [false, 7]);
  const near = full(other, { counts: { [other]: 9_999 } }), last = new Revocations(near, new URL(other));
  await last.sync(page(a, b), T0);
  assert.deepEqual([last.has(a.fp), last.has(b.fp), saved(near).revoked, saved(near).cursors[other]], [true, false, [a.fp], 7], "還收得下的照收，超過的不採用，位置不往前");
  // 存的時候剛好寫不進去，再試一次：不能因為記憶體裡已經有了就少算一筆
  if (process.platform !== "win32") {
    const again = full(other, { counts: { [other]: 9_999 } }), r = new Revocations(again, new URL(other)), block = path.join(again, `revocations.json.tmp-${process.pid}`);
    fs.mkdirSync(block);
    await assert.rejects(r.sync(page(a, b), T0));
    const early = r.has(a.fp);
    fs.rmdirSync(block);
    await r.sync(page(a, b), T0);
    assert.deepEqual([early, saved(again).revoked, saved(again).cursors[other]], [true, [a.fp], 7]);
    // 沒存成的那一筆這次開著已經算作廢了：下一頁換成別的，也不能多收
    const gone = full(other, { counts: { [other]: 9_999 } }), q = new Revocations(gone, new URL(other)), full2 = path.join(gone, `revocations.json.tmp-${process.pid}`);
    fs.mkdirSync(full2);
    await assert.rejects(q.sync(page(a), T0));
    fs.rmdirSync(full2);
    await q.sync(page(b), T0);
    assert.deepEqual([q.has(a.fp), q.has(b.fp), saved(gone).revoked], [true, false, []]);
  }
  // 官方的：以前記過幾筆不算；額度用完的那一次照樣當成作廢，先不存、位置不往前，補滿了再存
  const home = full(RELAY, { counts: { [RELAY]: 10_000 }, budgets: { [RELAY]: { tokens: 1.5, at: T0 / 1000 } } }), official = new Revocations(home, new URL(RELAY));
  await official.sync(page(a, b), T0);
  assert.deepEqual([official.has(a.fp), official.has(b.fp), saved(home).revoked, saved(home).cursors[RELAY]], [true, true, [a.fp], 7]);
  await official.sync(page(a, b), T0 + day);
  assert.deepEqual([saved(home).revoked, saved(home).cursors[RELAY]], [[a.fp, b.fp].sort(), 9]);
});
