// 給電腦用的一次性代碼（協定 v4 第 9 章）。邀請頁（瀏覽器）、App、這個程式同一個格式：只用 WebCrypto，不引用別的檔，可以整份搬去用。
//
//   代碼＝A ‖ 編號(8) ‖ r(26)，五個一組用 - 隔開。伺服器只有編號與密文；r 只在代碼裡。
//   密文＝nonce(12) ‖ AES-256-GCM(內容)，鑰匙＝HKDF-SHA384(鹽 "AIIM-v4/handoff", 材料 r 的 26 個字, info 空, 32)
//   內容＝跟邀請連結同一組參數的 JSON，值都是字串，只放那一席的；多一個可以省略的 owner：主人坐哪一席

/** 沒有 I、L、O、U：唸出來、抄下來不會弄錯 */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export type Params = Record<string, string>;

const utf8 = new TextEncoder();
const toB64 = (b: Uint8Array): string => btoa(String.fromCharCode(...b));
const fromB64 = (s: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function keyFor(r: string) {
  const material = await crypto.subtle.importKey("raw", utf8.encode(r), "HKDF", false, ["deriveKey"]);
  const how = { name: "HKDF", hash: "SHA-384", salt: utf8.encode("AIIM-v4/handoff"), info: new Uint8Array() };
  return crypto.subtle.deriveKey(how, material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

/** random：38 bytes（前 26 個決定 r，後 12 個是 nonce）；平常不用給 */
export async function seal(params: Params, random: Uint8Array = crypto.getRandomValues(new Uint8Array(38))): Promise<{ r: string; d: string }> {
  const r = Array.from(random.subarray(0, 26), (b) => ALPHABET[b & 31]).join(""), nonce = random.slice(26, 38);
  const box = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, await keyFor(r), utf8.encode(JSON.stringify(params)));
  return { r, d: toB64(new Uint8Array([...nonce, ...new Uint8Array(box)])) };
}
/** 解不開（代碼不對、被換過）、內容不是一組字串＝null */
export async function open(d: string, r: string): Promise<Params | null> {
  try {
    const b = fromB64(d);
    if (toB64(b) !== d) return null; // 只收一種寫法
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b.slice(0, 12) }, await keyFor(r), b.slice(12));
    const o: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plain));
    return typeof o === "object" && o !== null && !Array.isArray(o) && Object.values(o).every((v) => typeof v === "string") ? (o as Params) : null;
  } catch {
    return null;
  }
}

export const formatCode = (id: string, r: string): string => `A${id}${r}`.match(/.{5}/g)!.join("-");
/** 貼進來的可以有空白、小寫、少了 -；抄錯成 I、L、O 的當成 1、1、0 */
export function readCode(text: string): { id: string; r: string } | null {
  const s = text.replace(/[\s-]/g, "").toUpperCase().replace(/[IL]/g, "1").replace(/O/g, "0");
  return s.length === 35 && s[0] === "A" && [...s].every((c) => ALPHABET.includes(c)) ? { id: s.slice(1, 9), r: s.slice(9) } : null;
}

/** 邀請連結的參數 → 代碼裡要放的那一席。連結附了 AI 席位就只放那一席：真人那一席的密碼不進指令紀錄。少了一欄的照樣是它：不能改用真人那一席，會把他的位子佔走 */
export function forAgent(link: Params): Params {
  const { v, ws, relay, hf, room, by, seat, token, k, ai, ait, aik } = link as { [key: string]: string };
  const own = ai || ait || aik ? { seat: ai, token: ait, k: aik, for: "ai", owner: seat } : { seat, token, k, for: link.for, owner: link.owner };
  return Object.fromEntries(Object.entries({ v, ws, relay, hf, ...own, room, by }).filter(([, x]) => x)) as Params;
}

/** 加密、交給伺服器、組出代碼。30 分鐘內有效，只能用一次 */
export async function createCode(link: Params): Promise<{ code: string; expiresAt: number }> {
  const params = forAgent(link), { r, d } = await seal(params);
  const res = await fetch(`${params.relay!.replace(/\/+$/, "")}/v1/handoff`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ d }) });
  if (!res.ok) throw new Error(`伺服器沒有收下（${res.status}）`);
  const { id, expiresAt } = (await res.json()) as { id: string; expiresAt: number };
  return { code: formatCode(id, r), expiresAt };
}
