// 跟 Swift 正式實作對答案用：吃一題（JSON），用這裡的實作算出答案。題目由 bench/ 的 generate-*.ts 產生，Swift 那邊的答案由 oracle/ 算；
// 錄下來的一份在 fixtures/parity-*.json，不用 Swift 也能驗。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Json } from "../src/bytes.ts";
import { parseStrict, type Value } from "../src/crypto/strict-json.ts";
import { IdentityKey, hash32 } from "../src/crypto/suite1.ts";
import { metaValue, pushContent } from "../src/doors/mcp.ts";
import { isOwnTool, parseVerdict, requestText } from "../src/doors/permission.ts";
import { encodeEvent, encodeMessage, encodeStatus } from "../src/doors/stdio.ts";
import { parseInvite } from "../src/net/invite.ts";
import { AckGate } from "../src/room/ack-gate.ts";
import { decodeBody, decodePolicy } from "../src/room/body.ts";
import { Connection, type RoomEvent } from "../src/room/connection.ts";
import { CannotSend, RoomKeys, type Adoption, type Opening } from "../src/room/keys.ts";
import * as o from "../src/room/objects.ts";
import { decodeCard, decodeGrants, mayRead } from "../src/seat/card.ts";
import { chunk } from "../src/seat/chunk.ts";
import { blocked } from "../src/seat/content-filter.ts";
import { SeatCore } from "../src/seat/core.ts";
import { attachmentLabel, pieces, shownText } from "../src/seat/frame.ts";
import { addressesLoosely, type Addressee } from "../src/seat/loose-mention.ts";
import { nameMap, parseMentions } from "../src/seat/mentions.ts";
import { cleanOutput, cleanText, displayName, escapeXML, fenced, graphemes, stripInvisible } from "../src/seat/text.ts";
import { TriggerGuard, decide } from "../src/seat/trigger.ts";
import type { Own } from "./host.ts";

export const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v ?? null)) as unknown;
const drop = (o: unknown): Json => plain(o) as Json;

/** Swift 的 MessageChunker：剛好切成 4 段、其實沒有截掉東西的時候，也會在最後加「內容過長，已截斷」。照它的樣子補上再比，才看得到別的差異 */
const NOTICE = "…（內容過長，已截斷）";
function withSwiftNotice(p: string[]): string[] {
  if (p.length !== 4 || p[3]!.endsWith(NOTICE)) return p;
  let last = graphemes(p[3]!.slice(6));
  while (Buffer.byteLength(last.join("")) > 24_000 - 8 - Buffer.byteLength(NOTICE)) last = last.slice(0, -1);
  return [...p.slice(0, 3), `(4/4) ${last.join("")}${NOTICE}`];
}

