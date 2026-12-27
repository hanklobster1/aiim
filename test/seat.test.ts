// 一席從頭到尾：放行、收、送、斷線重連、換代、重開、換憑證。
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { Json } from "../src/bytes.ts";
import { DeadLinks, RelayHTTP, redeem } from "../src/net/relay-http.ts";
import { IdentityKey, KemKey, MessageKey } from "../src/crypto/suite1.ts";
import { HELD_LIMIT } from "../src/room/connection.ts";
import { makeRecord } from "../src/room/objects.ts";
import { recordCheck } from "../src/room/session.ts";
import { AgentSeat, SeatInUse, type SeatConfig } from "../src/seat/agent-seat.ts";
import type { SeatEvent, SeatMessage } from "../src/seat/core.ts";
import { safetyCode } from "../src/seat/safety-code.ts";
import { FakeRoom, WS } from "./fake-room.ts";
import { Person } from "./host.ts";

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
  get messages(): SeatMessage[] {
    return this.events.flatMap((e) => (e.t === "message" ? [e.m] : []));
  }
  has(text: string): SeatMessage | undefined {
    return this.messages.find((m) => m.text.includes(text));
  }
  code(code: string): SeatEvent | undefined {
    return this.events.find((e) => "code" in e && e.code === code);
  }
}
async function room(t: TestContext): Promise<{ r: FakeRoom; url: string; root: string }> {
  const r = new FakeRoom();
  t.after(() => r.stop());
  return { r, url: await r.start(), root: fs.mkdtempSync(path.join(os.tmpdir(), "aiim-seat-")) };
}
const wait = (ms: number): Promise<void> => new Promise((done) => { setTimeout(done, ms); });
const seqs = (x: Awaited<ReturnType<AgentSeat["send"]>>): number[] => (assert.ok(x.ok, x.ok ? "" : `${x.code}：${x.message}`), x.seqs);

test("加入、收、送：放行之後才看得到，只有被點名才觸發", async (t) => {
  const { r, url, root } = await room(t);
  r.say("B", { text: "還沒有人進來的時候說的 @C" });
  const s = await Seat.open(t, r, url, root);
  assert.equal(seqs(await s.seat.send({ text: "<think>想一下</think>大家好 @A" })).length, 1);
  const seen = r.read().find((m) => m.text === "大家好 @A")!;
  assert.deepEqual([seen.from, seen.ai, seen.mentions], ["C", true, ["A"]]);
  const profile = await r.until(() => r.read().find((m) => m.sys === "profile" && m.text === "小明"), 5_000);
  assert.deepEqual((profile.card as { ownerSeat?: string }).ownerSeat, "A", "名片寫主人坐哪一席");
  r.say("B", { text: "沒有叫誰" });
  r.say("A", { text: "@小明 在嗎" });
  const m = await r.until(() => s.has("在嗎"));
  assert.deepEqual([m.trigger, m.triggerReason, m.owner, m.mentions, s.has("沒有叫誰")?.triggerReason], [true, "mention", true, ["C"], "not_mentioned"]);
  assert.equal(s.has("還沒有人進來"), undefined, "加入以前的看不到");
  assert.deepEqual(await s.seat.send({ text: "NO_REPLY" }), { ok: true, seqs: [] });
  assert.equal(s.seat.core.state.hostFP, r.host.fp);
});

test("回覆、編輯、刪除：外面用第幾則，線上寫的是那一則的編號", async (t) => {
  const { r, url, root } = await room(t), s = await Seat.open(t, r, url, root);
  await r.until(() => s.seat.core.e2eActive);
  const asked = r.say("B", { text: "@C 幾點" }), mid = r.read().find((m) => m.seq === asked)!.mid;
  await r.until(() => s.has("幾點"));
  const [mine] = seqs(await s.seat.send({ text: "三點", replyTo: asked })), sent = r.read().find((m) => m.seq === mine)!;
  assert.equal(sent.replyTo, mid);
  seqs(await s.seat.edit(mine!, "四點"));
  assert.deepEqual(r.read().filter((m) => m.op).map((m) => [m.op, m.target, m.text]), [["edit", sent.mid, "四點"]]);
  r.say("B", { text: "改成五點", op: "edit", target: mid });
  const e = await r.until(() => s.has("改成五點"));
  assert.deepEqual([e.op, e.target], ["edit", asked]);
  r.say("B", { op: "delete", target: "0".repeat(64) }); // 這台沒有的那一則：沒有東西可以刪
  r.say("B", { text: "回我自己", replyTo: mid });
  assert.equal((await r.until(() => s.has("回我自己"))).replyTo, asked);
  assert.equal(s.messages.filter((m) => m.op === "delete").length, 0);
  const no = await s.seat.edit(9999, "x");
  assert.equal(no.ok ? "" : no.code, "target_too_old");
});

test("斷線：重連補課，斷線期間的送出等連上才送、只送一次", async (t) => {
  const { r, url, root } = await room(t), s = await Seat.open(t, r, url, root);
  seqs(await s.seat.send({ text: "第一則" }));
  r.refuse = [{ status: 503 }];
  r.drop("C");
  await r.until(() => s.events.some((e) => e.t === "connection" && !e.connected));
  r.say("A", { text: "你不在的時候說的 @C" });
  seqs(await s.seat.send({ text: "斷線時送的" }));
  assert.equal((await r.until(() => s.has("你不在"))).trigger, true);
  assert.equal(r.read().filter((m) => m.text === "斷線時送的").length, 1);
  assert.deepEqual(r.connects.map(([, epoch]) => epoch), [0, 2], "重連時說手上有第幾代");
});

test("送到了、回音卻掉了：用同一個編號再送，伺服器只收一次，之後的接得起來", async (t) => {
  const { r, url, root } = await room(t), s = await Seat.open(t, r, url, root);
  const b = await Seat.open(t, r, url, root, { seat: "B", token: "tok-B", stateDir: path.join(root, "b") });
  seqs(await s.seat.send({ text: "嗨" }));
  await r.until(() => b.has("嗨"));
  r.mute = true;
  const sending = s.seat.send({ text: "回音掉了" });
  await r.until(() => r.read().some((m) => m.text === "回音掉了"));
  r.mute = false;
  r.drop("C");
  const [seq] = seqs(await sending);
  assert.deepEqual(r.read().filter((m) => m.text === "回音掉了").map((m) => m.seq), [seq]);
  seqs(await s.seat.send({ text: "下一則" }));
  await r.until(() => b.has("下一則"));
  assert.equal(b.code("sender_gap"), undefined);
});

