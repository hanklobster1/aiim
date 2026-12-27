// 成員用到的 HTTP 端點（協定 v4 第 5、9、10、12 章）。
import { createHash, randomBytes } from "node:crypto";
import { parseObject, whole, word, type Json } from "../bytes.ts";
import { hash32, strictB64 } from "../crypto/suite1.ts";
import { END } from "../room/connection.ts";
import { readCommit, readRecord, type Commit, type SeatRecord, type Wire } from "../room/objects.ts";
import type { RevocationPage } from "../state/revocations.ts";

export class RelayError extends Error {
  readonly status: number;
  readonly code: string;
  readonly answer: Json;
  /** x-aiim-token：憑證為什麼不能用了（used、superseded） */
  readonly tokenState: string | undefined;
  /** 伺服器要我們等幾秒再來 */
  readonly wait: number;
  constructor(status: number, answer: Json, header: (name: string) => string | null = () => null) {
    const code = word(answer.error) ?? `http_${status}`;
    super(code);
    [this.status, this.code, this.answer, this.tokenState, this.wait] = [status, code, answer, header("x-aiim-token") ?? undefined, Number(header("retry-after")) || 0];
  }
  /** 房間的伺服器自己說不行。5xx、限流：過一下再送同一份；沒有它的錯誤碼的（公司網路擋的、要登入的 Wi-Fi）不算它說的 */
  get refused(): boolean {
    return this.status < 500 && this.status !== 429 && typeof this.answer.error === "string";
  }
}
const texts = (o: Json, ...keys: string[]): boolean => keys.every((k) => typeof o[k] === "string");

