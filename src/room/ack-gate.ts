// 已讀游標的閘（對照 AckGate.swift）。伺服器的游標決定重連從哪裡補課：一旦越過一則還沒解開、或還沒交代完的訊息，那則就再也拿不回來。
// 所以不管哪條路要推進，都夾到「最低的洞、最低的保留」前面。

const minOf = (s: ReadonlySet<number>): number => {
  let m = Infinity;
  for (const v of s) if (v < m) m = v;
  return m;
};

export class AckGate {
  #requested = 0;
  /** 收到、還沒解開的密文 */
  readonly #holes = new Set<number>();
  /** 交出去了、呼叫端還沒確認的訊息 */
  #holds = new Set<number>();
  /** 晚到的保留：補回來的時候，後面的已經確認過了 */
  readonly #lateHolds = new Set<number>();
  /** 重播回來照樣要保留的（呼叫端落地的未確認晚到） */
  #keep: Set<number>;
  #releasedThrough: number;
  #maxHeld = 0;
  /** 開著：晚到的只有逐則確認才放（自動已讀的席）；關著：累計確認到它就放（外掛） */
  readonly #exactLate: boolean;
  readonly #exactlyReleased = new Set<number>();

  constructor(o: { exactLate?: boolean; releasedThrough?: number; keep?: Iterable<number> } = {}) {
    this.#exactLate = o.exactLate ?? false;
    this.#releasedThrough = o.releasedThrough ?? 0;
    this.#keep = new Set(o.keep);
  }
  /** 能送給伺服器的游標 */
  get target(): number {
    return Math.min(this.#requested, minOf(this.#holes) - 1, minOf(this.#holds) - 1);
  }
  /** 還沒處理完的，已處理位置要越過時得先記成「還沒確認」：還沒解開的洞，加上晚到的保留。只收累計確認的，交出去、還沒確認的都算——呼叫端看過的由它自己扣掉 */
  get pending(): number[] {
    return [...new Set([...this.#holes, ...(this.#exactLate ? this.#lateHolds : this.#holds)])].sort((a, b) => a - b);
  }
  request(seq: number): void {
    this.#requested = Math.max(this.#requested, seq);
  }
  addHole(seq: number): void {
    this.#holes.add(seq);
  }
  resolveHole(seq: number): void {
    this.#holes.delete(seq);
  }
  hold(seq: number): void {
    if (this.#exactlyReleased.has(seq)) return;
    const kept = this.#keep.has(seq);
    // 還在洞裡的＝剛補回來的：呼叫端沒看過它，之前的累計確認不算數
    if (seq <= this.#releasedThrough && !this.#holes.has(seq) && !kept) return;
    if (seq <= this.#releasedThrough || seq < this.#maxHeld || kept) this.#lateHolds.add(seq);
    this.#holds.add(seq);
    this.passed(seq);
  }
  /** 沒交出內容的那一則：位置照樣會越過它 */
  passed(seq: number): void {
    this.#maxHeld = Math.max(this.#maxHeld, seq);
  }
  /** 累計確認。#keep 裡的不放：呼叫端說它還沒處理到那一則 */
  release(through: number): void {
    this.#releasedThrough = Math.max(this.#releasedThrough, through);
    if (!this.#exactLate) for (const s of this.#lateHolds) if (s <= through && !this.#keep.has(s)) this.#lateHolds.delete(s);
    this.#holds = new Set([...this.#holds].filter((s) => s > through || this.#lateHolds.has(s) || this.#keep.has(s)));
  }
  releaseExactly(seq: number): void {
    for (const s of [this.#holds, this.#lateHolds, this.#keep]) s.delete(seq);
    if (this.#exactLate) {
      this.#exactlyReleased.add(seq);
      if (this.#exactlyReleased.size > 4096) this.#exactlyReleased.delete(this.#exactlyReleased.values().next().value!);
    }
  }
  setKeep(seqs: Iterable<number>): void {
    this.#keep = new Set(seqs);
  }
}