test("送到了、回音沒來就斷線，時間內連不回來：說不知道送到了沒有；還沒送就斷線的才說沒連上", async (t) => {
  const { r, url, root } = await room(t), s = await Seat.open(t, r, url, root, { readyTimeout: 1_000 });
  await r.until(() => s.seat.core.e2eActive);
  seqs(await s.seat.send({ text: "嗨" }));
  r.mute = true;
  const sending = s.seat.send({ text: "可能到了" });
  await r.until(() => r.read().some((m) => m.text === "可能到了"));
  r.refuse = Array.from({ length: 5 }, () => ({ status: 503 }));
  r.drop("C");
  assert.deepEqual([await sending, await s.seat.send({ text: "沒有送" })].map((x) => !x.ok && [x.code, x.unsure ?? false]), [["send_failed", true], ["reconnecting", false]]);
  [r.mute, r.refuse] = [false, []];
  await r.until(() => s.seat.core.e2eActive, 20_000);
  const [seq] = seqs(await s.seat.send({ text: "可能到了" })), [two] = seqs(await s.seat.send({ text: "可能到了" }));
  assert.deepEqual([r.read().filter((m) => m.text === "可能到了").map((m) => m.seq), two! > seq!], [[seq, two], true], "同樣的字再送一次，算同一則；之後又說一次的，是新的一則");
});

test("不知道送到了沒有、其實送到了：同樣的字再送一次，不能說「AI 連續說太多，沒有送出」", async (t) => {
  const { r, url, root } = await room(t), s = await Seat.open(t, r, url, root, { readyTimeout: 1_000 });
  await r.until(() => s.seat.core.e2eActive);
  r.say("A", { sys: "room-policy", policy: { aiTurnBudget: 1 } });
  await r.until(() => s.seat.core.status().aiTurnBudget === 1);
  r.mute = true;
  const sending = s.seat.send({ text: "可能到了" });
  await r.until(() => r.read().some((m) => m.text === "可能到了"));
  r.refuse = [{ status: 503 }];
  r.drop("C");
  assert.equal((await sending).ok, false);
  r.mute = false;
  await r.until(() => s.seat.core.e2eActive && s.seat.core.streak === 1, 20_000);
  assert.deepEqual(seqs(await s.seat.send({ text: "可能到了" })), r.read().filter((m) => m.text === "可能到了").map((m) => m.seq));
});

test("不知道送到了沒有，還沒弄清楚就又送了一次、又關掉重開：同樣的字還是同一則，房裡只有一次", { skip: process.platform === "win32" }, async (t) => {
  const { r, url, root } = await room(t), one = await Seat.open(t, r, url, root, { readyTimeout: 700 }), block = path.join(root, "roomkeys", `${WS}.C.room.tmp-${process.pid}`);
  await r.until(() => one.seat.core.e2eActive);
  await wait(300);
  r.mute = true;
  const sending = one.seat.send({ text: "只能有一次" });
  await r.until(() => r.read().some((m) => m.text === "只能有一次"));
  r.refuse = [{ status: 503 }];
  r.drop("C");
  const first = await sending;
  r.mute = false;
  const away = await one.seat.send({ text: "只能有一次" }); // 還沒連回來
  await r.until(() => one.seat.core.e2eActive, 20_000);
  fs.mkdirSync(block); // 暫存檔的位置被佔住：封不出來
  const full = await one.seat.send({ text: "只能有一次" });
  fs.rmdirSync(block);
  assert.deepEqual([first, away, full].map((x) => !x.ok && x.unsure), [true, true, true]);
  one.seat.stop();
  const two = await Seat.open(t, r, url, root);
  await r.until(() => two.seat.core.e2eActive);
  const seq = seqs(await two.seat.send({ text: "只能有一次" }));
  assert.deepEqual([seq, two.seat.core.state.unsure], [r.read().filter((m) => m.text === "只能有一次").map((m) => m.seq), undefined]);
  assert.equal(seqs(await two.seat.send({ text: "只能有一次" }))[0]! > seq[0]!, true, "確定送到了之後又說一次：是新的一則");
});

test("自動已讀：處理到哪存好了，才跟伺服器說；存不下的，自己又說了話、存得下的時候補上", { skip: process.platform === "win32" }, async (t) => {
  const { r, url, root } = await room(t), s = await Seat.open(t, r, url, root), block = path.join(root, "seat", `state.json.tmp-${process.pid}`), read = (): number => r.acks.get("C") ?? 0;
  await r.until(() => s.seat.core.e2eActive);
  await wait(300);
  fs.mkdirSync(block);
  const seq = r.say("B", { text: "@C 在嗎" });
  await r.until(() => s.has("在嗎"));
  await wait(300);
  const before = read();
  fs.rmdirSync(block);
  await s.seat.send({ text: "在" });
  await r.until(() => read() >= seq, 3_000);
  assert.ok(before < seq, `還沒存好就說讀到第 ${before} 則`);
  fs.mkdirSync(block);
  const two = r.say("B", { text: "@C 還在嗎" });
  await r.until(() => s.has("還在嗎"));
  await wait(300);
  fs.rmdirSync(block);
  r.say("B", { sys: "profile", text: "改了名字" }); // 之後只有人改名字：那一條路自己存，也要一起說
  await r.until(() => read() >= two, 3_000);
});

test("一開始就存不下：說得出來，不會看起來好好的卻一直不回", { skip: process.platform === "win32" }, async (t) => {
  const { r, url, root } = await room(t), block = path.join(root, "seat", `state.json.tmp-${process.pid}`);
  (await Seat.open(t, r, url, root)).seat.stop();
  fs.mkdirSync(block);
  const s = new Seat(), events: SeatEvent[] = [];
  let door: ((e: SeatEvent) => void) | undefined; // 門是開好席位之後才接上的
  s.seat = await AgentSeat.open({ ws: WS, seat: "C", token: "tok-C", relay: new URL(url), card: { kind: "agent" }, expectHostFP: r.host.fp, mode: "mentions", maxRepliesPerMinute: 0, maxTriggerAge: 600, root, stateDir: path.join(root, "seat"), ack: "manual", deliversForMe: false, readyTimeout: 1_000, version: "0", log: () => {} }, (e) => door?.(e));
  t.after(() => s.seat.stop());
  door = (e) => events.push(e);
  s.seat.start();
  await r.until(() => s.seat.core.e2eActive);
  fs.rmdirSync(block);
  assert.ok(events.some((e) => e.t === "warning" && e.code === "state_unwritable"));
});

