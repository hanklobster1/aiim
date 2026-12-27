// 要不要叫醒 agent（對照 TriggerPolicy.swift、TriggerGuard.swift）。全部是純邏輯，時間由呼叫端給。
import type { Kind } from "./card.ts";

export type Mode = "mentions" | "auto" | "all" | "none";
export const MODES: readonly Mode[] = ["mentions", "auto", "all", "none"];

export interface TriggerInput {
  me: string; from: string; isAI: boolean; notice: boolean; control: boolean; live: boolean; empty: boolean; stale: boolean;
  mentions: readonly string[]; streak: number; budget: number; mode: Mode; people: number; repliesToMe: boolean;
}
const TRIGGERS = new Set(["mention", "mention_all", "all"]);
export const fires = (reason: string): boolean => TRIGGERS.has(reason);

/** 觸發的理由，或不觸發的原因。防護與速率由呼叫端另外疊上去 */
export function decide(i: TriggerInput): string {
  if (i.from === i.me) return "self";
  if (i.notice) return "notice"; // 自動訊息一律不叫醒任何人，不然兩個 agent 的告知可以互相觸發
  if (i.control) return "control";
  if (!i.live) return "historical";
  if (i.empty) return "empty";
  if (i.stale) return "stale";
  if (i.mode === "none") return "mode_none";
  if (i.isAI) {
    if (!i.mentions.includes(i.me)) return "ai_not_mentioned"; // @all 不算：每個 AI 都被叫醒、互相再 @all 就是迴圈
    return i.streak < i.budget ? "mention" : "ai_turn_budget";
  }
  if (i.mentions.includes(i.me)) return "mention";
  if (i.mentions.includes("all")) return "mention_all";
  if (i.mentions.length === 0) {
    if (i.mode === "auto" && i.repliesToMe) return "mention";
    if (i.mode === "all" || (i.mode === "auto" && i.people < 2)) return "all";
  }
  return "not_mentioned";
}