interface Q { s: string; [k: string]: unknown }
type Run = (q: Q) => unknown;
const text: Record<string, Run> = {
  mentions: ({ s, members, names }) => parseMentions(s, members as string[], nameMap(new Map(Object.entries(names as Record<string, string>)), members as string[])),
  loose: (q) => addressesLoosely(q.s, q as unknown as Addressee),
  strip: ({ s }) => stripInvisible(s),
  escape: ({ s }) => escapeXML(s),
  fenced: ({ s, left, right }) => fenced(s, left as string, right as string),
  cleanText: ({ s, max }) => cleanText(s, max as number),
  displayName: ({ s }) => displayName(s),
  chunk: ({ s }) => withSwiftNotice(chunk(s)),
  clean: ({ s }) => cleanOutput(s),
  blocked: ({ s }) => blocked(s),
  pieces: ({ s, limit }) => pieces(s, limit as number | undefined),
  shown: ({ s, limit }) => { const r = shownText(s, limit as number | undefined); return [r.text, r.truncated]; },
  meta: ({ s, max }) => metaValue(s, max as number | undefined),
  content: ({ s }) => { const r = pushContent(s); return [r.content, r.truncated]; },
  verdict: ({ s }) => { const r = parseVerdict(s); return r && [r.allow, r.id]; },
  ownTool: ({ s }) => isOwnTool(s),
  attLabel: ({ s, size }) => attachmentLabel({ name: s, size: size as number }),
  permission: ({ s, id, tool, why, agent }) => { const r = requestText({ tool_name: tool, description: why, input_preview: s }, id as string, agent as string, "B"); return [r.text, r.truncated]; },
  decide: (q) => decide({ me: "C", ...q } as never),
  card: ({ card }) => decodeCard(card as Json),
  reads: ({ card, grants }) => mayRead(decodeGrants(grants), "C", decodeCard(card as Json)),
  link: ({ s }) => { const p = parseInvite(s); return p && [p.ws, p.seat, p.token, p.secret, p.relay.href.replace(/\/+$/, ""), p.hostFP, p.forAI, p.owner, p.room, p.inviter]; },
  json: ({ b }) => { const v = parseStrict(bin(b as string)); return v === undefined ? "invalid" : dump(v); },
  body: ({ b }) => {
    const x = decodeBody(bin(b as string));
    if (!x || x === "newer") return x ?? "invalid";
    return { ...x, ...(x.att && { att: [x.att.blobId, x.att.name, x.att.size] }), ...(x.aiFor && { aiFor: x.aiFor.map((g) => [g.seat, g.card]) }) };
  },
  record: (q) => { const r = o.readRecord({ ...(q.wire as o.Wire) }, q.room as string); return typeof r === "string" ? r : [r.id, r.signer, r.seat, hash32(r.kem).toString("hex"), r.messageKey.toString("base64"), r.at]; },
  commit: (q) => { const c = o.readCommit({ ...(q.wire as o.Wire) }, q.room as string); return typeof c === "string" ? c : [c.id, c.signer, c.epoch, c.prev, c.at, c.kid, c.ends, c.members.map((m) => [m.s, m.id, m.since, m.open, m.host])]; },
};
const bin = (s: string): Buffer => Buffer.from(s, "base64");
/** 讀出來的意思，寫成一種跟語言無關的樣子 */
function dump(v: Value): string {
  if (typeof v === "number") return `#${v}`;
  if (typeof v === "string") return `'${Buffer.from(v).toString("hex")}`;
  if (Array.isArray(v)) return `[${v.map(dump).join(",")}]`;
  if (typeof v === "object" && v !== null) return `{${Object.keys(v).sort().map((k) => `${k}:${dump(v[k]!)}`).join(",")}}`;
  return String(v);
}

function guard(q: Q): unknown {
  const g = new TriggerGuard({ me: "C", ownerSeat: q.owner as string | undefined, extraTrusted: q.trusted as string[], config: { maxExchanges: q.maxExchanges as number, maxTriggersPerHour: q.maxHour as number }, paused: q.paused as string[], sticky: q.sticky as string[] });
  const out = (q.ops as { op: string; from: string; seq: number; t: number; notice: boolean; ai: boolean; kind?: "human" }[]).map((o): unknown => {
    switch (o.op) {
      case "admit": { const v = g.admit(o.from, o.seq, o.t); return v.skip === undefined ? "admit" : v.skip + (v.tell ? "!" : ""); }
      case "peek": return g.peek(o.from, o.t) ?? "admit";
      case "own": g.observeOwn(o.seq, o.notice); return "";
      case "classify": return g.classify(o.from, o.ai, o.notice, o.kind);
      default: return g.trustedSpoke();
    }
  });
  return [...out, [...g.paused].sort(), [...g.sticky].sort()];
}

function gate(q: Q): unknown {
  const g = new AckGate({ exactLate: q.exact as boolean });
  const run: Record<string, (n: number) => void> = { request: (n) => g.request(n), hole: (n) => g.addHole(n), resolve: (n) => g.resolveHole(n), hold: (n) => g.hold(n), passed: (n) => g.passed(n), release: (n) => g.release(n), exactly: (n) => g.releaseExactly(n) };
  return (q.ops as { op: string; n?: number; keep?: number[] }[]).map((o) => { if (o.keep) g.setKeep(o.keep); else run[o.op]!(o.n!); return [g.target, g.pending]; });
}