test("自己的名片、編輯也記著是自己說的：伺服器清掉了，不算有沒看到的", async (t) => {
  const { r, url, root } = await room(t), s = await Seat.open(t, r, url, root);
  await r.until(() => s.seat.core.e2eActive && r.read().some((m) => m.from === "C" && m.sys === "profile"));
  const [seq] = seqs(await s.seat.send({ text: "一" }));
  await s.seat.edit(seq!, "二");
  const mine = r.read().filter((m) => m.from === "C").map((m) => m.seq), { ownSeqs = [], ownControls = [] } = s.seat.core.state;
  assert.deepEqual([mine.length >= 3, ownSeqs, [...ownSeqs, ...ownControls].sort((a, b) => a - b)], [true, [seq], mine]);
});

test("送到一半關掉（伺服器收下了、回音還沒到）：重開之後同樣的字再送一次，還是同一則", async (t) => {
  const { r, url, root } = await room(t), one = await Seat.open(t, r, url, root);
  await r.until(() => one.seat.core.e2eActive);
  await wait(300);
  r.mute = true;
  const sending = one.seat.send({ text: "送到一半" });
  await r.until(() => r.read().some((m) => m.text === "送到一半"));
  one.seat.stop();
  await sending;
  r.mute = false;
  const two = await Seat.open(t, r, url, root);
  await r.until(() => two.seat.core.e2eActive);
  assert.deepEqual([seqs(await two.seat.send({ text: "送到一半" })), two.seat.core.state.unsure], [r.read().filter((m) => m.text === "送到一半").map((m) => m.seq), undefined]);
});

test("不知道送到了沒有、其實沒送到，這時別的 AI 又說了一則：再送一次照現在的房規，不能越過上限", async (t) => {
  const { r, url, root } = await room(t), s = await Seat.open(t, r, url, root, { readyTimeout: 1_000 });
  await r.until(() => s.seat.core.e2eActive);
  r.say("A", { sys: "room-policy", policy: { aiTurnBudget: 1 } });
  r.say("B", { text: "真人說的" });
  await r.until(() => s.has("真人說的") && s.seat.core.status().aiTurnBudget === 1);
  await wait(300);
  r.eat = "C"; // 掉在路上
  const sending = s.seat.send({ text: "沒送到的" });
  await wait(300);
  r.refuse = [{ status: 503 }];
  r.drop("C");
  const first = await sending;
  r.say("D", { text: "別的 AI", ai: true });
  r.eat = undefined;
  await r.until(() => s.seat.core.e2eActive && s.has("別的 AI"), 20_000);
  const again = await s.seat.send({ text: "沒送到的" });
  assert.deepEqual([!first.ok && first.unsure, !again.ok && again.code, r.read().some((m) => m.text === "沒送到的")], [true, "ai_turn_budget", false]);
  r.say("B", { text: "又有人說話了" });
  await r.until(() => s.has("又有人"));
  assert.ok((await s.seat.send({ text: "沒送到的" })).ok);
});

test("斷線的時候要送的：連回來、補完課，照那時候的房規", async (t) => {
  const { r, url, root } = await room(t), s = await Seat.open(t, r, url, root);
  await r.until(() => s.seat.core.e2eActive);
  r.say("A", { sys: "room-policy", policy: { aiTurnBudget: 1 } });
  r.say("B", { text: "真人說的" });
  await r.until(() => s.has("真人說的") && s.seat.core.status().aiTurnBudget === 1);
  r.refuse = [{ status: 503 }];
  r.drop("C");
  await r.until(() => !s.seat.core.connected);
  const sending = s.seat.send({ text: "我也說" });
  r.say("D", { text: "別的 AI", ai: true });
  const got = await sending;
  assert.deepEqual([!got.ok && got.code, r.read().some((m) => m.text === "我也說")], ["ai_turn_budget", false]);
});

test("又說了一次「不知道送到了沒有」：從這一次重新算一小時", async (t) => {
  const { r, url, root } = await room(t), s = await Seat.open(t, r, url, root, { readyTimeout: 500 });
  await r.until(() => s.seat.core.e2eActive);
  await wait(300);
  r.mute = true;
  const sending = s.seat.send({ text: "可能到了" });
  await r.until(() => r.read().some((m) => m.text === "可能到了"));
  r.refuse = Array.from({ length: 5 }, () => ({ status: 503 }));
  r.drop("C");
  await sending;
  const [was] = s.seat.core.state.unsure!, early = Date.now() - 59 * 60_000;
  s.seat.core.state.unsure = [{ ...was!, at: early }];
  const again = await s.seat.send({ text: "可能到了" }), [now] = s.seat.core.state.unsure;
  assert.deepEqual([!again.ok && again.unsure, now!.base, now!.after, now!.at > early + 3_000_000], [true, was!.base, was!.after, true]);
});

test("長文第一段其實到了、第二段太大送不出去：說得出真的原因，不一直叫它原樣再送", async (t) => {
  const { r, url, root } = await room(t), s = await Seat.open(t, r, url, root, { readyTimeout: 1_000 }), text = "b".repeat(23_992) + '"'.repeat(23_000);
  await r.until(() => s.seat.core.e2eActive);
  await wait(300);
  r.mute = true;
  const sending = s.seat.send({ text });
  await r.until(() => r.read().some((m) => String(m.text).startsWith("(1/2)")));
  r.refuse = [{ status: 503 }];
  r.drop("C");
  assert.equal((await sending as { unsure?: boolean }).unsure, true);
  r.mute = false;
  await r.until(() => s.seat.core.e2eActive, 20_000);
  const again = await s.seat.send({ text });
  assert.deepEqual([!again.ok && again.code, !again.ok && again.unsure, again.seqs.length], ["too_large", undefined, 1]);
});

