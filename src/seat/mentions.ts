// @ 到誰。收端一律從文字重新解析；規則跟 Swift 的 MentionParser、Hermes 橋的 _parse_mentions 同一份，共用測試向量。
import { GLUE, trim } from "./text.ts";

export type NameMap = ReadonlyMap<string, string>;

const RESERVED = new Set(["all", "全員", "everyone"]);
/** 跟前一個字黏成同一個字的記號 */
const GLUED = new RegExp(`^(?:${GLUE}|\\u200d)`, "u");
/** 接在名字後面就不是這個名字：ASCII 英數、底線（名字還沒完），或黏上去的記號 */
const CONTINUES = new RegExp(`${GLUED.source}|^[A-Za-z0-9_](?!${GLUE}|\\u200d)`, "u");

/** 名字 → 席位，只收沒有歧義的：兩席同名、名字等於席位代號或保留字、前後有空白的都不收 */
export function nameMap(names: ReadonlyMap<string, string>, seats: readonly string[]): Map<string, string> {
  const here = [...names].filter(([seat]) => seats.includes(seat)).map(([seat, name]) => [seat, name.normalize("NFC")] as const);
  const codes = new Set(seats.map((s) => s.toUpperCase()));
  const out = new Map<string, string>();
  for (const [seat, name] of here) {
    if (name === "" || trim(name) !== name || here.filter(([, n]) => n === name).length > 1) continue;
    if (!codes.has(name.toUpperCase()) && !RESERVED.has(name.toLowerCase())) out.set(name, seat);
  }
  return out;
}

export function parseMentions(raw: string, members: readonly string[], names: NameMap = new Map()): string[] {
  const text = raw.normalize("NFC");
  const candidates: { token: string; target: string; fold: boolean }[] = [
    { token: "all", target: "all", fold: true }, { token: "everyone", target: "all", fold: true }, { token: "全員", target: "all", fold: false },
    ...members.filter((m) => m !== "").map((m) => ({ token: m, target: m, fold: false })),
    ...[...names].filter(([n, seat]) => n !== "" && members.includes(seat)).map(([n, seat]) => ({ token: n.normalize("NFC"), target: seat, fold: true })),
  ];
  const hit = new Set<string>();
  for (let at = text.indexOf("@"); at >= 0; at = text.indexOf("@", at + 1)) {
    if (GLUED.test(text.slice(at + 1, at + 3)) || looksLikeEmail(text, at)) continue; // 黏了記號的 @ 不是 @
    let best = 0, targets = new Set<string>();
    for (const c of candidates) {
      const got = text.substr(at + 1, c.token.length);
      if (c.fold ? got.toLowerCase() !== c.token.toLowerCase() : got !== c.token) continue;
      if (CONTINUES.test(text.slice(at + 1 + c.token.length, at + 5 + c.token.length))) continue;
      const length = [...c.token].length;
      if (length > best) best = length, targets = new Set([c.target]);
      else if (length === best) targets.add(c.target);
    }
    if (targets.size === 1) hit.add([...targets][0]!); // 同長卻指向不同席＝有歧義，不算
  }
  return [...(hit.has("all") ? ["all"] : []), ...members.filter((m, i) => hit.has(m) && members.indexOf(m) === i)];
}

/** @ 前面緊接一段帳號字元（a.b@…）＝email；但那段前面又是 @（「@B@C」）就不是 */
function looksLikeEmail(text: string, at: number): boolean {
  let i = at;
  while (i > 0 && /[A-Za-z0-9._-]/.test(text[i - 1]!)) i--;
  return i < at && text[i - 1] !== "@";
}
