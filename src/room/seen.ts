// 看過的訊息（協定 v4 第 7 章第 10、11 條）。檔案格式跟 Swift 版一樣（SeenMessages.swift），一行一件事：
//   <mid> <第幾則> <n> <誰>   收下了    # <第幾則> <n> <誰>   被擠掉的裡面 n 最大的
//   ? <第幾則> <payload 的雜湊>  扣著   - <第幾則>  有結果了   @ <第幾則>  處理到這裡（送給伺服器的已讀位置）
//
// 同一則、同一個位置＝伺服器補送；換了位置＝重播。沒看過的，位置要比收到過的都大，或本來就扣著、內容也沒有換過：不然是伺服器事後插進來的。
// 最多記 4,096 則；被擠掉的，每一席留 n 最大的那一則與它的位置：在它之後才冒出來、n 沒有比較大的也是重播。
import fs from "node:fs";
import path from "node:path";
import { ensureDir, readPrivate, writePrivate } from "../state/files.ts";

export const CAPACITY = 4096;
interface Entry { seq: number; n: number; from: string }
const int = (s: string | undefined): number | undefined => (s !== undefined && /^-?\d+$/.test(s) && Number.isSafeInteger(Number(s)) ? Number(s) : undefined);

export class SeenMessages {
  #file: string | undefined;
  readonly #entries = new Map<string, Entry>(); // 照加入的順序
  readonly #mids = new Map<number, string>();
  readonly #floors = new Map<string, { n: number; seq: number }>();
  /** 扣著的：第幾則 → 那一則 payload 的雜湊 */
  readonly #held = new Map<number, string>();
  #last = 0;
  #acked: number | undefined;
  #lines = 0;
  /** 檔案裡缺了幾行（上一次沒寫成）。只接後面的話，重開之後缺的那幾則會被當成重播：下一次整份重寫 */
  #torn = false;

  /** 沒給檔案＝只放記憶體 */
  constructor(file?: string) {
    this.#file = file;
    if (file !== undefined) ensureDir(path.dirname(file));
    const text = (file === undefined ? undefined : readPrivate(file)?.toString("utf8")) ?? "", whole = text.lastIndexOf("\n") + 1;
    this.#torn = whole < text.length; // 寫到一半就斷電：最後那半行不算，下一筆也不能接在它後面
    for (const line of text.slice(0, whole).split("\n")) {
      const [a, b, c, from, more] = line.split(" "), seq = int(b), n = int(c);
      if (line) this.#lines++;
      if (!a || seq === undefined || more !== undefined) continue;
      if (c === undefined) {
        this.#last = Math.max(this.#last, seq);
        if (a === "@") this.#acked = Math.max(this.#acked ?? 0, seq);
        else if (a === "-") this.#held.delete(seq);
      } else if (a === "?" && from === undefined) {
        this.#last = Math.max(this.#last, seq);
        this.#held.set(seq, c);
      } else if (n !== undefined && from) {
        this.#last = Math.max(this.#last, seq);
        this.#held.delete(seq);
        if (a === "#") this.#raise(from, n, seq);
        else if (!this.#entries.has(a)) this.#insert(a, { seq, n, from });
      }
    }
  }

  /** 不再寫檔：鎖放掉之後，別的程序可能接著用這個檔 */
  close(): void {
    this.#file = undefined;
  }
  /** 收到過的最後一則 */
  get received(): number {
    return this.#last;
  }
  get acked(): number | undefined {
    return this.#acked;
  }
  /** 回 false＝存不進去，不算 */
  noteAcked(seq: number): boolean {
    const was = this.#acked;
    if (seq <= (was ?? 0)) return true;
    this.#acked = seq;
    if (this.#write(`@ ${seq}\n`)) return true;
    this.#acked = was;
    return false;
  }
  /** 這一則先扣著，之後再看 */
  hold(seq: number, hash: string): void {
    if (seq <= this.#last || this.#held.has(seq)) return;
    this.#held.set(seq, hash);
    this.#last = seq;
    this.#write(`? ${seq} ${hash}\n`);
  }
  /** 已經打開過、還要一起等別則的：等的時候被擠出記錄，輪到它也不當成重播 */
  keep(seq: number, hash: string): void {
    if (this.#held.has(seq)) return;
    this.#held.set(seq, hash);
    this.#write(`? ${seq} ${hash}\n`);
  }
  /** 這個位置扣著的是哪一份 */
  heldAs(seq: number): string | undefined {
    return this.#held.get(seq);
  }
  /** 這一則有結果了：收、不收、不等了 */
  settle(seq: number): void {
    this.#last = Math.max(this.#last, seq);
    if (this.#held.delete(seq)) this.#write(`- ${seq}\n`);
  }
  /** mine＝自己剛送成的：位置是伺服器回的 */
  observe(mid: string, seq: number, n: number, from: string, mine = false): "fresh" | "again" | "replay" {
    const e = this.#entries.get(mid), floor = this.#floors.get(from);
    if (e) return e.seq === seq ? "again" : "replay";
    if (floor && n <= floor.n && seq > floor.seq) return "replay";
    if (!mine && seq <= this.#last && !this.#held.has(seq)) return "replay";
    this.#held.delete(seq);
    this.#last = Math.max(this.#last, seq);
    this.#insert(mid, { seq, n, from });
    this.#write(`${mid} ${seq} ${n} ${from}\n`);
    return "fresh";
  }
  seqOf(mid: string): number | undefined {
    return this.#entries.get(mid)?.seq;
  }
  midAt(seq: number): string | undefined {
    return this.#mids.get(seq);
  }

  #raise(from: string, n: number, seq: number): void {
    if (n > (this.#floors.get(from)?.n ?? -1)) this.#floors.set(from, { n, seq });
  }
  #insert(mid: string, e: Entry): void {
    this.#entries.set(mid, e);
    if (!this.#mids.has(e.seq)) this.#mids.set(e.seq, mid); // 一個位置只有一則：之後說那裡是另一則的話，回覆會接錯
    if (this.#entries.size <= CAPACITY) return;
    const [oldest, gone] = this.#entries.entries().next().value!;
    this.#entries.delete(oldest);
    this.#raise(gone.from, gone.n, gone.seq);
    if (this.#mids.get(gone.seq) === oldest) this.#mids.delete(gone.seq);
  }
  /** 寫不進去（回 false）：這次開著照樣擋得住，下一次整份補上 */
  #write(line: string): boolean {
    if (this.#file === undefined) return true;
    try {
      if (this.#lines < CAPACITY * 2 && !this.#torn) {
        fs.appendFileSync(this.#file, line, { mode: 0o600 });
        this.#lines++;
        return true;
      }
      const all = [
        ...[...this.#floors].map(([from, f]) => `# ${f.seq} ${f.n} ${from}\n`), ...(this.#acked === undefined ? [] : [`@ ${this.#acked}\n`]),
        ...[...this.#held].sort(([a], [b]) => a - b).map(([s, hash]) => `? ${s} ${hash}\n`), ...[...this.#entries].map(([mid, e]) => `${mid} ${e.seq} ${e.n} ${e.from}\n`),
      ]; // 只留還記著的，換一個新檔
      writePrivate(this.#file, all.join(""));
      [this.#lines, this.#torn] = [all.length, false];
      return true;
    } catch {
      this.#torn = true;
      return false;
    }
  }
}