// ── 席位規則：一串房間事件與操作 ──
const rows = (seats: unknown): o.Member[] => (seats as string[]).map((s) => ({ s, id: "", since: 1, host: false }));
function core(q: Q): unknown {
  const k = new SeatCore({
    seat: "C", name: q.name as string, card: decodeCard(q.card as Json), ownerSeat: q.owner as string, expectHostFP: q.hostPin as string, mode: q.mode as "auto", maxTriggerAge: 600, maxRepliesPerMinute: q.perMin as number,
    guard: { maxExchanges: q.maxExchanges as number, maxTriggersPerHour: q.maxHour as number }, manualAck: q.manual as boolean, deliversForMe: q.deliversForMe as boolean, revoked: () => false, joinedAfter: q.joinedAfter as number,
  }, structuredClone(q.state) as never, q.now as number);
  const out = (q.ops as Json[]).map((o): unknown => {
    const now = o.now as number, seq = o.seq as number, from = o.from as string, ai = k.isAI || (o.ai as boolean), notice = o.notice as boolean;
    const events = (ev: RoomEvent): unknown => k.handle(ev, now).map((e) => encodeEvent(e));
    switch (o.t) {
      case "welcome": return events({ t: "welcome", members: o.members as string[], seq, cursor: o.cursor as number, after: o.after as number });
      case "message": case "withheld": return events({ t: o.t, m: { ...o, text: o.text ?? "", op: o.mop } as never });
      case "profile": return events({ t: "profile", seat: from, name: o.name as string | undefined });
      case "card": return events({ t: "card", seat: from, card: decodeCard(o.card as Json) });
      case "roster": return events({ t: "roster", members: o.members as string[] });
      case "list": return events({ t: "list", epoch: 2, members: rows(o.members), newcomers: o.newcomers as string[] });
      case "presence": return events({ t: "presence", member: from, connected: o.on as boolean });
      case "policy": return events({ t: "policy", policy: decodePolicy({ aiTurnBudget: o.budget, agents: o.agents }), seq });
      case "sendable": return events({ t: "sendable", on: o.on as boolean });
      case "recall": k.recall(rows(o.members)); return "";
      case "replaced": k.replaced(); return "";
      case "expired": return events({ t: "expired", before: seq, after: o.after as number | undefined });
      case "removed": return events({ t: "messageRemoved", target: seq, seq: o.at as number });
      case "error": return events({ t: "error", code: o.code as string, message: "m" });
      case "gate": return k.gate({ ai, notice, parts: o.parts as number, key: o.key as string, content: o.content as string, auto: (o.auto as boolean) && notice }, now);
      case "own": return k.own({ seq, text: o.text as string, ai, mentions: o.mentions as string[], notice }, now).length > 0;
      case "acked": return k.acked(seq, o.pending as number[]) ?? null;
      default: k.notePending(o.pending as number[]); return "";
    }
  });
  const f = k.frame({ ws: "0123456789", title: "房" }, { target: q.target as number | undefined });
  return { out, state: k.state, status: encodeStatus(k.status()), history: k.log.map((m) => encodeMessage(m)), system: f.system, user: f.user, deleted: f.targetDeleted };
}

// ── 鑰匙那一層：一串名單、席位資料、訊息 ──
export type KeyOp =
  | { op: "caughtUp" } | { op: "joined"; host?: string; invite?: string } | { op: "own"; own: Own; now: number } | { op: "learn"; wire: o.Wire } | { op: "revoke"; fp: string } | { op: "giveUp" | "acked"; seq: number }
  | { op: "adopt"; wire: o.Wire; start: number; received: number; boxes: Record<string, string>; now: number } | { op: "open" | "hold"; payload: string; seq: number; from: string }
  | { op: "publish"; by: string; relayHas?: string[]; now: number; after: number; badClock?: boolean; /** 不知道伺服器收了沒有 */ keep?: boolean } | { op: "waiting"; me: string } | { op: "seal"; body: string; now: number; seq?: number; back?: boolean } | { op: "find"; mid: string; seq: number };
