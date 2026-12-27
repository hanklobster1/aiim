// 訊息內容（加密、簽名的就是它的位元組）。欄位型別不對＝整則讀不懂，跟 Swift 的 Codable 一樣；不認得的鍵忽略。
import { fields, parseStrict, type Fields, type Value } from "../crypto/strict-json.ts";
import { strictB64 } from "../crypto/suite1.ts";
import { decodeCard, decodeGrants, type Grant, type Kind, type SeatCard } from "../seat/card.ts";
import { isHash, isUUID, isValidSeat } from "./objects.ts";

export const HOST_SEAT = "A";
export interface AttachmentMeta { blobId: string; name: string; size: number; key?: string; hash?: string }
/** 少了鑰匙、雜湊，或寫法不對：打不開，兩個都留空的。blobId 是對方寫的，會接進網址：只收伺服器給的那一種 */
export const checked = (a: AttachmentMeta | undefined): AttachmentMeta | undefined => a && (isUUID(a.blobId) && strictB64(a.key, 32) && isHash(a.hash) ? a : { ...a, key: "", hash: "" });
/** 房規。agents：主持人開給 AI 的席位，它的名片說自己是真人也照樣算 AI */
export interface RoomPolicy { aiTurnBudget: number; agents?: string[] }
export interface Body {
  text?: string;
  /** "profile"（名字、席位卡）、"room-policy"（房規）；一般訊息沒有 */
  sys?: string;
  ai?: boolean;
  /** 指哪一則：那一則內容的編號（mid） */
  replyTo?: string;
  op?: string; target?: string;
  att?: AttachmentMeta; mentions?: string[]; card?: SeatCard; policy?: RoomPolicy; notice?: boolean; aiFor?: Grant[];
}
/** 交出去的一則。replyTo、target 換成這台看到的第幾則 */
export interface WireMessage {
  seq: number; from: string; ts: number; text: string; ai: boolean; replyTo?: number; op?: "edit" | "delete"; target?: number;
  att?: AttachmentMeta; mentions?: string[]; notice: boolean;
  /** 說的人的身分指紋 */
  sigFP: string;
}

const isText = (v: Value | undefined): v is string => typeof v === "string";
const isTexts = (v: Value | undefined): v is string[] => Array.isArray(v) && v.every(isText);
type Check = (v: Value | undefined) => boolean;
const flag: Check = (v) => typeof v === "boolean", object: Check = (v) => fields(v) !== undefined;
const optional = (o: Fields, keys: string[]): boolean => keys.every((k) => o[k] == null || isText(o[k]));
const SHAPE: Record<string, Check> = {
  text: isText, sys: isText, ai: flag, replyTo: isText, op: isText, target: isText, mentions: isTexts, card: object, policy: object, notice: flag,
  att: (v) => { const a = fields(v); return a !== undefined && isText(a.blobId) && isText(a.name) && typeof a.size === "number" && optional(a, ["key", "hash", "nonce", "contentHash"]); },
};
const KNOWN = new Set([...Object.keys(SHAPE), "aiFor", "crit"]);
const shaped = (bytes: Uint8Array): Fields | undefined => {
  const o = fields(parseStrict(bytes));
  return o && Object.entries(SHAPE).every(([k, ok]) => o[k] == null || ok(o[k])) ? o : undefined;
};
/** 在回哪一則（看不懂的那一種也讀得出來） */
export const replyTarget = (bytes: Uint8Array): string | undefined => (shaped(bytes)?.replyTo as string | undefined) ?? undefined;

/** newer＝有這一版看不懂、又不能忽略的東西；undefined＝讀不懂 */
export function decodeBody(bytes: Uint8Array): Body | "newer" | undefined {
  const o = shaped(bytes);
  if (!o) return undefined;
  if (o.crit !== undefined && !(isTexts(o.crit) && o.crit.every((k) => KNOWN.has(k)))) return "newer";
  const b: Record<string, unknown> = Object.fromEntries(Object.keys(SHAPE).filter((k) => o[k] != null).map((k) => [k, o[k]]));
  if (o.card) b.card = decodeCard(o.card as Fields);
  if (o.policy) b.policy = decodePolicy(o.policy as Fields);
  if ("aiFor" in o) b.aiFor = decodeGrants(o.aiFor); // 看不懂的寫法＝一位都沒同意，不是「沒有這個欄位」
  return b as Body;
}
/** 內容的位元組。落單的代理字元別人會整則不收：換掉 */
export const encodeBody = (b: Body): Buffer => Buffer.from(JSON.stringify(b, (_, v: unknown) => (typeof v === "string" ? v.toWellFormed() : v)));

export function decodePolicy(p: { aiTurnBudget?: unknown; agents?: unknown }): RoomPolicy {
  const n = p.aiTurnBudget, agents = Array.isArray(p.agents) && p.agents.every((s) => typeof s === "string") ? p.agents.filter((s) => isValidSeat(s) && s !== HOST_SEAT).slice(0, 64) : undefined;
  return { aiTurnBudget: Number.isSafeInteger(n) ? Math.min(200, Math.max(1, n as number)) : 30, ...(agents && { agents }) };
}
/** 這一席是哪一種。主持人說是 AI 的，名片寫真人、還沒有名片都算 agent */
export const kindOf = (p: RoomPolicy, seat: string, card: SeatCard | undefined): Kind | undefined =>
  p.agents?.includes(seat) && (card?.kind ?? "human") === "human" ? "agent" : card?.kind;
