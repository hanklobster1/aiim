// 記帳用的寬鬆點名判斷（maybeForMe）：模型不照嚴格的點名規則讀字，「@c」「＠C」「x@C」看起來一樣是在叫本席。
// 外掛據此決定「帶著這則外人訊息的那一輪，給不給主人的工具」。只會讓它更保守，不影響觸發。規則照 LooseMention.swift。
import { stripInvisible } from "./text.ts";

const EVERYONE = ["all", "everyone", "全員"];
const SPACE_FILLER = /[\u115f\u1160\u2800\u3164\uffa0]/gu; // 有的字型畫成一格空白，有的畫成看不到：兩種讀法各判一次
const MARK = /^\p{M}$/u;
const OVERLAY = /^[\p{Mn}\p{Me}]$/u;

/** 折成比對用的樣子：NFKC、拿掉看不到的字、拉丁字母拆成基底＋記號、小寫 */
function fold(s: string, filler: string): string[] {
  const skeleton = stripInvisible(s).replace(SPACE_FILLER, filler).normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "");
  const latin = [...skeleton].map((c) => {
    if (c < "\u0080") return c;
    const parts = c.normalize("NFD");
    return /^\p{Script=Latin}/u.test(parts) ? parts : c;
  });
  return [...latin.join("").toLowerCase()];
}
const startsWith = (s: string[], t: string[]): boolean => t.every((c, i) => s[i] === c);
const skip = (s: string[], from: number, re: RegExp): number => { let i = from; while (i < s.length && re.test(s[i]!)) i++; return i; };
const alnum = (c: string | undefined): boolean => c !== undefined && /^[a-z0-9]$/i.test(c);
const word = (c: string | undefined): boolean => alnum(c) || c === "_";

export interface Addressee { seat: string; name?: string; others: string[] }

export function addressesLoosely(text: string, a: Addressee): boolean {
  return check(text, a, " ") || ([text, a.name ?? "", ...a.others].some((s) => s.search(SPACE_FILLER) >= 0) && check(text, a, ""));
}

function check(text: string, a: Addressee, filler: string): boolean {
  const s = fold(text, filler);
  if (!s.includes("@")) return false;
  const tokens = (names: string[]): string[][] => names.map((n) => [...fold(n, filler).join("").trim()]).filter((t) => t.length > 0);
  const codes = tokens([a.seat, ...EVERYONE]);
  const names = tokens([a.name ?? ""]).filter((n) => !codes.some((c) => c.join("") === n.join("")));
  const others = tokens(a.others);
  for (let i = s.indexOf("@"); i >= 0; i = s.indexOf("@", i + 1)) {
    const rest = s.slice(skip(s, i + 1, /^[\s\p{M}]$/u));
    // 代號（C、all）後面緊接英數字不算：@Cplease 跟別人貼的 @classmethod 在字面上分不出來。名字不要求詞界
    const own = [...codes.filter((t) => startsWith(rest, t) && !alnum(rest[skip(rest, t.length, OVERLAY)])), ...names.filter((t) => startsWith(rest, t))];
    if (own.length === 0) continue;
    const len = Math.max(...own.map((t) => t.length));
    const continues = (n: number): boolean => word(rest[skip(rest, n, MARK)]);
    if (continues(len) && others.some((t) => t.length > len && startsWith(rest, t) && !continues(t.length))) continue; // 完整對上別席：明確在叫別人
    return true;
  }
  return false;
}
