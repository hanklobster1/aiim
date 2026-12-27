// 邀請連結（協定 v4 第 9 章；規則照 JoinLinkRules.swift）。三種來源、同一組參數、同一套驗證：
//   https://<邀請頁>/join#v=4&ws=…&seat=…&token=…&relay=…&k=…&hf=…   材料在 # 後面，不會送到任何伺服器
//   aiim://join?…
//   一次性代碼裡的 JSON（handoff.ts）
// 連結附了給 AI 的席位（ai、ait、aik）就用那一席：真人那一席留給本人。
import { isValidSeat, validWs } from "../room/objects.ts";
import { cleanText } from "../seat/text.ts";
import { SITE } from "../site.ts";
import { forAgent, type Params } from "./handoff.ts";

export interface Invite {
  ws: string; seat: string; token: string; relay: URL;
  /** 這一席的密碼（32 bytes 的 b64url）：伺服器不知道，主持人憑它認出「拿到連結的就是這個人」 */
  secret: string;
  /** 主持人的身分指紋（64 個 hex） */
  hostFP: string;
  /** 這一席本來就是給 AI 的；不是的話，用掉之後他本人就不能再用同一條連結進來 */
  forAI: boolean;
  /** 主人坐哪一席。只拿來寫進名片，不因此聽那一席的話：連結是主持人給的，不能由它決定誰是主人 */
  owner?: string;
  room?: string; inviter?: string;
}

/** 會寫進檔案、放進標頭：不收空白與控制字元 */
export const validToken = (s: string): boolean => s !== "" && Buffer.byteLength(s) <= 4096 && !/[\s\u0000-\u0020\u007f\u200b]/u.test(s);
/** 32 bytes 的 b64url（43 個字，沒有補 =），只收一種寫法 */
export function key32(s: string | undefined): Buffer | null {
  const b = Buffer.from(s ?? "", "base64url");
  return b.length === 32 && b.toString("base64url") === s ? b : null;
}

/** 只收 https；本機開發例外。不收帳密、查詢參數、# */
export function relayURL(s: string): URL | null {
  const u = URL.parse(s.trim());
  if (!u || u.username || u.password || /[?#]/.test(s)) return null; // 後面是空的也不收
  return u.protocol === "https:" || (u.protocol === "http:" && ["127.0.0.1", "localhost"].includes(u.hostname)) ? u : null;
}

/** 連結裡的參數；不是邀請連結的樣子＝null。同一個名字出現兩次的不收：每個人看到的可能不一樣 */
function paramsOf(link: string): Params | null {
  const u = URL.parse(link), page = new URL(`${SITE}/join`);
  let q: string | undefined;
  if (u?.protocol === "aiim:" && u.host.toLowerCase() === "join") q = u.search.slice(1);
  else if (u?.origin === page.origin && u.pathname === page.pathname) q = u.hash.slice(1);
  if (!q) return null;
  const list = [...new URLSearchParams(q.replace(/\+/g, "%2B"))]; // Swift 那邊的 + 就是 +，不是空白
  return new Set(list.map(([k]) => k)).size === list.length ? Object.fromEntries(list) : null;
}

export function readParams(all: Params): Invite | null {
  const p = forAgent(all), relay = relayURL(p.relay ?? ""), host = key32(p.hf), ws = p.ws?.trim().toLowerCase() ?? "";
  // 原本那一席的也要齊全：少了、壞了的不是正常產生的連結
  if (p.v !== "4" || !validWs(ws) || !relay || !host || [all, p].some((x) => !isValidSeat(x.seat) || !validToken(x.token ?? "") || !key32(x.k)) || p.seat === "A" || (all.for === "ai" && all.seat === "A")) return null; // A 是主持人席：不會是給 AI 的，這個程式也只當成員
  // 兩席用同一把憑證、同一把密碼：不是正常產生的連結
  if (p.seat !== all.seat && (p.token === all.token || p.k === all.k)) return null;
  const forAI = p.for === "ai", owner = forAI && isValidSeat(p.owner) && p.owner !== p.seat ? p.owner : undefined; // 寫錯就當沒寫：只拿來寫名片
  return { ws, seat: p.seat!, token: p.token!, relay, secret: p.k!, hostFP: host.toString("hex"), forAI, owner, room: cleanText(p.room, 40), inviter: cleanText(p.by, 40) };
}

/** 貼進來的可以是一整段邀請訊息：找出裡面那個連結 */
export function parseInvite(text: string): Invite | null {
  for (const [link] of text.matchAll(/(?:https|aiim):\/\/\S+/gi)) {
    const p = paramsOf(link), found = p && readParams(p);
    if (found) return found;
  }
  return null;
}
/** 舊版 App 產生的連結：沒有密碼、沒有主持人的指紋，不能用 */
export const isOldLink = (text: string): boolean => parseInvite(text) === null && /[#?&]ws=/.test(text) && /[#?&]token=/.test(text) && !/[#?&]v=4(?:&|$)/m.test(text);
