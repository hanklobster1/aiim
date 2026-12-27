// 別人給的字：清洗、跳脫、截短。規則跟 Swift 版逐條一樣（SeatTranscript、SeatCard.cleanText、DisplayNameSanitizer、AgentOutputSanitizer）。

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/** 畫面上的一個字一個字（Swift 的 Character） */
export const graphemes = (s: string): string[] => Array.from(segmenter.segment(s), (x) => x.segment);
export const bytes = (s: string): number => Buffer.byteLength(s);

/** 會跟前一個字黏成同一個字的：前一個字就不再是原本那個字（換行、> 後面疊一個，Foundation 找不到它） */
export const GLUE = "[\\p{M}\\p{Emoji_Modifier}\\u{e0020}-\\u{e007f}]";
/** Foundation 的 whitespacesAndNewlines：跟 JS 的 trim 差在有 U+0085、U+200B，沒有 U+FEFF */
export const trim = (s: string): string => s.replace(/^[\t-\r \u0085\u00a0\u1680\u2000-\u200b\u2028\u2029\u202f\u205f\u3000]+|[\t-\r \u0085\u00a0\u1680\u2000-\u200b\u2028\u2029\u202f\u205f\u3000]+$/g, "");

/** 看不見的字（協定 v4 第 19 章那幾個）：畫面上看不到，模型卻讀得到 */
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\u{e0000}-\u{e007f}]/gu;

/** 拿掉隱形與控制字元，留 \n \t，\r 換成 \n——模型在框裡看到的就是這個樣子，算 mentions 也用它 */
export const stripInvisible = (s: string): string => s.replace(INVISIBLE, (c) => (c === "\n" || c === "\t" ? c : c === "\r" ? "\n" : ""));

/** XML 跳脫；經 NFKC 會變成 < > & " 的全形與小型字一起處理 */
const ENTITY: Record<string, string> = { "&": "&amp;", "\uff06": "&amp;", "\ufe60": "&amp;", "<": "&lt;", "\uff1c": "&lt;", "\ufe64": "&lt;", ">": "&gt;", "\uff1e": "&gt;", "\ufe65": "&gt;", '"': "&quot;", "\uff02": "&quot;" };
const SPECIAL = new RegExp(`[${Object.keys(ENTITY).join("")}]`, "g");
export const escapeXML = (s: string): string => stripInvisible(s).replace(SPECIAL, (c) => ENTITY[c]!);
/** 這個字跳脫之後最多佔幾個字（看不見的會拿掉，照樣算一個） */
export const escapedCount = (g: string): number => (g.match(SPECIAL) ?? []).reduce((n, c) => n + ENTITY[c]!.length - 1, 1);

/** 內容的頭尾不能跟標籤黏成同一個字（組合字元開頭時 `>` 會變成 `≯`）：黏住就補一個虛線圈 */
export function fenced(content: string, left: string, right: string): string {
  if (content === "") return content;
  const l = left.at(-1)!, r = right[0]!;
  const gluedLeft = graphemes(l + content.slice(0, 64))[0] !== l;
  const gluedRight = graphemes(content.slice(-64) + r).at(-1) !== r;
  return (gluedLeft ? "\u25cc" : "") + content + (gluedRight ? "\u25cc" : "");
}

/** 單一欄位（主人、模型名）：去隱形字元、去頭尾空白、截 max 個字（一個字可以疊上萬個組合符號，另外擋 bytes） */
export function cleanText(s: string | undefined, max: number): string | undefined {
  if (s === undefined) return undefined;
  let cut = graphemes(trim(s.replace(INVISIBLE, ""))).slice(0, max);
  while (bytes(cut.join("")) > max * 4) cut = cut.slice(0, -1);
  return cut.join("") || undefined;
}
const BREAK = new RegExp(`[\\n\\t\\r](?!${GLUE})`, "gu");
/** 散文裡的名字：先攤成一行再清洗 */
export const oneLine = (s: string | undefined, max: number): string | undefined => cleanText(s?.replace(BREAK, " "), max);

/** 顯示名：再拿掉所有格式字元與看起來是空白的填充字；最多 32 字、96 bytes。清完是空的＝沒有名字 */
export function displayName(raw: string): string | undefined {
  let out = "", n = 0;
  for (const g of graphemes(trim(raw.replace(INVISIBLE, "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u034f\u115f\u1160\u17b4\u17b5\u2800\u3164\uffa0]/gu, "")))) {
    if (n >= 32 || bytes(out + g) > 96) break;
    out += g;
    n++;
  }
  return trim(out) || undefined;
}

export const safeSeat = (s: string): string => (/^[A-Za-z0-9_-]{1,32}$/.test(s) ? s : "invalid");

/** 外部 agent 吐出來的字，貼進房間前：刪推理區塊；空白、NO_REPLY＝不發言（回 null） */
export function cleanOutput(raw: string): string | null {
  let s = raw;
  for (const tag of ["think", "thinking"]) {
    const open = `<${tag}>(?!${GLUE})`, close = `</${tag}>(?!${GLUE})`;
    const lastClose = [...s.matchAll(new RegExp(close, "giu"))].at(-1);
    if (lastClose && !new RegExp(open, "iu").test(s.slice(0, lastClose.index))) s = s.slice(lastClose.index + lastClose[0].length); // 只有結尾
    s = s.replace(new RegExp(`${open}[\\s\\S]*?(?:${close}|$)`, "giu"), ""); // 成對的，與沒閉合的開頭
  }
  s = trim(s);
  const first = s.split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/).find((l) => trim(l) !== "");
  if (first === undefined || graphemes(first.replace(/^[*_~`"'「」『』（）()[\]【】<> \t]+/, "")).slice(0, 8).join("").toUpperCase() === "NO_REPLY") return null;
  return s;
}
