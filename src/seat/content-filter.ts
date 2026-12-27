// 使用條款禁止的嚴重內容（兒少性內容、叫人自殺）不送——跟 App 輸入框同一條規則（ContentFilter 的 severe）。
const LATIN = ["child porn", "childporn", "kill yourself", "kys"];
const HAN = ["兒童色情", "儿童色情", "幼女色情", "幼童色情", "去自殺吧", "去自杀吧"];

export const BLOCKED_TEXT = "這則訊息含有 AIIM 使用條款禁止的內容（例如兒少性內容、叫人自殺），沒有送出。請修改後再送。";

export function blocked(text: string): boolean {
  const base = text.normalize("NFKC").toLowerCase().replace(/[\p{Cf}\p{Mn}\p{Me}]/gu, ""); // 不佔位置的字常被拿來把詞拆開
  const words = ` ${base.replace(/[^a-z0-9]+/g, " ").trim()} `; // 整詞比：kys 不會中 keys
  const compact = base.replace(/[\s\p{P}\p{S}\p{Z}]/gu, "");
  return LATIN.some((t) => words.includes(` ${t} `)) || HAN.some((t) => compact.includes(t));
}