/** 每分鐘補 perMinute 個、最多存 burst 個；0＝不限 */
export class RateLimiter {
  readonly #perMinute: number;
  readonly #burst: number;
  #tokens: number;
  #last: number;
  constructor(perMinute: number, burst: number, now: number) {
    this.#perMinute = perMinute;
    this.#burst = burst;
    this.#tokens = burst;
    this.#last = now;
  }
  can(now: number): boolean {
    if (this.#perMinute <= 0) return true;
    this.#tokens = Math.min(this.#burst, this.#tokens + (Math.max(0, now - this.#last) / 60_000) * this.#perMinute);
    this.#last = Math.max(this.#last, now);
    return this.#tokens >= 1 - 1e-9;
  }
  spend(now: number): boolean {
    if (!this.can(now)) return false;
    if (this.#perMinute > 0) this.#tokens = Math.max(0, this.#tokens - 1);
    return true;
  }
}

export interface GuardConfig { maxExchanges: number; maxTriggersPerHour: number }
export const guardDefaults = (m: Mode): GuardConfig => (m === "all" || m === "auto" ? { maxExchanges: 60, maxTriggersPerHour: 120 } : { maxExchanges: 30, maxTriggersPerHour: 60 });
const HOUR = 3600;

/**
 * ai 旗標是發送端自己填的，可以亂填。三道不只靠它的防線：
 * 說過一次 AI 就一直當 AI；同一席一小時內往返太多次就暫停；同一席一小時內叫醒太多次就不再叫醒。信任席（主人）不受限。
 */
export class TriggerGuard {
  readonly me: string;
  readonly trusted: ReadonlySet<string>;
  readonly config: GuardConfig;
  readonly paused: Set<string>;
  readonly sticky: Set<string>;
  readonly #pausedUntil = new Map<string, number>();
  readonly #exchanges = new Map<string, number[]>();
  readonly #lastCounted = new Map<string, number>();
  readonly #hourly = new Map<string, number[]>();
  readonly #quotaTold = new Map<string, number>();
  #lastOwn = 0;

  constructor(o: { me: string; ownerSeat?: string; extraTrusted?: readonly string[]; config: GuardConfig; paused?: readonly string[]; sticky?: readonly string[] }) {
    this.me = o.me;
    this.config = o.config;
    const t = new Set([o.ownerSeat !== undefined && o.ownerSeat !== o.me ? o.ownerSeat : "A", ...(o.extraTrusted ?? [])]);
    t.delete(o.me);
    this.trusted = t;
    const others = (l: readonly string[] | undefined): string[] => (l ?? []).filter((s) => s !== o.me && !t.has(s));
    this.sticky = new Set(others(o.sticky));
    this.paused = new Set(this.latching ? others(o.paused) : []);
  }
  /** 有信任席：暫停鎖到他發言；沒有：一小時後自己解除（沒人能解的時候不能永久卡住） */
  get latching(): boolean {
    return this.trusted.size > 0;
  }
  classify(from: string, flagged: boolean, notice: boolean, kind: Kind | undefined): boolean {
    if (from === this.me || this.trusted.has(from)) return flagged;
    if ((flagged && !notice) || (kind !== undefined && kind !== "human")) this.sticky.add(from);
    return flagged || this.sticky.has(from);
  }
  #isPaused(from: string, t: number): boolean {
    return this.paused.has(from) && (this.latching || t < (this.#pausedUntil.get(from) ?? Infinity));
  }
  /** 只看不計：被速率擋下的那幾則 */
  peek(from: string, t: number): string | undefined {
    if (from === this.me || this.trusted.has(from)) return undefined;
    if (this.#isPaused(from, t)) return "seat_loop";
    const { maxTriggersPerHour: max } = this.config;
    return max > 0 && (this.#hourly.get(from) ?? []).filter((x) => x > t - HOUR).length >= max ? "trigger_quota" : undefined;
  }
  /** 真的要叫醒：放行才計數。tell＝這一則剛好跳開，要在房裡說一聲 */
  admit(from: string, seq: number, t: number): { skip?: string; tell?: boolean } {
    if (from === this.me || this.trusted.has(from)) return {};
    if (this.#isPaused(from, t)) return { skip: "seat_loop" };
    if (this.paused.delete(from)) this.#exchanges.delete(from), this.#lastCounted.delete(from);
    const { maxExchanges, maxTriggersPerHour } = this.config;
    const hour = (this.#hourly.get(from) ?? []).filter((x) => x > t - HOUR);
    this.#hourly.set(from, hour);
    if (maxTriggersPerHour > 0 && hour.length >= maxTriggersPerHour) {
      const told = this.#quotaTold.get(from);
      if (told !== undefined && t - told < HOUR) return { skip: "trigger_quota" };
      this.#quotaTold.set(from, t);
      return { skip: "trigger_quota", tell: true };
    }
    const counted = this.#lastCounted.get(from);
    if (maxExchanges > 0 && (counted === undefined || this.#lastOwn > counted)) { // 本席還沒回之間的連續點名只算一次往返
      const times = [...(this.#exchanges.get(from) ?? []).filter((x) => x > t - HOUR), t];
      this.#lastCounted.set(from, seq);
      if (times.length > maxExchanges) {
        this.paused.add(from);
        if (!this.latching) this.#pausedUntil.set(from, t + HOUR);
        this.#exchanges.delete(from);
        return { skip: "seat_loop", tell: true };
      }
      this.#exchanges.set(from, times);
    }
    hour.push(t);
    return {};
  }
  observeOwn(seq: number, notice: boolean): void {
    if (!notice) this.#lastOwn = Math.max(this.#lastOwn, seq);
  }
  /** 信任席的真人說話：全部解除、往返重新算 */
  trustedSpoke(): boolean {
    this.#exchanges.clear();
    this.#lastCounted.clear();
    this.#pausedUntil.clear();
    const had = this.paused.size > 0;
    this.paused.clear();
    return had;
  }
}
