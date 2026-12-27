// MCP 門：房裡很熱鬧、斷線、被取消的時候。伺服器是 fake-room，client 是官方的 SDK，都在同一個程序裡。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { Json } from "../src/bytes.ts";
import { McpDoor } from "../src/doors/mcp.ts";
import { UNSURE } from "../src/doors/mcp-text.ts";
import { AgentSeat } from "../src/seat/agent-seat.ts";
import { FakeRoom, WS } from "./fake-room.ts";

interface Mcp { r: FakeRoom; seat: AgentSeat; door: McpDoor; client: Client; log: string[]; call: (name: string, args?: Json, signal?: AbortSignal) => Promise<Json> }
async function mcp(t: TestContext, readyTimeout = 20_000): Promise<Mcp> {
  const r = new FakeRoom(), log: string[] = [], root = fs.mkdtempSync(path.join(os.tmpdir(), "aiim-mcp-"));
  t.after(() => r.stop());
  let door: McpDoor | undefined;
  const seat = await AgentSeat.open({
    ws: WS, seat: "C", token: "tok-C", relay: new URL(await r.start()), card: { kind: "agent", vendor: "mcp-client" }, name: "小明", ownerSeat: "A", expectHostFP: r.host.fp, mode: "mentions", maxRepliesPerMinute: 0, maxTriggerAge: 600,
    root, stateDir: path.join(root, "seat"), ack: "reply", deliversForMe: true, readyTimeout, version: "0", log: (l) => log.push(l),
  }, (e) => door?.onEvent(e));
  t.after(() => seat.stop());
  door = new McpDoor(seat, { channel: false, relay: false, push: "mentions", legacyOnly: false });
  const [here, there] = InMemoryTransport.createLinkedPair(), client = new Client({ name: "stub", version: "0" });
  await door.server().connect(there);
  await client.connect(here);
  seat.start();
  await r.until(() => seat.core.e2eActive);
  return { r, seat, door, client, log, call: async (name, args = {}, signal) => JSON.parse(((await client.callTool({ name, arguments: args }, { signal })).content as { text: string }[])[0]!.text) as Json };
}
const texts = (x: Json): string[] => (x.messages as { text: string }[]).map((m) => m.text), said = (r: FakeRoom): string[] => r.read().filter((m) => m.from === "C" && !m.sys).map((m) => m.text as string);
/** 斷線。連回來要幾秒，這段時間叫送的都排著 */
const cut = async ({ r, seat }: Mcp): Promise<void> => { r.drop("C"); await r.until(() => !seat.core.connected); };

test("房裡聊了一千多則它才來拿：點到它的那一則還在；放掉的是閒聊，紀錄裡說得出來", async (t) => {
  const m = await mcp(t);
  m.r.say("B", { text: "@C 最前面的" });
  for (let i = 0; i < 1_020; i++) m.r.say("B", { text: `閒聊 ${i}` });
  await m.r.until(() => m.seat.core.log.at(-1)?.text === "閒聊 1019", 60_000);
  assert.ok(!m.seat.core.log.some((x) => x.text === "@C 最前面的"), "前提：紀錄裡早就沒有它了");
  assert.deepEqual(texts(await m.call("aiim_wait", { timeout_sec: 1 })), ["@C 最前面的"]);
  assert.ok(m.log.some((l) => l.includes("超過 1000 則")), m.log.join("\n"));
});

/** 不經過連線，直接交一則給門 */
const give = (m: Mcp, seq: number, text: string, forMe: boolean): void => m.door.onEvent({ t: "message", m: { seq, seat: "B", ai: false, ts: Date.now(), text, mentions: [], live: true, trigger: forMe, triggerReason: forMe ? "mention" : "not_mentioned", aiStreak: 0, owner: false, forMe, maybeForMe: forMe, notice: false } });

test("一千多則都是點到它的：一則都不放掉", async (t) => {
  const m = await mcp(t);
  for (let i = 1; i <= 1_010; i++) give(m, i, `第 ${i} 題`, true);
  assert.equal(texts(await m.call("aiim_wait", { timeout_sec: 1 }))[0], "第 1 題");
});

test("還沒準備好收推送的時候排著的：照房裡的位置推，超過了先放閒聊，點到它的一則都不少", async (t) => {
  const m = await mcp(t), door = new McpDoor(m.seat, { channel: true, relay: false, push: "all", legacyOnly: false }), got: string[] = [], at = { ...m, door };
  give(at, 2, "晚到的前面還有一則", true), give(at, 1, "第一題", true);
  for (let i = 3; i < 110; i++) give(at, i, `閒聊 ${i}`, false);
  const [here, there] = InMemoryTransport.createLinkedPair(), client = new Client({ name: "stub", version: "0" });
  client.fallbackNotificationHandler = async (n) => void got.push((n.params as { content: string }).content);
  await door.server().connect(there);
  await client.connect(here);
  await m.r.until(() => got.length === 100);
  assert.deepEqual([got.slice(0, 3), got.at(-1)], [["第一題", "晚到的前面還有一則", "閒聊 12"], "閒聊 109"]);
});