/** 一次請求。不是 2xx 就丟 RelayError；連不上丟別的錯 */
export async function call(relay: URL, method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Json> {
  const res = await fetch(relay.origin + relay.pathname.replace(/\/+$/, "") + path, {
    method, redirect: "error", signal: AbortSignal.timeout(20_000),
    headers: { ...headers, ...(body !== undefined && { "content-type": "application/json" }) }, ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const o = parseObject(await res.text());
  if (!res.ok || !o) throw new RelayError(res.ok ? 502 : res.status, o ?? {}, (h) => res.headers.get(h)); // 要登入的 Wi-Fi 也會回 200：不是 JSON 就當成沒連上
  return o;
}

/** 一間房、一席、一把憑證 */
export class RelayHTTP {
  readonly relay: URL;
  readonly headers: Record<string, string>;
  readonly #client: Record<string, string>;
  readonly #room: string;
  readonly token: string;
  constructor(relay: URL, room: string, token: string, clientName: string) {
    [this.relay, this.#room, this.token, this.#client] = [relay, room, token, { "x-aiim-client": clientName }];
    this.headers = { ...this.#client, authorization: `Bearer ${token}` };
  }
  with(token: string): RelayHTTP {
    return new RelayHTTP(this.relay, this.#room, token, this.#client["x-aiim-client"]!);
  }
  #call(method: string, what: string, body?: unknown): Promise<Json> {
    return call(this.relay, method, `/v1/workspace/${this.#room}/${what}`, this.headers, body);
  }

  /** 公布自己的席位資料。回傳＝它手上有更新的一份，那一份的時間 */
  async postSeat(r: { id: string; wire: Wire }): Promise<number | undefined> {
    try {
      const { h } = await this.#call("POST", "seat", r.wire);
      if (h !== r.id) throw new RelayError(502, { error: "wrong_answer" });
      return undefined;
    } catch (e) {
      if (e instanceof RelayError && e.code === "stale_seat") return whole(e.answer.ts) ?? 0;
      throw e;
    }
  }
  /** null＝伺服器說沒有這一份（或給的不是這一份、不合格：都當成沒有）；newer＝這一版看不懂 */
  async seatRecord(hash: string): Promise<SeatRecord | null | "newer"> {
    try {
      const o = await this.#call("GET", `seat/${hash}`);
      if (!texts(o, "p", "s")) throw new RelayError(502, {}); // 別的東西也會回 200：當成沒有這一份的話，等它的那幾則就永遠跳過了
      const p = strictB64(o.p);
      if (!p || hash32(p).toString("hex") !== hash) return null; // 先看是不是要的那一份：隨便回一份比較新的格式，那幾則就會被當成「要更新才看得到」
      const r = readRecord({ p: o.p, s: o.s } as Wire, this.#room);
      return r === "invalid" ? null : r;
    } catch (e) {
      if (e instanceof RelayError && e.code === "not_found") return null;
      throw e;
    }
  }
  /** 房間結束之後，主持人簽的那一份。null＝伺服器說沒有；它現在答不出來（出錯、太頻繁、連不上）就丟錯，之後再問 */
  async ended(): Promise<Commit | null> {
    const { c } = await this.#call("GET", "ended").catch((e: unknown): Json => { if (e instanceof RelayError && e.refused) return {}; throw e; });
    const last = typeof c === "object" && c !== null && texts(c as Json, "p", "s") ? readCommit(c as Wire, this.#room) : "invalid";
    return typeof last === "string" ? null : last;
  }
  /** 把這把憑證換成 next：伺服器只收新的那一把的雜湊 */
  async replaceToken(next: string): Promise<void> {
    const { ok } = await this.#call("POST", "token", { h: createHash("sha256").update(next).digest("hex") });
    if (ok !== true) throw new RelayError(502, {}); // 不是伺服器自己說換好了
  }
  /** 這把憑證現在能不能用；不能就丟 RelayError（問一份不可能有的席位資料） */
  async checkToken(): Promise<void> {
    await this.seatRecord("0".repeat(64));
  }
  async revocations(since: number): Promise<RevocationPage> {
    const o = await call(this.relay, "GET", `/v1/revocations${since > 0 ? `?since=${since}` : ""}`, this.#client), now = whole(o.now);
    if (now === undefined || !Array.isArray(o.revocations)) throw new RelayError(502, { error: "wrong_answer" });
    return { entries: (o.revocations as Json[]).map((e) => ({ at: whole(e?.at), r: e?.r as Wire })), now, more: o.more === true };
  }
}

/** 一把新的席位憑證 */
export const newToken = (): string => randomBytes(32).toString("base64url");
/** 伺服器明講這一把憑證不能用了 → 為什麼。undefined＝問不出更多 */
export const ROOM_OVER = "revoked:workspace_revoked";
const DEAD = new Map<string, string | undefined>([["seat_token_used", END.used], ["seat_replaced", END.superseded], ["seat_removed", "revoked:member_removed"], ["seat_suspended", "revoked:suspended"], ["workspace_ended", ROOM_OVER], ["unauthorized", undefined]]);
/** 錯誤碼，或協定第 9 章的標頭 */
export const isDead = (e: unknown): e is RelayError => e instanceof RelayError && ((e.refused && DEAD.has(e.code)) || (e.status === 401 && e.tokenState !== undefined));
/** 只說認不出來、沒說為什麼：可能是一時的 */
export const isVague = (e: unknown): boolean => isDead(e) && e.code === "unauthorized" && e.tokenState === undefined;
/** 還沒換成的一條邀請。next＝要換成的那一把，早就存好了 */
export interface PendingLink { token: string; next: string }
/** 都不能用了。why＝伺服器說為什麼（undefined＝它沒說），token＝說的是哪一把 */
export class DeadLinks extends Error {
  readonly why: string | undefined;
  readonly token: string | undefined;
  constructor(why: string | undefined, token?: string) {
    super("邀請連結不能用了");
    [this.why, this.token] = [why, token];
  }
}
/**
 * 把邀請連結裡的憑證換掉，一條一條試；都不行，就看原本那一把（http）。回之後用哪一把，link＝換成的是哪一條。
 * 上一次其實換成了、只是沒等到回應的，伺服器會說連結用過了（過了 30 天，它只說不認得）：拿 next 問得出來。
 * 不知道的（連不上、出錯、一時不認得）都丟原本的錯，之後再試：連結丟早了，這一席就再也進不來。
 */
export async function redeem<L extends PendingLink>(http: RelayHTTP, links: readonly L[]): Promise<{ http: RelayHTTP; link?: L }> {
  let why: string | undefined, said: string | undefined, vague: unknown;
  const works = (h: RelayHTTP): Promise<boolean> => h.checkToken().then(() => true, (e: unknown) => {
    if (!isDead(e)) throw e;
    if (e.code === "workspace_ended") [why, said] = [ROOM_OVER, h.token]; // 認得這一把：問主持人的證明要拿它
    return false;
  });
  for (const link of links) {
    const mine = http.with(link.next);
    try {
      await http.with(link.token).replaceToken(link.next);
      return { http: mine, link };
    } catch (e) {
      if (!isDead(e)) throw e;
      if (await works(mine)) return { http: mine, link };
      if (isVague(e)) vague = e;
      else if (why === undefined) [why, said] = [DEAD.get(e.code) ?? (e.tokenState === "used" ? END.used : e.tokenState === "superseded" ? END.superseded : undefined), link.token];
    }
  }
  if (!links.some((l) => l.next === http.token) && (await works(http))) return { http };
  throw why === undefined && vague ? vague : new DeadLinks(why, said);
}