const adoption = (a: Adoption): unknown[] => (a.is === "adopted" ? [a.is, a.epoch, a.isNew, a.hasKey, a.gap] : a.is === "notHost" ? [a.is, a.signer] : [a.is]);
function opening(x: Opening): unknown[] {
  if (x.is === "message") return [x.is, x.message.body.toString("base64"), x.message.mid, x.message.n, x.message.at, x.message.prev, x.message.record, x.signer, x.gap];
  return x.is === "waitKey" ? [x.is, x.epoch] : x.is === "waitRecord" ? [x.is, x.id] : x.is === "refused" ? [x.is, x.why] : [x.is];
}
/** 做好的那一份直接當成公布了 */
export function setOwn(k: RoomKeys, own: Own, now: number): void {
  const r = o.readRecord({ ...own.wire }, k.room);
  if (typeof r === "string") return;
  k.stateForTesting.next = { record: own.wire, id: Buffer.from(r.id, "hex").toString("base64"), fingerprint: r.signer, at: r.at, kem: own.kem, message: own.message };
  k.published(r.id, now);
}
/** reopen：每一步都重開、從檔案讀回來 */
export function keys(q: { room: string; seat: string; ops: KeyOp[]; files?: Record<string, string> }, dir?: string, reopen = false): unknown[] {
  const revoked = new Set<string>(), open = (): RoomKeys => new RoomKeys(q.room, q.seat, { dir, revoked: (fp) => revoked.has(fp) }), mine = dir ?? (q.files && fs.mkdtempSync(path.join(os.tmpdir(), "aiim-keys-")));
  for (const [name, text] of Object.entries(q.files ?? {})) fs.writeFileSync(path.join(mine!, `${q.room}.${q.seat}.${name}`), text, { mode: 0o600 });
  let k = new RoomKeys(q.room, q.seat, { dir: mine, revoked: (fp) => revoked.has(fp) });
  const step = (op: KeyOp): unknown[] => {
    switch (op.op) {
      case "joined": k.joined(op.host, op.invite === undefined ? undefined : bin(op.invite)); return [];
      case "own": setOwn(k, op.own, op.now); return [];
      case "learn": { const r = o.readRecord({ ...op.wire }, q.room); if (typeof r !== "string") k.learn(r); return [typeof r === "string" ? r : r.id]; }
      case "adopt": { const c = o.readCommit({ ...op.wire }, q.room); return typeof c === "string" ? [c] : adoption(k.adopt(c, op.start, op.received, op.boxes, op.now)); }
      case "open": return opening(k.open(op.payload, op.seq, op.from));
      case "hold": k.hold(op.seq, op.payload); return [];
      case "giveUp": k.giveUp(op.seq); return [];
      case "caughtUp": k.caughtUp(); return [];
      case "revoke": revoked.add(op.fp); return [];
      case "acked": k.noteAcked(op.seq); return [k.acked];
      case "waiting": return [k.waitingFor(op.me) ?? "ready"];
      case "find": return [k.seqOf(op.mid), k.midAt(op.seq)];
      case "publish": { // 內容是隨機的，只比要不要做、時間、證明
        const made = k.recordToPublish(new IdentityKey(bin(op.by)), op.relayHas, op.now), r = made && o.readRecord({ ...made.wire }, q.room);
        if (!op.keep) k.refusedRecord(op.after, op.badClock);
        return r && typeof r !== "string" ? [r.at, r.signer, (JSON.parse(bin(made!.wire.p).toString()) as Json).join] : ["none"];
      }
      case "seal":
        try {
          const s = k.seal(bin(op.body), op.now);
          if (op.seq !== undefined) k.accepted(s, op.seq);
          else if (op.back) k.notSent(s.mid);
          return ["sealed", s.epoch, s.n, s.mid];
        } catch (e) {
          return ["cannot", (e as CannotSend).why];
        }
    }
  };
  const out = q.ops.map((op) => {
    if (reopen) k = open();
    return [step(op), [k.epoch, k.keyedEpoch, k.members.length, k.host ?? "", k.hostChecked, k.claimedHost ?? "", k.canSend, k.keyMayCome, k.stateForTesting.n, bin(k.stateForTesting.prev).toString("hex"), bin(k.stateForTesting.before ?? "").toString("hex"), Object.keys(k.stateForTesting.epochs).length, k.ownRecord ?? "", k.stateForTesting.oldKems.length, k.listIsFromHost]];
  });
  if (mine !== undefined && dir === undefined) fs.rmSync(mine, { recursive: true });
  return out;
}