test("晚到的那一則照它在房裡的位置給，不是照來的先後", async (t) => {
  const m = await mcp(t);
  for (const seq of [11, 10, 12]) give(m, seq, `第 ${seq} 則`, true);
  assert.deepEqual(texts(await m.call("aiim_wait", { timeout_sec: 1 })), ["第 10 則", "第 11 則", "第 12 則"]);
});

test("兩個 aiim_wait 一起等，一個只要點到它的、一個全部都要：沒有一則兩邊都拿不到", async (t) => {
  const m = await mcp(t), mentions = m.call("aiim_wait", { timeout_sec: 5 }), all = m.call("aiim_wait", { timeout_sec: 5, mentions_only: false });
  await new Promise((r) => { setTimeout(r, 200); });
  give(m, 10, "閒聊", false), give(m, 11, "@C 問題", true);
  assert.deepEqual([texts(await mentions), texts(await all)], [["@C 問題"], ["閒聊"]]);
});

test("還沒拿走的，作者改了就給改過的、刪了就不給：原文早就不在紀錄裡了也一樣", async (t) => {
  const m = await mcp(t), mid = (seq: number): string => m.r.read().find((x) => x.seq === seq)!.mid, one = m.r.say("B", { text: "@C 早上集合" }), two = m.r.say("B", { text: "@C 我的密碼是 1234" });
  for (let i = 0; i < 310; i++) m.r.say("B", { text: `閒聊 ${i}` });
  m.r.say("B", { op: "edit", target: mid(one), text: "@C 下午集合" });
  m.r.say("B", { op: "delete", target: mid(two) });
  m.r.say("B", { text: "最後" });
  await m.r.until(() => m.seat.core.log.at(-1)?.text === "最後", 30_000);
  assert.deepEqual(texts(await m.call("aiim_wait", { timeout_sec: 1 })), ["@C 下午集合"]);
});

test("送出去、還沒聽到回應就斷線，一時連不回來：說可能已經在房裡；等 e2e 是 true 再看，看得到自己那一則", async (t) => {
  const m = await mcp(t, 500), { r } = m, long = "長".repeat(8_500); // 切成兩段：第一段收到了，第二段沒有回音
  Object.defineProperty(r, "mute", { get: () => said(r).length >= 2 });
  const sending = m.call("aiim_send", { text: long });
  await r.until(() => said(r).length === 2);
  r.drop("C");
  const { error } = (await sending) as { error: Json }, first = r.read().find((x) => x.from === "C" && !x.sys)!.seq;
  assert.deepEqual([error.code, error.what_to_do, error.sent_seqs, "cause" in error], ["send_failed", UNSURE, [first], false]);
  for (let i = 0; (await m.call("aiim_room")).e2e !== true; i++) assert.ok(i < 200, "連不回來"), await new Promise((done) => { setTimeout(done, 100); });
  assert.equal(texts(await m.call("aiim_read")).filter((x) => /^\([12]\/2\)/.test(x)).length, 2);
  Object.defineProperty(r, "mute", { value: false });
  const again = await m.call("aiim_send", { text: long });
  assert.deepEqual([again.ok, (again.seqs as number[]).length, said(r).length], [true, 2, 2], "照它說的，同樣的字再送一次：房裡沒有多");
});

test("不知道送到了沒有，連回來卻發現房間結束了：還是說不知道，不改口說確定沒有送到", async (t) => {
  const m = await mcp(t, 500), { r } = m, long = "長".repeat(8_500);
  Object.defineProperty(r, "mute", { get: () => said(r).length >= 2 });
  const sending = m.call("aiim_send", { text: long });
  await r.until(() => said(r).length === 2);
  r.end("host_ended", true);
  const { error } = (await sending) as { error: Json };
  assert.deepEqual([error.code, /already be in the room/.test(String(error.what_to_do)), (error.sent_seqs as number[]).length], ["send_failed", true, 1]);
});

test("排在後面、還沒送就取消的不送；client 關掉管線的話，它叫送的還是送完", async (t) => {
  const m = await mcp(t), stop = new AbortController();
  await cut(m);
  const one = m.call("aiim_send", { text: "一" }), two = m.call("aiim_send", { text: "取消的" }, stop.signal).catch(() => "取消了");
  await new Promise((r) => { setTimeout(r, 200); });
  stop.abort();
  assert.deepEqual([(await one).ok, await two, said(m.r)], [true, "取消了", ["一"]]);
  await cut(m);
  const three = m.call("aiim_send", { text: "三" }).catch(() => "管線關了");
  await new Promise((r) => { setTimeout(r, 200); });
  await m.client.close();
  await m.door.close();
  assert.deepEqual([await three, said(m.r)], ["管線關了", ["一", "三"]]);
});

test("等到一半被取消：那一則留給下一次", async (t) => {
  const m = await mcp(t), stop = new AbortController(), waiting = m.call("aiim_wait", { timeout_sec: 30 }, stop.signal).catch(() => "取消了");
  await new Promise((r) => { setTimeout(r, 100); });
  stop.abort();
  assert.equal(await waiting, "取消了");
  m.r.say("B", { text: "@C 還在嗎" });
  assert.deepEqual(texts(await m.call("aiim_wait", { timeout_sec: 10 })), ["@C 還在嗎"]);
});
