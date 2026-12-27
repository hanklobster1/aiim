// 一間縮小版的房：伺服器與主持人都在同一個程序裡。給沒有 Swift 的機器（Windows、Linux）測整條路用；跟正式的伺服器、主持人對接的是 tools/ 的 e2e。
import http from "node:http";
import { createHash, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { parseObject, type Json } from "../src/bytes.ts";
import * as s1 from "../src/crypto/suite1.ts";
import type { Body } from "../src/room/body.ts";
import * as o from "../src/room/objects.ts";
import { Person, placeOf, sealBox, turn, type Row, type Turn } from "./host.ts";

export const WS = "0b5e2a5c-1111-4222-8333-444455556666";
const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
type Entry = { seq: number } & ({ commit: Turn } | { from: string; ts: number; payload: string });

export class FakeRoom {
  readonly #http = http.createServer((req, res) => void this.#request(req, res));
  readonly #wss = new WebSocketServer({ noServer: true });
  readonly #live = new Map<string, WebSocket>();
  readonly #tokens = new Map(["A", "B", "C", "D"].map((s) => [sha(`tok-${s}`), s]));
  readonly #used = new Set<string>();
  readonly #retired = new Set<string>();
  readonly #records = new Map<string, o.SeatRecord>();
  readonly #now = new Map<string, o.SeatRecord>();
  readonly #idem = new Map<string, number>();
  readonly #people = new Map<string, Person>();
  readonly #handoffs = new Map<string, string | number>();
  /** 每一代：名單、起點、信封 */
  readonly turns: (Turn & { start: number; boxes: Record<string, string> })[] = [];
  readonly log: Entry[] = [];
  host = new Person(WS, "A", Date.now());
  #hosts: Row[] = [{ s: "A", id: this.host.fp, since: 1, host: true }];
  /** 主持人放行的人：席位 → 指紋 */
  readonly #listed = new Map<string, { fp: string; since: number; open?: number }>();
  /** 每一席的密碼；沒有登記的，主持人一律放行 */
  readonly secrets = new Map<string, Buffer>();
  /** 關掉＝主持人不在：交了席位資料也沒有人放行 */
  approves = true;
  ended: o.Wire | undefined;
  /** 接下來幾次升級要回的狀態碼 */
  refuse: { status: number; headers?: Record<string, string> }[] = [];
  /** 接下來幾次 HTTP 請求要回的。body 給字串＝不是伺服器自己回的（公司網路擋的那種網頁）；after＝等到它才回 */
  answers: { path: RegExp; status: number; body: Json | string; headers?: Record<string, string>; after?: Promise<void> }[] = [];
  /** 從 HTTP 交來的席位資料：哪一席 */
  readonly posts: string[] = [];
  /** 每一席連上時的 epoch、after */
  readonly connects: [string, number, number][] = [];
  readonly acks = new Map<string, number>();
  /** 收下了卻不說（回音掉了） */
  mute = false;
  /** 大家送來的訊息還在路上：到那時候才收到 */
  slow: Promise<void> | undefined;
  /** 席位資料收下了，等到它才回 */
  slowSeat: Promise<void> | undefined;
  /** 這一席送來的訊息都掉在路上 */
  eat: string | undefined;
  /** 補完課先不說 live */
  holdLive = false;
  /** 名單晚一點才給 */
  lateList = false;
  /** 還留著的第一則：前面的清掉了 */
  first = 1;
  /** 伺服器的時間快多少（毫秒） */
  clock = 0;

  constructor() {
    this.#http.on("upgrade", (req, socket, head) => {
      const url = new URL(req.url!, "http://x"), seat = this.#seatOf(req);
      const no = this.refuse.shift() ?? (!seat || url.pathname !== `/v1/workspace/${WS}/ws` ? { status: 401 } : this.ended && { status: 403, headers: { "x-aiim-ended": "revoked:host_ended" } });
      if (no) return void socket.end(`HTTP/1.1 ${no.status} x\r\n${Object.entries(no.headers ?? {}).map(([k, v]) => `${k}: ${v}\r\n`).join("")}content-length: 0\r\nconnection: close\r\n\r\n`);
      this.#wss.handleUpgrade(req, socket, head, (s) => this.#join(seat!, s, Number(url.searchParams.get("epoch")), Number(url.searchParams.get("after"))));
    });
    this.#store(this.host.now.own.wire);
    this.commit();
  }
  #seatOf(req: http.IncomingMessage): string | undefined {
    return this.#tokens.get(sha(req.headers.authorization?.slice(7) ?? ""));
  }
  async start(): Promise<string> {
    await new Promise<void>((r) => { this.#http.listen(0, "127.0.0.1", r); });
    return `http://127.0.0.1:${(this.#http.address() as AddressInfo).port}`;
  }
  stop(): void {
    for (const s of this.#live.values()) s.terminate();
    this.#http.close();
    this.#http.closeAllConnections();
  }
  /** fresh＝同一席換了一把新的身分，主持人核可過 */
  person(seat: string, fresh = false): Person {
    if (seat === "A") return this.host;
    let p = fresh ? undefined : this.#people.get(seat);
    if (!p) {
      this.#people.set(seat, (p = new Person(WS, seat, Date.now())));
      this.#store(p.now.own.wire);
      this.admit(seat, p.fp);
    }
    return p;
  }

  /** 主持人替這一席重新發憑證：原本的作廢，也不能再拿來當新的 */
  reissue(seat: string): string {
    for (const [h, s] of this.#tokens) if (s === seat) this.#tokens.delete(h), this.#retired.add(h);
    const token = randomBytes(16).toString("hex");
    this.#tokens.set(sha(token), seat);
    this.#live.get(seat)?.close(4002, "token_reissued");
    return token;
  }
  /** 過了 30 天：用過的憑證是哪一把，伺服器也不記得了 */
  forget(): void {
    this.#used.clear();
  }
  /** 那個人換一份席位資料（平常是每 6 天），或同一席的另一台送來的 */
  publish(wire: o.Wire): o.SeatRecord {
    const r = this.#store(wire);
    this.#arrived(r);
    return r;
  }

  // ── 伺服器 ──
  #store(wire: o.Wire): o.SeatRecord {
    const r = o.readRecord({ ...wire }, WS);
    if (typeof r === "string") throw new Error(`席位資料不合格：${r}`);
    this.#records.set(r.id, r);
    this.#now.set(r.seat, r);
    this.#send({ t: "seat", seat: r.seat, h: [r.id] });
    return r;
  }
  async #request(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let text = "";
    for await (const c of req) text += String(c);
    const reply = (status: number, body: Json | string, headers: Record<string, string> = {}): void => void res.writeHead(status, { "content-type": "application/json", date: new Date(Date.now() + this.clock).toUTCString(), ...headers }).end(typeof body === "string" ? body : JSON.stringify(body));
    const at = this.answers.findIndex((a) => a.path.test(req.url!)), set = at >= 0 ? this.answers.splice(at, 1)[0] : undefined;
    if (set) return void (await set.after, reply(set.status, set.body, set.headers));
    const body = parseObject(text) ?? {}, what = req.url!.slice(`/v1/workspace/${WS}/`.length), token = sha(req.headers.authorization?.slice(7) ?? ""), seat = this.#seatOf(req);
    if (req.url === "/healthz") return reply(200, { ok: true });
    if (req.url!.startsWith("/v1/revocations")) return reply(200, { revocations: [], now: 0, more: false });
    if (req.url === "/v1/handoff") {
      const id = Array.from(randomBytes(8), (b) => "0123456789ABCDEFGHJKMNPQRSTVWXYZ"[b & 31]).join("");
      this.#handoffs.set(id, body.d as string);
      return reply(200, { id, expiresAt: Date.now() + 1_800_000 });
    }
    const claim = /^\/v1\/handoff\/(\w{8})\/claim$/.exec(req.url!)?.[1];
    if (claim) {
      const d = this.#handoffs.get(claim);
      if (typeof d === "string") this.#handoffs.set(claim, Date.now());
      return typeof d === "string" ? reply(200, { d }) : d === undefined ? reply(404, { error: "not_found" }) : reply(410, { error: "claimed", at: d });
    }
    if (!seat) return this.#used.has(token) ? reply(401, { error: "seat_token_used" }, { "x-aiim-token": "used" }) : reply(401, { error: "unauthorized" });
    if (what === "seat") {
      const r = o.readRecord(body as o.Wire, WS), have = this.#now.get(seat);
      this.posts.push(seat);
      if (typeof r === "string") return reply(400, { error: "bad_object" });
      if (have && have.id !== r.id && have.at >= r.at) return reply(409, { error: "stale_seat", h: have.id, ts: have.at });
      if (have?.id !== r.id) this.#store(r.wire), this.#arrived(r);
      await this.slowSeat;
      reply(200, { h: r.id });
    } else if (what.startsWith("seat/")) {
      const r = this.#records.get(what.slice(5));
      reply(r ? 200 : 404, r ? { ...r.wire } : { error: "not_found" });
    } else if (what === "token" && this.ended) reply(403, { error: "workspace_ended", reason: "host_ended" }, { "x-aiim-ended": "revoked:host_ended" });
    else if (what === "token" && this.#retired.has(body.h as string)) reply(400, { error: "bad_token_hash" });
    else if (what === "token") {
      this.#tokens.delete(token);
      this.#used.add(token);
      this.#tokens.set(body.h as string, seat);
      reply(200, { ok: true });
    } else if (what === "ended") reply(this.ended ? 200 : 404, this.ended ? { reason: "host_ended", c: this.ended } : { error: "not_ended" });
    else reply(404, { error: "not_found" });
  }
  #isListed(seat: string): boolean {
    return this.turns.at(-1)!.seats.some((r) => r.s === seat && r.id === this.#now.get(seat)?.signer);
  }
  #join(seat: string, s: WebSocket, epoch: number, after: number): void {
    this.#live.get(seat)?.close(4002, "replaced by new connection");
    this.connects.push([seat, epoch, after]);
    const seq = this.log.at(-1)?.seq ?? 0, send = (f: Json): void => s.send(JSON.stringify(f));
    send({ t: "welcome", protocol: 4, member: seat, members: ["A", "B", "C"], phase: "ACTIVE", seq, first: this.first, expiredBefore: this.first > 1 ? this.first : 0, epoch: this.turns.at(-1)!.epoch, seats: Object.fromEntries([...this.#now].map(([k, r]) => [k, [r.id]])), now: Date.now(), cursor: this.acks.get(seat) ?? 0, caps: ["push", "end"] });
    send({ t: "roster", connected: { A: true, [seat]: true }, reads: {} });
    if (this.#isListed(seat)) this.#replay(seat, s, epoch, after);
    if (!this.holdLive) send({ t: "live" });
    this.#live.set(seat, s);
    s.on("message", (raw) => this.#frame(seat, send, parseObject(String(raw))!));
    s.on("close", () => { if (this.#live.get(seat) === s) this.#live.delete(seat); });
  }
  #frame(seat: string, send: (f: Json) => void, f: Json): void {
    if (f.t === "ack") this.acks.set(seat, Math.max(this.acks.get(seat) ?? 0, f.seq as number));
    if (f.t !== "msg" || this.eat === seat) return;
    const { slow } = this;
    if (slow) return void slow.then(() => { this.slow = undefined; this.#frame(seat, send, f); });
    const idem = `${seat}:${f.idem as string}`, seen = this.#idem.get(idem), epoch = this.turns.at(-1)!.epoch;
    if (seen !== undefined) return send({ t: "accepted", idem: f.idem, seq: seen, replayed: true });
    const no = !this.#isListed(seat) ? "not_member" : o.readEnvelope(f.payload as string)?.epoch !== epoch ? "stale_epoch" : undefined;
    if (no) return send({ t: "error", code: no, idem: f.idem, epoch, message: no });
    const seq = this.post(seat, f.payload as string);
    this.#idem.set(idem, seq);
    if (!this.mute) send({ t: "accepted", idem: f.idem, seq });
  }
  #commitFrame(t: FakeRoom["turns"][number], seat: string): Json {
    const box = t.boxes[seat];
    return { t: "commit", seq: t.start, c: t.wire, ...(box !== undefined && { x: { [this.#now.get(seat)!.id]: box } }) };
  }
  /** 名單給 epoch 之後、since 以後的，訊息給 after 之後的；照順序穿插 */
  #replay(seat: string, s: WebSocket, epoch: number, after: number): void {
    const { since, open = 0 } = this.turns.at(-1)!.seats.find((r) => r.s === seat)!, sees = (e: number): boolean => e >= since || e <= open;
    let now = 0; // 現在講到哪一代
    for (const e of this.log) {
      if ("commit" in e) { if ((now = e.commit.epoch) > epoch && sees(now)) s.send(JSON.stringify(this.#commitFrame(this.turns.find((t) => t.epoch === now)!, seat))); }
      else if (e.seq > after && e.seq >= this.first && sees(now)) s.send(JSON.stringify({ t: "msg", ...e }));
    }
  }
  #send(f: Json, except?: string): void {
    for (const [seat, s] of this.#live) if (seat !== except) s.send(JSON.stringify(f));
  }
  post(from: string, payload: string, seq = (this.log.at(-1)?.seq ?? 0) + 1): number {
    const m = { seq, from, ts: Date.now(), payload };
    this.log.push(m);
    for (const [seat, s] of this.#live) if (seat !== from && this.#isListed(seat)) s.send(JSON.stringify({ t: "msg", ...m }));
    return seq;
  }
  drop(seat: string): void {
    this.#live.get(seat)?.terminate();
  }
  /** 伺服器說房間結束了。signed＝附主持人簽的那一份 */
  end(reason: string, signed = false): void {
    const last = this.turns.at(-1)!;
    if (signed) this.ended = o.sign("commit", { ws: WS, epoch: last.epoch + 1, prev: last.id, ts: Date.now(), end: true }, this.host.identity);
    this.#send({ t: "done", reason, ...(signed && { end: { c: this.ended } }) });
  }

  // ── 主持人與其他人 ──
  #arrived(r: o.SeatRecord): void {
    const secret = this.secrets.get(r.seat), join = parseObject(Buffer.from(r.wire.p, "base64").toString())?.join;
    if (this.#listed.get(r.seat)?.fp === r.signer) return this.#reseal(r.seat);
    if (this.approves && (!secret || join === s1.joinProof(secret, WS, r.seat, r.signer).toString("base64"))) this.admit(r.seat, r.signer);
  }
  /** open：開房時就邀請的，第 1…open 代也看得到 */
  admit(seat: string, fp = this.#now.get(seat)!.signer, open?: number): void {
    this.#listed.set(seat, { fp, since: this.turns.at(-1)!.epoch + 1, ...(open !== undefined && { open }) });
    this.commit();
  }
  remove(seat: string): void {
    this.#listed.delete(seat);
    this.commit();
  }
  #box(t: Turn, seat: string): string {
    const { since, open = 0 } = t.seats.find((r) => r.s === seat)!;
    return sealBox(WS, t, seat, this.#now.get(seat)!.kem, new Map(this.turns.concat(t as never).filter((x) => (x.epoch >= since || x.epoch <= open) && x.epoch <= t.epoch).map((x) => [x.epoch, x.key])));
  }
  /** 有人換了席位資料：補他的信封 */
  #reseal(seat: string): void {
    const t = this.turns.at(-1)!;
    t.boxes[seat] = this.#box(t, seat);
    this.#live.get(seat)?.send(JSON.stringify(this.#commitFrame(t, seat)));
  }
  /** 換一代 */
  commit(by = this.host.identity): void {
    const last = this.turns.at(-1), rows: Row[] = [...this.#hosts, ...[...this.#listed].map(([s, { fp, ...row }]) => ({ s, id: fp, ...row }))];
    const was = new Set([...this.#live.keys()].filter((s) => last && this.#isListed(s))), t = turn(WS, (last?.epoch ?? 0) + 1, last?.id ?? "", rows, Date.now(), by), start = this.log.at(-1)?.seq ?? 0;
    const full = { ...t, start, boxes: Object.fromEntries([...this.#listed.keys()].map((s) => [s, this.#box(t, s)])) };
    this.turns.push(full);
    this.log.push({ seq: start, commit: t });
    for (const [seat, s] of this.#live) {
      if (was.has(seat)) { if (!this.lateList) this.showLate(seat); }
      else if (this.#isListed(seat)) { // 放行的那一刻：從頭補一次，再一個 live
        this.#replay(seat, s, 0, 0);
        if (!this.holdLive) this.live(seat);
      }
    }
  }
  /** 主持人照規矩交接給另一把身分：先兩把一起列，再由新的那一把簽 */
  handOver(): Person {
    const old = this.host.identity;
    this.host = new Person(WS, "A", Date.now());
    this.#store(this.host.now.own.wire);
    this.#hosts = [...this.#hosts, { s: "A", id: this.host.fp, since: this.turns.at(-1)!.epoch + 1, host: true }];
    this.commit(old);
    this.#hosts = this.#hosts.slice(1);
    this.commit();
    return this.host;
  }
  /** 把最新的名單給這一席 */
  showLate(seat: string): void {
    this.#live.get(seat)?.send(JSON.stringify(this.#commitFrame(this.turns.at(-1)!, seat)));
  }
  live(seat: string): void {
    this.#live.get(seat)?.send(JSON.stringify({ t: "live" }));
  }
  say(from: string, body: Body | Json): number {
    const p = this.person(from); // 第一次說話的先放行
    return this.post(from, p.say(Buffer.from(JSON.stringify(body)), placeOf(WS, this.turns.at(-1)!, from), Date.now()).payload);
  }
  /** 房裡的人看到的內容 */
  read(): (Json & { seq: number; from: string; mid: string })[] {
    return this.log.flatMap((e) => {
      if ("commit" in e || e.from === "system") return [];
      const env = o.readEnvelope(e.payload)!, t = this.turns.find((x) => x.epoch === env.epoch)!, m = o.openMessage(env.box, placeOf(WS, t, e.from)), r = m && this.#records.get(m.record);
      if (!m || !r || !s1.verifyMessage(r.messageKey, m.signed, m.signature)) throw new Error(`第 ${e.seq} 則打不開`);
      return [{ ...parseObject(m.body.toString())!, seq: e.seq, from: e.from, mid: m.mid }];
    });
  }
  async until<T>(what: () => T | undefined | false, ms = 15_000): Promise<T> {
    for (const end = Date.now() + ms; ; ) {
      const v = what();
      if (v) return v;
      if (Date.now() > end) throw new Error("等太久了");
      await new Promise((r) => { setTimeout(r, 10); });
    }
  }
}