// ── 連線層：伺服器送來的 frame ──
export const WS = "0b5e2a5c-1111-4222-8333-444455556666";
/** 說明文字不比（用詞不同），只比種類與內容 */
function eventName(e: RoomEvent): unknown[] | undefined {
  switch (e.t) {
    case "message": case "withheld": { const m = e.m; return [e.t, m.seq, m.from, m.ts, m.text, m.ai, m.replyTo, m.op, m.target, m.sigFP, m.notice, m.att?.name, m.att?.key, m.mentions]; }
    case "welcome": return [e.t, e.members, e.seq, e.cursor];
    case "read": return [e.t, e.member, e.seq];
    case "typing": return [e.t, e.from];
    case "presence": return [e.t, e.member, e.connected];
    case "sendable": return [e.t, e.on];
    case "list": return [e.t, e.epoch, e.members.map((m) => [m.s, m.id, m.since, m.open, m.host]), e.newcomers];
    case "hostClaim": return [e.t, e.fingerprint];
    case "memberRemoved": return [e.t, e.seat];
    case "messageRemoved": return [e.t, e.target, e.seq];
    case "roster": return [e.t, e.members];
    case "profile": return [e.t, e.seat, e.name];
    case "card": return [e.t, e.seat, e.card];
    case "policy": return [e.t, e.policy.aiTurnBudget, e.policy.agents, e.seq];
    case "expired": return [e.t, e.before, e.after];
    case "needsUpdate": return [e.t, e.seq, e.from];
    case "done": return [e.t, e.reason];
    case "error": return e.code === "ws_closed" ? undefined : [e.t, e.code];
    default: return [e.t];
  }
}
/**
 * 名冊裡誰在線、讀到哪是一次來一批，Swift 照字典的順序報（每次不同）；連著好幾句的提示，各等各的席位資料，Swift 自己每次的先後也不同：排好再比。
 * loose：席位資料要另外去拿的，哪一份先拿到不一定，扣著的那幾則就照不同的先後出來：不比先後，「有幾則看不到」只比有沒有
 */
