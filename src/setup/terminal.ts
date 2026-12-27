// 在終端機問人。沒有終端機（自動化、管線）就不問。
import { createInterface, type ReadLineOptions } from "node:readline/promises";

export const canAsk = (): boolean => process.stdin.isTTY === true && process.stdout.isTTY === true;
/** undefined＝按了 Ctrl+C、Ctrl+D：不要了 */
export async function question(text: string, io: ReadLineOptions = { input: process.stdin, output: process.stdout }): Promise<string | undefined> {
  const r = createInterface(io);
  try {
    return (await r.question(text)).trim();
  } catch (e) {
    if ((e as Error).name !== "AbortError") throw e;
    io.output?.write("\n");
    return undefined;
  } finally {
    r.close();
  }
}
/** 要不要。只有 Enter 與說好的算要；看不懂的再問一次，他說的可能是不要 */
export async function agree(text: string, io?: ReadLineOptions): Promise<boolean> {
  for (;;) {
    const typed = await question(text, io), a = typed?.normalize("NFKC").replace(/[。.!]+$/, "") ?? "";
    if (typed === undefined || /^(n|no|nope|不|不要|不用|不好|不行|否|取消|算了|q|quit|exit|cancel)$/i.test(a)) return false;
    if (typed === "" || /^(y|yes|ok|好|好的|要|是|可以|加入)$/i.test(a)) return true;
  }
}
/** 編號讓他選一個；直接按 Enter＝第一個。undefined＝不選了 */
export async function choose<T>(items: readonly T[], label: (x: T) => string, prompt: string): Promise<T | undefined> {
  items.forEach((x, i) => console.log(`  ${i + 1}  ${label(x)}`));
  for (;;) {
    const n = await question(`${prompt}（1–${items.length}，直接按 Enter＝1）：`);
    if (n === undefined) return undefined;
    const x = /^\d*$/.test(n) ? items[Number(n || 1) - 1] : undefined;
    if (x !== undefined) return x;
  }
}
