// 協定 v4 第 1 章的 JSON：只收每一種語言讀起來都一樣的寫法，一點不合就整份不收（undefined）。
// JSON.parse 不能直接用：重複的鍵它取最後一個、落單的代理字元與 1.0 它都收，Swift 不是這樣。
export type Value = null | boolean | number | string | Value[] | Fields;
export type Fields = { [key: string]: Value | undefined };

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }); // BOM 留在字串裡，不是空白，下面就擋掉
const TOKEN = /[ \t\r\n]*(?:([{}[\],:])|("[^"\\\x00-\x1f]*(?:\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})[^"\\\x00-\x1f]*)*")|(0|[1-9][0-9]*)|(true|false|null))/y;
const KEY = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_DEPTH = 16;

export function parseStrict(bytes: Uint8Array): Value | undefined {
  try {
    return parse(utf8.decode(bytes));
  } catch {
    return undefined;
  }
}

function parse(text: string): Value {
  let at = 0;
  const bad = (): never => {
    throw new SyntaxError(`strict JSON：第 ${at} 個字`);
  };
  const next = (): RegExpExecArray => {
    TOKEN.lastIndex = at;
    const t = TOKEN.exec(text) ?? bad();
    at = TOKEN.lastIndex;
    return t;
  };
  const value = ([, mark, string, number, word]: RegExpExecArray, depth: number): Value => {
    if (string !== undefined) {
      const s = JSON.parse(string) as string;
      return s.isWellFormed() ? s : bad();
    }
    if (number !== undefined) return Number.isSafeInteger(Number(number)) ? Number(number) : bad();
    if (word !== undefined) return word === "null" ? null : word === "true";
    if ((mark !== "{" && mark !== "[") || depth > MAX_DEPTH) return bad();
    const object = mark === "{", close = object ? "}" : "]";
    const fields = Object.create(null) as Fields, items: Value[] = [];
    for (let t = next(), first = true; ; t = next(), first = false) {
      if (first && t[1] === close) break;
      if (object) {
        const key = value(t, depth + 1);
        if (typeof key !== "string" || !KEY.test(key) || key in fields || next()[1] !== ":") return bad();
        fields[key] = value(next(), depth + 1);
      } else items.push(value(t, depth + 1));
      const sep = next()[1];
      if (sep === close) break;
      if (sep !== ",") return bad();
    }
    return object ? fields : items;
  };
  const v = value(next(), 1);
  return /^[ \t\r\n]*$/.test(text.slice(at)) ? v : bad();
}

export const fields = (v: Value | undefined): Fields | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? v : undefined);