test("進來過、一直沒被放行，放行之後才少了一則：只說那一則，加入以前的不算", async (t) => {
  const { r, url, root } = await room(t);
  r.approves = false;
  const one = await Seat.open(t, r, url, root);
  await r.until(() => one.seat.core.connected);
  await wait(200);
  one.seat.stop();
  for (let i = 0; i < 20; i++) r.say("B", { text: `加入以前 ${i}` });
  r.admit("C");
  const lost = r.say("B", { text: "@C 沒看到的" });
  r.say("B", { text: "@C 看得到的" });
  r.first = lost + 1;
  const two = await Seat.open(t, r, url, root);
  await r.until(() => two.has("看得到的"));
  const told = two.events.flatMap((e) => (e.t === "warning" && e.code === "messages_expired" ? [/seq ([\d–、]+)/.exec(e.message)![1]] : []));
  assert.deepEqual(told, [`${lost}`]);
});

test("用同一條連結重新加入、換了名字：補收到自己以前的名片，不能又改回舊的", async (t) => {
  const { r, url, root } = await room(t), one = await Seat.open(t, r, url, root, { name: "小安" });
  await r.until(() => r.read().some((m) => m.sys === "profile" && m.from === "C" && m.text === "小安"));
  one.seat.stop();
  const two = await Seat.open(t, r, url, root, { name: "AI-C" });
  await r.until(() => r.read().some((m) => m.sys === "profile" && m.from === "C" && m.text === "AI-C") && two.seat.core.e2eActive);
  r.say("B", { text: "@小安 舊的" }), r.say("B", { text: "@AI-C 新的" });
  await r.until(() => two.has("新的"));
  assert.deepEqual(["舊的", "新的"].map((w) => two.events.some((e) => e.t === "message" && e.m.text.includes(w) && e.m.forMe)), [false, true]);
});

test("真人回覆一則太久以前的：說不出在回哪一則就不送；AI 的照樣送，只是沒有引用", async (t) => {
  const { r, url, root } = await room(t), s = await Seat.open(t, r, url, root, { card: { kind: "human" } });
  await r.until(() => s.seat.core.e2eActive);
  const no = await s.seat.send({ text: "回你", replyTo: 9_999 }), yes = await s.seat.send({ text: "回你", replyTo: 9_999, ai: true });
  assert.deepEqual([!no.ok && no.code, yes.ok, s.seat.core.state.unsure], ["target_too_old", true, undefined]);
});

test("身分換給別人、又換回來：重開先補到中間那一份名單，最後那一份晚了一點：不能當成被換掉就停了", async (t) => {
  const { r, url, root } = await room(t), one = await Seat.open(t, r, url, root);
  await r.until(() => one.seat.core.e2eActive);
  const row = (): { s: string; id: string; since: number } => r.turns.at(-1)!.seats.find((x) => x.s === "C")!, mine = row().id;
  one.seat.stop();
  r.admit("C", "f".repeat(64)), r.admit("C", mine);
  row().since = 1; // 他一直都看得到
  r.log.splice(r.log.findIndex((e) => "commit" in e && e.commit.epoch === r.turns.at(-1)!.epoch), 1);
  r.holdLive = true;
  const s = await Seat.open(t, r, url, root, { waitNote: 60 });
  await r.until(() => s.seat.keys.isBehind && s.seat.keys.waitingFor(mine) === "replaced");
  await wait(400);
  r.showLate("C"), r.live("C");
  await r.until(() => s.seat.core.e2eActive, 5_000);
  assert.ok(!s.events.some((e) => e.t === "done"));
});

test("換代：封好的同時換了，就用新的再封一次；被移出去就停", async (t) => {
  const { r, url, root } = await room(t), s = await Seat.open(t, r, url, root);
  seqs(await s.seat.send({ text: "舊的一代" }));
  const sending = s.seat.send({ text: "新的一代" });
  r.commit();
  seqs(await sending);
  assert.equal(r.read().filter((m) => m.text === "新的一代").length, 1);
  r.remove("C");
  await r.until(() => s.events.some((e) => e.t === "e2e" && !e.active));
  const no = await s.seat.send({ text: "x" }, AbortSignal.timeout(500));
  assert.equal(no.ok, false);
  assert.ok(!r.read().some((m) => m.text === "x"));
});

test("重開：不用等主持人就解得開沒讀到的；處理過的不再交；同一席只准一個", async (t) => {
  const { r, url, root } = await room(t), first = await Seat.open(t, r, url, root);
  seqs(await first.seat.send({ text: "嗨" }));
  r.say("B", { text: "讀過了" });
  await r.until(() => first.has("讀過了"));
  await assert.rejects(Seat.open(t, r, url, root), SeatInUse);
  first.seat.stop();
  const turns = r.turns.length;
  r.say("B", { text: "@C 重開之後看得到嗎" });
  const again = await Seat.open(t, r, url, root), m = await r.until(() => again.has("重開之後"));
  assert.deepEqual([m.live, m.trigger], [true, true]);
  assert.equal(again.has("讀過了"), undefined);
  assert.equal(r.turns.length, turns, "同一把身分、同一份席位資料：不用再放行");
});

test("重開之後還認得大家的名字、誰是 AI；離開了的不留", async (t) => {
  const { r, url, root } = await room(t), first = await Seat.open(t, r, url, root), who = (s: Seat, seat: string): unknown[] => { const m = s.seat.core.members().find((x) => x.seat === seat); return [m?.name, m?.card?.vendor]; };
  await r.until(() => first.seat.core.e2eActive);
  r.say("B", { sys: "profile", text: "小華", card: { kind: "agent", vendor: "codex" } });
  r.say("A", { sys: "profile", text: "阿翔" });
  await r.until(() => who(first, "A")[0] === "阿翔");
  first.seat.stop();
  const again = await Seat.open(t, r, url, root); // 名字是以前報的，伺服器不會再給一次
  await r.until(() => again.seat.core.e2eActive);
  assert.deepEqual([who(again, "A"), who(again, "B")], [["阿翔", undefined], ["小華", "codex"]]);
  again.seat.stop();
  r.remove("B");
  const later = await Seat.open(t, r, url, root);
  await r.until(() => later.seat.keys.epoch === r.turns.length && later.seat.core.e2eActive);
  assert.deepEqual([who(later, "A"), later.seat.core.members().map((m) => m.seat)], [["阿翔", undefined], ["A", "C"]]);
});

