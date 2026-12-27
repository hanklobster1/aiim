// 長訊息切段（對照 MessageChunker.swift）：每段 24,000 bytes 以內、最多 4 段；切在換行、其次句號、其次字的邊界。
import { bytes, graphemes } from "./text.ts";

export const MAX_BYTES = 24_000;
export const MAX_PARTS = 4;
const NOTICE = "…（內容過長，已截斷）";
const PREFIX = 8; // 「(4/4) 」
const LOOKBACK = 2_000;

export function chunk(text: string): string[] {
  if (bytes(text) <= MAX_BYTES) return [text];
  const budget = MAX_BYTES - PREFIX;
  const pieces: string[] = [];
  let rest = graphemes(text);
  while (rest.length > 0 && pieces.length <= MAX_PARTS) {
    const cut = cutIndex(rest, budget);
    pieces.push(rest.slice(0, cut).join(""));
    rest = rest.slice(cut);
  }
  if (pieces.length > MAX_PARTS) {
    pieces.length = MAX_PARTS;
    let last = graphemes(pieces[MAX_PARTS - 1]!);
    while (bytes(last.join("")) > budget - bytes(NOTICE)) last = last.slice(0, -1);
    pieces[MAX_PARTS - 1] = last.join("") + NOTICE;
  }
  return pieces.map((p, i) => `(${i + 1}/${pieces.length}) ${p}`);
}

function cutIndex(g: string[], budget: number): number {
  let used = 0, hard = 0;
  while (hard < g.length && used + bytes(g[hard]!) <= budget) used += bytes(g[hard++]!);
  if (hard === g.length) return hard;
  if (hard === 0) return 1; // 一個字就放不下：至少前進一個
  let sentence: number | undefined;
  for (let i = hard, seen = 0; i > 0 && seen < LOOKBACK; i--) {
    const ch = g[i - 1]!;
    if (ch === "\n") return i;
    if (sentence === undefined && "。！？.".includes(ch)) sentence = i;
    seen += bytes(ch);
  }
  return sentence ?? hard;
}
