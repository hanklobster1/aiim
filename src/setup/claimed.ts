// 領過的一次性代碼。伺服器那邊領一次就沒了；這台把收到的密文留到加入為止，看完先關掉、打錯幾個字的人，再貼同一行還打得開。
// 單看這些檔沒有用：打開要代碼裡那 26 個字，那只有貼的人有。加入好了就換成記「加入了哪一席」。
import fs from "node:fs";
import path from "node:path";
import { parseObject, str, whole } from "../bytes.ts";
import { ensureDir, readPrivate, writePrivate } from "../state/files.ts";

const DAY = 86_400_000;
/** d＝密文；seat＝已經加入了，席位資料夾的名字 */
export interface Claimed { at: number; d?: string; seat?: string }

const folder = (root: string): string => path.join(root, "claimed-codes");
export function claimed(root: string, id: string): Claimed | undefined {
  try {
    const o = parseObject(readPrivate(path.join(folder(root), `${id}.json`))?.toString("utf8") ?? ""), at = whole(o?.at), d = str(o?.d), seat = str(o?.seat);
    return at === undefined || (d === undefined && !/^[\w-]+$/.test(seat ?? "")) ? undefined : { at, d, seat };
  } catch {
    return undefined;
  }
}
/** 寫不進去就算了：只是不能再貼一次同一行 */
export function keepClaimed(root: string, id: string, c: Claimed): void {
  try {
    ensureDir(folder(root));
    writePrivate(path.join(folder(root), `${id}.json`), `${JSON.stringify(c)}\n`);
  } catch { /* 同上 */ }
}
/** 還沒加入的留一天；加入過的，那一席的資料夾不在了就清 */
export function sweepClaimed(root: string, now = Date.now()): void {
  try {
    for (const f of fs.readdirSync(folder(root))) {
      const c = f.endsWith(".json") ? claimed(root, f.slice(0, -5)) : { at: now };
      if (!c || (c.seat !== undefined ? !fs.existsSync(path.join(root, "agent-seats", c.seat)) : Math.abs(now - c.at) > DAY)) fs.rmSync(path.join(folder(root), f), { force: true });
    }
  } catch { /* 還沒有這個資料夾 */ }
}