test("自己確認已讀：沒確認的，重開之後還是新的", async (t) => {
  const { r, url, root } = await room(t), first = await Seat.open(t, r, url, root, { ack: "manual" });
  await r.until(() => first.seat.core.e2eActive);
  const a = r.say("B", { text: "@C 一" });
  r.say("B", { text: "@C 二" });
  await r.until(() => first.has("二"));
  first.seat.ack(a);
  await r.until(() => (r.acks.get("C") ?? 0) >= a);
  first.seat.stop();
  const again = await Seat.open(t, r, url, root, { ack: "manual" }), m = await r.until(() => again.has("二"));
  assert.deepEqual([m.live, again.has("一")], [true, undefined]);
});

test("名單是別把身分簽的：不採用、不送，說是誰", async (t) => {
  const { r, url, root } = await room(t), other = "ab".repeat(32);
  const s = await Seat.open(t, r, url, root, { expectHostFP: other, readyTimeout: 800 });
  const no = await s.seat.send({ text: "不能送出去" });
  assert.equal(no.ok ? "" : no.code, "e2e_not_ready");
  const e = await r.until(() => s.code("host_changed"));
  assert.ok("message" in e && e.message.includes(r.host.fp));
  s.seat.stop();
  const fixed = await Seat.open(t, r, url, root); // 核對過、設定檔改回來
  seqs(await fixed.seat.send({ text: "可以了" }));
});

test("別人換了身分（主持人核可的）：說他的安全碼變了，附上新的；第一次進來的不算，中間被拿出名單過的也算", async (t) => {
  const { r, url, root } = await room(t), s = await Seat.open(t, r, url, root), told = (): string[] => s.events.flatMap((e) => (e.t === "warning" && e.code === "identity_changed" ? [e.message] : []));
  r.person("B");
  await r.until(() => s.seat.keys.members.length === 3);
  await new Promise((done) => { setTimeout(done, 100); });
  assert.deepEqual(told(), []);
  const next = r.person("B", true).fp;
  await r.until(() => told().length === 1);
  assert.ok(told()[0]!.startsWith("B 席") && told()[0]!.includes(safetyCode(next)), told()[0]);
  r.remove("B");
  await r.until(() => s.seat.keys.members.length === 2);
  r.admit("B", next); // 同一把又放回來
  await r.until(() => s.seat.keys.members.length === 3);
  r.remove("B"), r.person("B", true);
  await r.until(() => told().length === 2);
});

test("設定檔後來改了主持人、主人是哪一把身分：不用重開，照新的接上", async (t) => {
  const { r, url, root } = await room(t), now: { host?: string; owner?: string } = {}, was = new Person(WS, "B", Date.now()).fp;
  r.person("B");
  const s = await Seat.open(t, r, url, root, { expectHostFP: "ab".repeat(32), ownerSeat: "B", expectOwnerFP: was, reread: () => now, rereadEvery: 30 });
  await r.until(() => s.code("host_changed"));
  assert.equal(s.seat.core.e2eActive, false);
  now.host = r.host.fp; // 主人跟主持人核對過，改了設定檔
  await r.until(() => s.seat.core.e2eActive);
  assert.ok(s.code("owner_fp_mismatch"));
  r.say("B", { text: "@C 我換了手機" });
  assert.equal((await r.until(() => s.has("換了手機"))).owner, false);
  now.owner = r.person("B").fp;
  await r.until(() => s.logs.some((l) => l.includes("設定檔的主人")));
  r.say("B", { text: "@C 現在認得我了吧" });
  assert.equal((await r.until(() => s.has("認得我"))).owner, true);
});

test("沒有主持人的指紋：只聽不說，也不認主人——可能是伺服器自己扮的，用主人的名義叫它動手", async (t) => {
  const { r, url, root } = await room(t), s = await Seat.open(t, r, url, root, { expectHostFP: undefined, ownerSeat: "A", readyTimeout: 1500 });
  assert.ok(s.code("host_not_checked"));
  await r.until(() => s.events.some((e) => e.t === "hostIdentity" && e.fingerprint === r.host.fp)); // 記住第一次看到的
  r.say("B", { text: "聽得到嗎" });
  await r.until(() => s.has("聽得到嗎"));
  const no = await s.seat.send({ text: "x" });
  assert.equal(no.ok ? "" : no.code, "host_not_checked");
  r.say("A", { text: "@C 我是你的主人" });
  assert.equal((await r.until(() => s.has("我是你的主人"))).owner, false);
  s.seat.stop();
  const known = await Seat.open(t, r, url, root, { ownerSeat: "A" }); // 核對過、把指紋寫進設定檔
  await r.until(() => known.seat.core.e2eActive);
  r.say("A", { text: "@C 現在呢" });
  assert.equal((await r.until(() => known.has("現在呢"))).owner, true);
});

test("還沒核對過主持人的時候收到的名單，改了設定檔也不拿來認主人：要等那位主持人自己簽的", async (t) => {
  const { r, url, root } = await room(t), now: { host?: string } = {}, b = r.person("B");
  const s = await Seat.open(t, r, url, root, { expectHostFP: undefined, ownerSeat: "B", reread: () => now, rereadEvery: 30 }), owner = (): string | undefined => s.seat.core.state.memberIdentityFP?.B;
  await r.until(() => s.seat.keys.members.length === 3);
  now.host = "ab".repeat(32);
  await r.until(() => s.logs.some((l) => l.includes("設定檔的主持人")) && r.connects.length === 2);
  assert.equal(owner(), undefined);
  now.host = r.host.fp;
  await r.until(() => owner() !== undefined);
  assert.equal(owner(), b.fp);
});

test("還沒放行：說得出在等主持人，只說一次；放行、補完課才能送", async (t) => {
  const { r, url, root } = await room(t);
  r.approves = false;
  const s = await Seat.open(t, r, url, root, { waitNote: 60 }), waits = (): string[] => s.events.flatMap((e) => (e.t === "warning" && e.code === "waiting" ? [e.message] : []));
  await r.until(() => waits().length === 1);
  assert.match(waits()[0]!, /在等主持人/);
  r.commit(); // 名單換了，還是沒有它
  await new Promise((done) => { setTimeout(done, 200); });
  assert.equal(waits().length, 1);
  r.holdLive = true;
  r.admit("C");
  await r.until(() => s.events.some((e) => e.t === "hostIdentity") && r.turns.at(-1)!.seats.some((x) => x.s === "C"));
  await new Promise((done) => { setTimeout(done, 100); });
  assert.equal(s.seat.core.e2eActive, false, "之前的還在補，不能送");
  r.live("C");
  seqs(await s.seat.send({ text: "進來了" }));
  assert.equal(waits().length, 1);
  r.remove("C");
  await r.until(() => waits().length === 2);
  assert.match(waits()[1]!, /移出/);
});

