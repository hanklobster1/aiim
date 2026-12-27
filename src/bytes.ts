// 位元組、base64、雜湊、讀 JSON。
import { createHash } from "node:crypto";

export const b64 = (b: Uint8Array): string => Buffer.from(b).toString("base64");
export const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");
export const sha256 = (...parts: (Uint8Array | string)[]): Buffer => {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
};

/** 伺服器給的整數：0…2^53−1 以外的當成沒有 */
export const whole = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined);

export type Json = Record<string, unknown>;
export function parseObject(text: string): Json | null {
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : null;
  } catch {
    return null;
  }
}
export const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
/** 伺服器給的代碼（錯誤碼之類的）。別的字不收：會印在終端機上，控制碼可以清畫面、印出假的指示 */
export const word = (v: unknown): string | undefined => (typeof v === "string" && /^[a-z0-9_]{1,64}$/.test(v) ? v : undefined);
