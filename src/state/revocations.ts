// 撤銷清單（協定 v4 第 10 章）：身分作廢之後，收名單、收訊息都要先查它。伺服器只是轉交，每一筆自己驗；只增不減。
// 檔案格式跟 App 一樣。App 的 agent 席靠 App 去同步；這裡沒有 App，席位自己同步。
import fs from "node:fs";
import path from "node:path";
import { parseObject, whole, type Json } from "../bytes.ts";
import { readRevoke, type Wire } from "../room/objects.ts";
import { RELAY } from "../site.ts";
import { ensureDir, readPrivate, writePrivate } from "./files.ts";

/** 自己做一把身分、自己撤銷很容易，不能讓一台伺服器塞滿這台：一般的一輩子最多記這麼多，超過的不採用。官方的一天照比例補滿一次——營運者清掉垃圾之後，真的那一筆還要收得到 */
const PAGE = 100, PER_RELAY = 10_000, REFILL = 86_400;
/** at：伺服器收到的時間，一直往上；now：下次從這裡接著拉 */
export interface RevocationPage { entries: { at: number | undefined; r: Wire }[]; now: number; more: boolean }

/** 這一頁能不能拿來推進游標：空的一頁要回原來的位置，有東西的要剛好是最後一筆。不然一台伺服器回一個很遠的未來，之後就永遠拉不到了 */
function nextCursor(p: RevocationPage, since: number): number | undefined {
  const last = Math.max(...p.entries.map((e) => e.at ?? NaN)); // 有一筆沒寫就不算數
  return p.now === (p.entries.length === 0 ? since : last) ? Math.max(since, p.now) : undefined;
}

/** 讀、合併、寫要一口氣做完：Mac 上 App 也寫這個檔，用的是同一把鎖。別的系統上兩席剛好撞在一起，被蓋掉的那幾筆連位置也沒往前，下次會再拿 */
function locked(file: string, f: () => void): void {
  if (process.platform !== "darwin") return f();
  ensureDir(path.dirname(file));
  const fd = fs.openSync(`${file}.lock`, fs.constants.O_RDWR | fs.constants.O_CREAT | 0x20, 0o600); // O_EXLOCK：等到拿得到
  try { f(); } finally { fs.closeSync(fd); }
}

export class Revocations {
  readonly #file: string;
  readonly #relay: string;
  readonly #revoked = new Set<string>();
  /** 額度用完的那幾筆：這次開著照樣算作廢，先不存 */
  readonly #unsaved = new Set<string>();
  #data: Json = {};

  constructor(root: string, relay: URL) {
    this.#file = path.join(root, "revocations.json");
    this.#relay = relay.origin + relay.pathname.replace(/\/+$/, "");
    this.#read();
  }
  has(fp: string): boolean {
    return this.#revoked.has(fp) || this.#unsaved.has(fp);
  }
  /** 從上次的位置往後拉。拉不到就算了，下一次連上再拉 */
  async sync(fetchPage: (since: number) => Promise<RevocationPage>, now = Date.now()): Promise<void> {
    for (let i = 0, more = true; i < 100 && more; i++) {
      this.#read(); // 同一台的別席可能更新過
      const since = this.#cursors[this.#relay] ?? 0, page = await fetchPage(since);
      if (page.entries.length > PAGE) return; // 伺服器不照協定：整頁不採用，也不白算那些簽章
      locked(this.#file, () => { more = this.#take(page, since, now); });
    }
  }
  /** 回還有沒有下一頁 */
  #take(page: RevocationPage, since: number, now: number): boolean {
    this.#read(); // 等的時候別席又寫了：接在它後面寫，不蓋掉
    const fresh = [...new Set(page.entries.map((e) => readRevoke(e.r)).filter((fp) => fp !== undefined && !this.#revoked.has(fp)) as string[])];
    const { room, left } = this.#allowance(now / 1000, [...this.#unsaved].filter((fp) => !fresh.includes(fp)).length), kept = fresh.slice(0, room), over = fresh.slice(room);
    if (this.#relay === RELAY) for (const fp of over) if (this.#unsaved.size < PER_RELAY) this.#unsaved.add(fp);
    const next = over.length === 0 ? nextCursor(page, since) : undefined, at = this.#cursors[this.#relay] ?? 0;
    if (kept.length > 0 || (next ?? at) > at) {
      const data = { ...this.#data, v: 1, revoked: [...new Set([...this.#revoked, ...kept])].sort(), cursors: { ...this.#cursors, ...(next !== undefined && { [this.#relay]: Math.max(at, next) }) }, ...left(kept.length) };
      for (const fp of kept) this.#unsaved.add(fp); // 存不下的，這次開著照樣算作廢；下次再算一次額度
      writePrivate(this.#file, JSON.stringify(data));
      this.#data = data;
      for (const fp of kept) this.#revoked.add(fp), this.#unsaved.delete(fp);
    }
    return page.more && (next ?? since) > since;
  }
  /** 這一次還收得下幾筆（waiting＝已經算作廢、還沒存下的）；收了 n 筆之後檔案裡要記什麼（跟 App 同樣的欄位） */
  #allowance(now: number, waiting: number): { room: number; left: (n: number) => Json } {
    const relay = this.#relay, counts = (this.#data.counts ?? {}) as Record<string, number>, budgets = (this.#data.budgets ?? {}) as Record<string, { tokens: number; at: number }>, had = counts[relay] ?? 0;
    if (relay !== RELAY) return { room: Math.max(0, PER_RELAY - had - waiting), left: (n) => ({ counts: { ...counts, [relay]: had + n } }) };
    const was = budgets[relay] ?? { tokens: PER_RELAY, at: now }, tokens = Math.min(PER_RELAY, was.tokens + (Math.max(0, now - was.at) * PER_RELAY) / REFILL);
    return { room: Math.floor(tokens), left: (n) => ({ budgets: { ...budgets, [relay]: { tokens: tokens - n, at: now } } }) };
  }
  get #cursors(): Record<string, number> {
    return (this.#data.cursors ?? {}) as Record<string, number>;
  }
  #read(): void {
    try {
      const o = parseObject(readPrivate(this.#file)?.toString("utf8") ?? "{}");
      if (o) this.#data = { ...o, cursors: Object.fromEntries(Object.entries((o.cursors ?? {}) as Json).filter(([, v]) => whole(v) !== undefined)) };
    } catch { /* 讀不到：這次只靠記憶體裡的 */ }
    for (const fp of Array.isArray(this.#data.revoked) ? this.#data.revoked : []) if (typeof fp === "string") this.#revoked.add(fp);
  }
}