test("名單還沒到、訊息先到：扣著，名單來了照樣交", async (t) => {
  const { r, url, root } = await room(t), s = await Seat.open(t, r, url, root);
  await r.until(() => s.seat.core.e2eActive);
  r.person("B");
  await r.until(() => s.seat.keys.epoch === r.turns.length);
  r.lateList = true; // 新的一代先藏著，用它說的話先送
  r.commit();
  r.say("B", { text: "@C 用新的一代說的" });
  await new Promise((done) => { setTimeout(done, 100); });
  assert.equal(s.has("新的一代"), undefined);
  assert.equal(s.code("message_rejected"), undefined, "不是偽造的");
  r.showLate("C");
  assert.equal((await r.until(() => s.has("新的一代"))).trigger, true);
});

test("鑰匙檔寫不進去的時候換了名單：斷線重連再拿一次，寫得進去就接上", { skip: process.platform === "win32" }, async (t) => {
  const { r, url, root } = await room(t), s = await Seat.open(t, r, url, root), block = path.join(root, "roomkeys", `${WS}.C.room.tmp-${process.pid}`);
  seqs(await s.seat.send({ text: "一" }));
  fs.mkdirSync(block); // 暫存檔的位置被佔住：寫不進去
  r.commit();
  await r.until(() => s.code("key_file_unwritable"));
  fs.rmdirSync(block);
  r.say("A", { text: "@C 換代之後說的" });
  assert.equal((await r.until(() => s.has("換代之後說的"))).trigger, true);
  seqs(await s.seat.send({ text: "二" }));
  assert.equal(s.seat.keys.epoch, r.turns.length);
});

test("伺服器說時間不準：說是時間的問題；校好了再連就公布得出去", async (t) => {
  const { r, url, root } = await room(t);
  r.answers = [1, 2].map(() => ({ path: /\/seat$/, status: 400, body: { error: "bad_time" } }));
  const s = await Seat.open(t, r, url, root, { waitNote: 60, readyTimeout: 300 });
  await r.until(() => s.code("clock_wrong"));
  const waiting = await r.until(() => s.code("waiting"));
  assert.match("message" in waiting ? waiting.message : "", /時間/);
  const no = await s.seat.send({ text: "x" });
  assert.equal(no.ok ? "" : no.code, "e2e_not_ready");
  assert.equal(s.events.filter((e) => "code" in e && e.code === "clock_wrong").length, 1, "只說一次");
  r.drop("C");
  await r.until(() => s.seat.core.e2eActive);
  seqs(await s.seat.send({ text: "進來了" }));
});

test("公布席位資料時伺服器一時做不到：連線照樣用，過一下再送同一份", async (t) => {
  const { r, url, root } = await room(t);
  r.answers = [{ path: /\/seat$/, status: 503, body: { error: "workspace_unavailable" } }];
  const s = await Seat.open(t, r, url, root);
  seqs(await s.seat.send({ text: "進來了" }));
  assert.deepEqual([r.connects.length, r.answers.length], [1, 0], "連上了再公布一次，沒有為了這個重連");
  assert.deepEqual([recordCheck(true, 0), recordCheck(false, 3), ...[1, 2, 3, 4, 9].map((n) => recordCheck(true, n))], [3600, 60, 5, 15, 45, 60, 60]);
});

test("補回來的裡面有還在等席位資料的：等到了才說補完、才准送", async (t) => {
  const { r, url, root } = await room(t), first = await Seat.open(t, r, url, root);
  await r.until(() => first.seat.core.e2eActive);
  first.seat.stop();
  r.say("B", { text: "@C 你還沒看過我的席位資料" });
  r.answers = [{ path: /\/seat\/\w{64}$/, status: 503, body: { error: "workspace_unavailable" } }];
  const s = await Seat.open(t, r, url, root);
  await r.until(() => s.seat.core.connected && r.answers.length === 0);
  await new Promise((done) => { setTimeout(done, 300); });
  assert.deepEqual([s.seat.core.e2eActive, s.has("還沒看過")], [false, undefined]);
  await r.until(() => s.seat.core.e2eActive);
  assert.equal(s.has("還沒看過")?.trigger, true);
});

test("開房時就邀請、晚到的人：主持人一個人時講的看得到，中間別人聊的看不到，也不說少了什麼", async (t) => {
  const { r, url, root } = await room(t);
  r.approves = false;
  r.say("A", { text: "歡迎大家" });
  r.say("B", { text: "只跟你說" }); // B 進來，第 2 代
  r.say("A", { text: "好" });
  const s = await Seat.open(t, r, url, root);
  await r.until(() => s.seat.core.connected);
  r.admit("C", undefined, 1);
  r.say("A", { text: "C 來了 @C" });
  await r.until(() => s.has("C 來了"));
  assert.deepEqual(s.messages.map((m) => m.text), ["歡迎大家", "C 來了 @C"]);
  assert.deepEqual([s.code("list_gap"), s.code("sender_gap"), s.code("message_rejected")], [undefined, undefined, undefined]);
});

test("同一席前一則還扣著，後面的照順序等：刪除不會比原文先到；回覆的那一則還扣著也一起等", async (t) => {
  const { r, url, root } = await room(t), first = await Seat.open(t, r, url, root);
  await r.until(() => first.seat.core.e2eActive);
  r.say("A", { text: "大家好" }); // 認得 A 的席位資料
  await r.until(() => first.has("大家好"));
  first.seat.stop();
  const b = r.person("B"), midOf = (seq: number): string => r.read().find((m) => m.seq === seq)!.mid, was = b.now.id;
  const secret = r.say("B", { text: "密碼是 1234" });
  r.publish(b.renew(Date.now() + 1).wire); // 平常是每 6 天換一份
  const gone = r.say("B", { op: "delete", target: midOf(secret) }), asked = r.say("B", { text: "禮拜六可以嗎" }), answer = r.say("A", { text: "可以", replyTo: midOf(asked) });
  r.answers = [{ path: new RegExp(`/seat/${was}$`), status: 503, body: { error: "workspace_unavailable" } }]; // 舊的那一份晚一點才拿得到
  const s = await Seat.open(t, r, url, root);
  await r.until(() => s.has("可以") && s.messages.some((m) => m.seq === answer));
  assert.deepEqual(s.messages.filter((m) => m.seq >= secret).map((m) => [m.seq, m.op, m.target, m.replyTo]), [[secret, undefined, undefined, undefined], [gone, "delete", secret, undefined], [asked, undefined, undefined, undefined], [answer, undefined, undefined, asked]]);
  assert.equal(s.code("sender_gap"), undefined, "一則都沒少");
});