function sorted(events: unknown[][], loose: boolean): unknown[][] {
  const out: unknown[][] = [], lost = (e: unknown[]): boolean => e[1] === "messages_unreadable";
  if (loose) return [...events.filter((e) => !lost(e)).map((e) => JSON.stringify(e)).sort().map((s) => JSON.parse(s) as unknown[]), ...(events.some(lost) ? [["error", "messages_unreadable"]] : [])];
  for (const e of events) {
    let i = out.length;
    if (e[0] === "presence" || e[0] === "read" || e[0] === "error") while (i > 0 && out[i - 1]![0] === e[0] && String(out[i - 1]![1]) > String(e[1])) i--;
    out.splice(i, 0, e);
  }
  return out;
}
/** 先後不一定的時候，讀到哪、哪幾則算晚到也不一定：只比扣著哪幾則、能不能送 */
const steady = (after: unknown[], loose: boolean): unknown[] => (loose ? after.slice(2) : after);
export interface RoomOp { frame?: string; ack?: number; exact?: number[]; held?: number[] }
async function room(q: Q): Promise<unknown> {
  const k = new RoomKeys(WS, "C"), records = q.records as Record<string, o.Wire | null | "newer">, out: unknown[] = [];
  k.joined(q.host as string | undefined, undefined);
  setOwn(k, q.own as Own, q.now as number);
  if (q.known) for (const w of Object.values(records)) { const r = w && w !== "newer" && o.readRecord({ ...w }, WS); if (r && typeof r !== "string") k.learn(r); }
  for (const conn of q.connections as { ops: RoomOp[] }[]) {
    const gate = new AckGate({ exactLate: q.exact as boolean }), events: unknown[][] = [], after: unknown[] = [];
    let cursor = 0, open = true, done = false;
    const c = new Connection({
      keys: k, gate, retryWait: 0, fetchEnd: () => Promise.resolve(null), onEnd: () => { open = false; }, reads: (g) => mayRead(g, "C", decodeCard(q.card as Json)),
      fetchRecord: (h) => { const w = records[h], r = w && w !== "newer" && o.readRecord({ ...w }, WS); return Promise.resolve(w === "newer" ? w : r && typeof r !== "string" ? r : null); },
      emit: (e) => { if (e.t === "welcome") cursor = k.acked ?? 0; const n = eventName(e); if (n) events.push(n); done ||= e.t === "done"; },
    });
    c.attach({ get open() { return open; }, send: (f) => { const x = JSON.parse(f) as Json; if (x.t === "ack") cursor = x.seq as number; }, close: (why) => c.down(why) });
    const ops: RoomOp[] = [];
    for (const op of conn.ops) { // 自己收掉了、房間結束了，之後的不會再來：題目也停在這一步，Swift 才停在同一步
      if (!open || done) break;
      if (op.frame !== undefined) c.receive(op.frame);
      if (op.ack !== undefined) c.ack(op.ack, op.exact);
      while (open && c.waitingForTesting.fetching > 0) await new Promise((r) => { setTimeout(r, 0); });
      const { held } = c.waitingForTesting;
      after.push(open ? steady([cursor, gate.pending, held, k.canSend], !q.known) : "closed");
      ops.push({ ...op, held });
    }
    conn.ops = ops;
    c.close();
    out.push({ events: sorted(events, !q.known), after, loose: !q.known });
  }
  return out;
}

const all: Record<string, Run> = { ...text, guard, gate, core, room, keys: (q) => keys(q as never) };
export const answer = async (q: Json): Promise<unknown> => plain(await all[q.f as string]!(q as Q));

/** Swift 的回答整理成一樣的樣子 */
export function normalize(kind: string, v: unknown, ours: unknown): unknown {
  if (kind === "link" && Array.isArray(v)) return v[1] === "A" ? null : v.with(4, String(v[4]).replace(/\/+$/, "").replace(/^(https:.*):443$|^(http:.*):80$/, "$1$2"));
  if (kind === "room") { // 自己收掉連線之後的不比：已經沒有管線可以送
    return (v as { events: unknown[][]; after: unknown[] }[]).map((c, i) => {
      const mine = (ours as { after: unknown[]; loose: boolean }[])[i]!;
      return { events: sorted(c.events, mine.loose), after: c.after.map((x, j) => (mine.after[j] === "closed" ? "closed" : steady(x as unknown[], mine.loose))), loose: mine.loose };
    });
  }
  if (kind !== "core") return v;
  const x = v as { out: unknown[]; status: string; history: string }; // 事件回的是一行一行的 JSON 字串
  return { ...x, out: x.out.map((l) => (Array.isArray(l) ? l.map((y) => drop(JSON.parse(y as string))) : l)), status: JSON.parse(x.status), history: (JSON.parse(x.history) as Json).messages };
}
