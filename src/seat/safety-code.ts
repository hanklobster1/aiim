// 安全碼（協定 v4 第 4 章）：指紋畫成 22 個圖案，兩個人用電話或當面唸得出來、對得起來。
const PICTURES = [...new Intl.Segmenter().segment(
  "🐶🐱🐭🐰🦊🐻🐼🐨🐯🦁🐮🐷🐸🐵🐔🐧🦆🦅🦉🦇🐺🐗🐴🦄🐝🐛🦋🐢🐙🦑🦀🐡🍎🍊🍋🍉🍇🍓🍑🥝🍅🥑🌽🥕🍄🌰🍞🧀☕️🍵🍺⚽️🏀🎸🎹🎨🚗✈️🚀⚓️🔑💡📎⏰️",
)].map((x) => x.segment);

/** 指紋（64 個 hex）的前 16 bytes 後面補一個 0，每 6 bit 一個圖案；4 個一組。隔法跟 App 一樣，並排看才對得起來 */
export function safetyCode(fingerprint: string): string {
  const bits = [...Buffer.from(`${fingerprint.slice(0, 32)}00`, "hex")].map((b) => b.toString(2).padStart(8, "0")).join("");
  const pictures = Array.from({ length: 22 }, (_, i) => PICTURES[parseInt(bits.slice(i * 6, i * 6 + 6), 2)]!);
  return Array.from({ length: 6 }, (_, i) => pictures.slice(i * 4, i * 4 + 4).join(" ")).join("  ");
}