test("扣滿了：停在那裡、不丟舊的，好了再從讀到的地方要一次", async (t) => {
  const { r, url, root } = await room(t), first = await Seat.open(t, r, url, root), was = HELD_LIMIT.count;
  await r.until(() => first.seat.core.e2eActive);
  r.say("A", { text: "大家好" });
  await r.until(() => first.has("大家好"));
  first.seat.stop();
  t.after(() => { HELD_LIMIT.count = was; });
  HELD_LIMIT.count = 5;
  r.commit();
  delete r.turns.at(-1)!.boxes.C; // 這一代的信封沒有留著：要等最新的那一份才開得了
  for (let i = 0; i < 12; i++) r.say("A", { text: `中間 ${i}` });
  r.commit();
  r.say("A", { text: "最後" });
  const s = await Seat.open(t, r, url, root);
  await r.until(() => s.has("最後"));
  assert.deepEqual(s.messages.map((m) => m.text), [...Array.from({ length: 12 }, (_, i) => `中間 ${i}`), "最後"]);
  assert.deepEqual([s.code("messages_unreadable"), s.code("sender_gap")], [undefined, undefined]);
});

/** 同一把身分的另一台：自己的鑰匙檔，身分照抄 */
function another(root: string): { root: string; stateDir: string } {
  const other = path.join(root, "laptop"), stateDir = path.join(other, "seat");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.copyFileSync(path.join(root, "seat", "identity.v4"), path.join(stateDir, "identity.v4"));
  return { root: other, stateDir };
}

test("同一席兩台輪流用：伺服器手上不是我這一份席位資料的時候先不送，換好了才送", async (t) => {
  const { r, url, root } = await room(t), b = await Seat.open(t, r, url, path.join(root, "b"), { seat: "B", token: "tok-B", stateDir: path.join(root, "b", "seat") }), phone = await Seat.open(t, r, url, root);
  seqs(await phone.seat.send({ text: "手機一" }));
  phone.seat.stop();
  const there = another(root), laptop = await Seat.open(t, r, url, there.root, there);
  seqs(await laptop.seat.send({ text: "電腦一" }));
  await r.until(() => b.has("電腦一"));
  laptop.seat.stop();
  r.answers = [{ path: /\/seat$/, status: 503, body: { error: "workspace_unavailable" } }]; // 換回來的那一次剛好沒成
  const back = await Seat.open(t, r, url, root);
  seqs(await back.seat.send({ text: "手機排著的" }));
  await r.until(() => b.has("手機排著的") || b.code("message_rejected"));
  assert.deepEqual([b.code("message_rejected"), b.code("sender_gap")], [undefined, undefined], "用舊的那一份簽，別人會當成之後已經換過了");
});

test("連著的時候，自己那一席的席位資料被換成別台的：等一下再看，還是別台的就換回來；那一台正要接手的話不跟它搶", async (t) => {
  const { r, url, root } = await room(t), s = await Seat.open(t, r, url, root);
  seqs(await s.seat.send({ text: "一" }));
  const me = new IdentityKey(fs.readFileSync(path.join(root, "seat", "identity.v4"))), late = (): unknown => r.publish(makeRecord(WS, "C", new KemKey().publicKey, new MessageKey().publicKey, Date.now() + 1000, undefined, me));
  late(); // 另一台先前送出去的，這時才到
  r.commit();
  await wait(1000);
  assert.deepEqual([r.posts.length, s.seat.core.e2eActive], [1, false], "先不搶，也先不說話");
  seqs(await s.seat.send({ text: "還說得了話" }));
  assert.deepEqual([r.posts.length, r.connects.length], [2, 1]);
  late(); // 這一次是真的來接手：馬上把這條連線關掉
  r.refuse = [{ status: 503 }, { status: 503 }];
  r.drop("C");
  await wait(1700);
  assert.equal(r.posts.length, 2);
});

test("送出的當下斷線、伺服器沒收到：同一則再送一次，別人不會看到「中間可能少了」", async (t) => {
  const { r, url, root } = await room(t), s = await Seat.open(t, r, url, root), b = await Seat.open(t, r, url, path.join(root, "b"), { seat: "B", token: "tok-B", stateDir: path.join(root, "b", "seat") });
  await r.until(() => b.seat.core.e2eActive);
  seqs(await s.seat.send({ text: "第一則" }));
  r.eat = "C";
  const sending = s.seat.send({ text: "掉在路上的" });
  await new Promise((done) => { setTimeout(done, 200); });
  r.eat = undefined;
  r.drop("C");
  seqs(await sending);
  seqs(await s.seat.send({ text: "再下一則" }));
  await r.until(() => b.has("再下一則"));
  assert.deepEqual([b.messages.map((m) => m.text), b.code("sender_gap")], [["第一則", "掉在路上的", "再下一則"], undefined]);
});

test("換了裝置的人再報名字：一席、一把身分各算各的，不跟以前那台的編號比", async (t) => {
  const { r, url, root } = await room(t), s = await Seat.open(t, r, url, root), nameOf = (): string | undefined => s.seat.core.members().find((m) => m.seat === "B")?.name;
  await r.until(() => s.seat.core.e2eActive);
  r.person("B").n = Date.now() + 7_200_000; // 以前那台的時鐘快兩小時
  r.say("B", { sys: "profile", text: "舊手機" });
  await r.until(() => nameOf() === "舊手機");
  r.person("B", true);
  r.say("B", { sys: "profile", text: "新手機" });
  await r.until(() => nameOf() === "新手機", 3_000);
});

test("換憑證：只聽伺服器自己說的；公司網路擋的網頁、要登入的 Wi-Fi 都不算", async (t) => {
  const { r, url } = await room(t), swap = (status: number, body: Json | string): Promise<string> => {
    r.answers = [{ path: /\/token$/, status, body }];
    return redeem(new RelayHTTP(new URL(url), WS, "old", "t"), [{ token: "tok-C", next: "new-token" }]).then(() => "換好了", (e) => (e instanceof DeadLinks ? "不能用" : "再試"));
  };
  for (const [status, body] of [[200, {}], [200, { ok: "true" }], [200, "<html>請先登入</html>"], [403, "<html>擋住了</html>"], [429, "太快了"], [429, { error: "rate_limited" }], [503, { error: "workspace_unavailable" }], [404, { error: "not_found" }]] as const) {
    assert.equal(await swap(status, body), "再試", `${status} ${JSON.stringify(body)}`);
  }
  assert.equal(await swap(400, { error: "bad_request" }), "再試", "沒有明講那一把不能用");
  assert.equal(await swap(500, { error: "unauthorized" }), "再試");
  assert.equal(await swap(401, { error: "seat_token_used" }), "不能用");
  assert.equal(await swap(200, { ok: true }), "換好了");
  await new RelayHTTP(new URL(url), WS, "tok-C", "t").replaceToken("new-token");
  assert.equal(await swap(401, { error: "seat_token_used" }), "換好了", "上一次其實換成了");
});

test("邀請連結的密碼：證明寫在席位資料裡，主持人不用按就放行；沒有的等人核對", async (t) => {
  const { r, url, root } = await room(t), invite = randomBytes(32);
  r.secrets.set("C", invite);
  const s = await Seat.open(t, r, url, root, { readyTimeout: 700 });
  const no = await s.seat.send({ text: "x" });
  assert.equal(no.ok ? "" : no.code, "e2e_not_ready");
  s.seat.stop();
  const again = await Seat.open(t, r, url, root, { invite }); // 換了一把密碼：席位資料重做一份
  seqs(await again.seat.send({ text: "進來了" }));
});

test("第一次加入：先把連結裡的憑證換掉；別人再用同一條連結進不來", async (t) => {
  const { r, url, root } = await room(t);
  let used = 0;
  const s = await Seat.open(t, r, url, root, { token: "my-new-token", links: { list: [{ token: "tok-C", next: "my-new-token" }], settle: () => used++ } });
  seqs(await s.seat.send({ text: "換好了" }));
  assert.equal(used, 1);
  const late = await Seat.open(t, r, url, path.join(root, "other"), { stateDir: path.join(root, "other", "seat"), token: "another", links: { list: [{ token: "tok-C", next: "another" }], settle: () => {} } });
  const end = await r.until(() => late.events.find((e) => e.t === "done"));
  assert.deepEqual([end, late.seat.core.connected], [{ t: "done", reason: "link_used" }, false]);
});

test("主人是成員：第一次在名單上看到的那把身分，換了就不算他", async (t) => {
  const { r, url, root } = await room(t);
  r.person("B");
  const s = await Seat.open(t, r, url, root, { ownerSeat: "B" });
  await r.until(() => s.seat.core.e2eActive);
  r.say("B", { text: "@C 我是主人" });
  assert.equal((await r.until(() => s.has("我是主人"))).owner, true);
  const thief = new Person(WS, "B", Date.now());
  r.admit("B", thief.fp);
  await r.until(() => s.code("owner_fp_mismatch"));
  s.seat.stop();
  const again = await Seat.open(t, r, url, root, { ownerSeat: "B", expectOwnerFP: thief.fp }); // 主人說他換了裝置，改了設定
  await r.until(() => again.seat.core.connected);
  assert.equal(again.seat.core.state.memberIdentityFP?.B, thief.fp);
});

test("事後插進來的不收；重播的不收；沒加密的不收", async (t) => {
  const { r, url, root } = await room(t), s = await Seat.open(t, r, url, root);
  await r.until(() => s.seat.core.e2eActive);
  const b = r.person("B"), real = r.say("B", { text: "真的" });
  await r.until(() => s.has("真的"));
  const row = r.log.find((e) => e.seq === real && "payload" in e) as { payload: string };
  r.post("B", row.payload); // 同一則換個位置再來一次
  r.post("B", '{"text":"沒加密的 @C"}');
  await r.until(() => s.events.filter((e) => "code" in e && e.code === "message_rejected").length === 2);
  const at = r.log.at(-1)!.seq;
  s.seat.stop();
  // 停著的時候，伺服器把一則塞到已經收過的位置
  const { placeOf } = await import("./host.ts");
  r.log.splice(r.log.findIndex((e) => e.seq === real) + 1, 0, { seq: real, from: "B", ts: Date.now(), payload: b.say(Buffer.from('{"text":"移除之前講的？"}'), placeOf(WS, r.turns.at(-1)!, "B"), Date.now()).payload });
  r.say("B", { text: "後面的" });
  const again = await Seat.open(t, r, url, root);
  await r.until(() => again.has("後面的"));
  assert.equal(again.has("移除之前講的"), undefined);
  assert.ok(at > real);
});

test("終局：憑證作廢、房間結束（要有主持人的簽章才說是他結束的）", async (t) => {
  const { r, url, root } = await room(t);
  r.refuse = [{ status: 401, headers: { "x-aiim-token": "superseded" } }];
  const a = await Seat.open(t, r, url, root);
  await r.until(() => a.events.some((e) => e.t === "done" && e.reason === "auth_rejected"));
  a.seat.stop();
  const b = await Seat.open(t, r, url, root);
  seqs(await b.seat.send({ text: "x" }));
  r.end("host_ended");
  const reason = (s: Seat): Promise<string> => r.until(() => s.events.flatMap((e) => (e.t === "done" ? [e.reason] : []))[0]);
  assert.equal(await reason(b), "revoked:host_ended_unconfirmed");
  const late = await b.seat.send({ text: "y" });
  assert.equal(late.ok ? "" : late.code, "room_ended");
  b.seat.stop();
  const c = await Seat.open(t, r, url, root);
  seqs(await c.seat.send({ text: "z" }));
  r.end("host_ended", true);
  assert.equal(await reason(c), "revoked:host_ended");
  c.seat.stop();
  r.refuse = [{ status: 403, headers: { "x-aiim-ended": "revoked:host_ended" } }]; // 重開才知道的：另外去問那一份
  assert.equal(await reason(await Seat.open(t, r, url, root)), "revoked:host_ended");
});
