// 交給 agent 的進房框架：守則＋房間訊息。內文與屬性都跳脫，造不出假的標籤。文案由 scripts/gen-prompts.mjs 從定稿產生。
import { PROMPTS } from "../doors/prompts.ts";
import type { SeatMessage } from "./core.ts";
import { escapeXML, escapedCount, fenced, graphemes, oneLine, safeSeat, stripInvisible } from "./text.ts";

export const FRAME_VERSION = "aiim-agent-frame/1";
const PER_MESSAGE = 24_000; // 聊天一則最多就這麼多：貼一大段、問題寫在最後，也整則看得到
export const SHORT = [8_000, 2_000] as const; // 全部放不下的時候，各縮成這麼多（跳脫之後的長度）。第二級：很多題一起等回答，每一題又都很長
const TOTAL = 48_000;

/** 框裡實際放的那段內文 */
export function shownText(text: string, limit = PER_MESSAGE): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text: stripInvisible(text), truncated: false };
  const g = graphemes(text);
  return { text: stripInvisible(g.length > limit ? g.slice(0, limit).join("") : text), truncated: g.length > limit };
}
/** 兩段中間放的。內文裡的 < 都跳脫過，別人造不出這一個 */
const CUT = "\n<cut/>\n";
const isNewline = (g: string | undefined): boolean => g === "\n" || g === "\r\n" || g === "\r";
/**
 * 縮短：留開頭四分之三、結尾四分之一——貼一大段的人，問題不是寫在最前面就是寫在最後面。字數照跳脫之後算（一個引號會變成六個字，貼一張表差好幾倍），
 * 連中間的記號一起不超過 limit。切在一行中間就退到整行，最多讓出四分之一：訂單 810 切成 10，看起來是另一筆；退不到的加「…」。只有一段＝整則放得下
 */
export function pieces(text: string, limit: number = SHORT[0]): string[] {
  if (text.length * 6 <= limit) return [text];
  const all = graphemes(text), fitting = (from: readonly string[], room: number): number => {
    let total = 0;
    const i = from.findIndex((g) => (total += escapedCount(g)) > room);
    return i < 0 ? from.length : i;
  };
  if (fitting(all, limit) === all.length) return [text];
  const room = limit - CUT.length - 2, head = fitting(all, Math.floor((room * 3) / 4)), tail = all.length - fitting(all.toReversed(), Math.floor(room / 4));
  const back = head - Math.floor(head / 4), end = isNewline(all[head]) ? head : back + all.slice(back, head).findLastIndex(isNewline);
  const start = isNewline(all[tail - 1]) ? tail : tail + 1 + all.slice(tail, tail + Math.floor((all.length - tail) / 4)).findIndex(isNewline);
  return [end >= back ? all.slice(0, end).join("") : `${all.slice(0, head).join("")}…`, start > tail || isNewline(all[tail - 1]) ? all.slice(start).join("") : `…${all.slice(tail).join("")}`];
}
const size = (n: number): string => (n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB` : n >= 1024 ? `${Math.floor(n / 1024)} KB` : `${n} B`);
export const attachmentLabel = (a: { name: string; size: number }): string => stripInvisible(oneLine(`${a.name}, ${size(a.size)}`, 80) ?? "");

/** 本機時間 yyyy-MM-ddTHH:mm±HH:mm（UTC 寫成 Z，跟 Swift 的 XXX 一樣） */
export function localTime(ms: number): string {
  const d = new Date(ms), off = -d.getTimezoneOffset(), p = (n: number): string => String(Math.floor(Math.abs(n))).padStart(2, "0");
  const zone = off === 0 ? "Z" : `${off < 0 ? "-" : "+"}${p(off / 60)}:${p(off % 60)}`;
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}${zone}`;
}

/** 編輯、刪除能不能套到原文：作者本人（同一席、同一把身分）、排在後面 */
export const applies = (op: SeatMessage, to: SeatMessage): boolean =>
  to.seq < op.seq && op.seat === to.seat && (to.sigFP === undefined || op.sigFP === to.sigFP) && (!to.owner || op.owner);

/** 拿掉第 seq 則那一次編輯，退回它之前的樣子。沒有照它改過的還是同一個 */
const undo = (m: SeatMessage, seq: number): SeatMessage => {
  if (m.edited === seq) return m.was ?? m;
  const was = m.was && undo(m.was, seq);
  return was === m.was ? m : { ...m, was };
};
/** 排著的那幾則，作者改過、刪掉了：原文可能已經不在紀錄裡，排著的這一份要跟著改。沒有動到的還是同一個（重開之後，算過的那一次編輯會再來） */
export const changed = (queue: readonly SeatMessage[], op: SeatMessage): SeatMessage[] => {
  const hit = (m: SeatMessage): boolean => m.seq === op.target && applies(op, m), { removedEdit } = op;
  if (removedEdit !== undefined) return queue.map((m) => (hit(m) ? undo(m, removedEdit) : m)); // 移除的只是一則編輯：排著的這一份自己退回去，才知道現在是照哪一版
  if (op.op === "delete") return queue.filter((m) => !hit(m));
  return queue.map((m) => (op.op === "edit" && hit(m) && op.seq > (m.edited ?? 0) ? { ...m, text: op.text, mentions: op.mentions, edited: op.seq, was: m } : m));
};

export interface Folded { edits: Map<number, SeatMessage>; deleted: Set<number> }
export function foldEdits(log: readonly SeatMessage[]): Folded {
  const originals = new Map(log.filter((m) => !m.op).map((m) => [m.seq, m]));
  const edits = new Map<number, SeatMessage>(), deleted = new Set<number>();
  for (const m of log.filter((x) => x.op).sort((a, b) => a.seq - b.seq)) {
    const to = m.target === undefined ? undefined : originals.get(m.target);
    if (!to || deleted.has(to.seq) || !applies(m, to)) continue;
    if (m.op === "delete") deleted.add(to.seq), edits.delete(to.seq);
    else edits.set(to.seq, m);
  }
  return { edits, deleted };
}

/** `{key}` 換成值，只掃一遍：值裡面的 {…} 不會再被換 */
export const fill = (template: string, values: Record<string, string>): string => template.replace(/\{([^{}]*)\}/g, (all, k: string) => values[k] ?? all);

export interface Who { seat: string; name?: string; ownerSeat?: string; ownerName?: string; room?: string; ws: string; streak: number; budget: number }
export function values(w: Who): Record<string, string> {
  const ownerName = oneLine(w.ownerName, 32) ?? "主人";
  return {
    seat: safeSeat(w.seat), name: oneLine(w.name, 32) ?? `${ownerName}的 AI`, ownerSeat: w.ownerSeat === undefined ? "（未設定）" : safeSeat(w.ownerSeat), ownerName,
    roomTitle: attr(oneLine(w.room ?? `AIIM 房間 ${w.ws.slice(0, 8)}`, 40) ?? ""), aiStreak: String(w.streak), aiTurnBudget: String(w.budget),
  };
}
const attr = (s: string): string => fenced(escapeXML(s), '="', '"');

function render(m: SeatMessage, text: string, short?: number): string {
  const whole = shownText(text), parts = short === undefined ? [whole.text] : pieces(text, short), name = oneLine(m.name, 32);
  const a = [
    `seq="${m.seq}" seat="${safeSeat(m.seat)}"`, name && `name="${attr(name)}"`, `ai="${m.ai}" owner="${m.owner && !m.ai}"`, `time="${localTime(m.ts)}"`,
    m.replyTo !== undefined && `reply_to="${m.replyTo}"`, m.attachment && `att="${attr(attachmentLabel(m.attachment))}"`, (short === undefined ? whole.truncated : parts.length > 1) && 'truncated="true"',
  ].filter(Boolean).join(" ");
  return `<msg ${a}>${fenced(parts.map(escapeXML).join(CUT), ">", "</msg>")}</msg>`;
}

/** 這一輪要給 agent 的：target＝要回的那則（沒給＝最新）。被作者刪掉了就不放，targetDeleted 讓外掛換一則或略過。keep＝排隊的時候留著的那一則：紀錄只有最近的，可能已經沒有它了 */
export function turnFrame(w: Who, history: readonly SeatMessage[], o: { target?: number; since?: number; context?: number; keep?: SeatMessage; asked?: (seq: number) => boolean }, removed: ReadonlySet<number> = new Set()): { system: string; user: string; targetDeleted: boolean } {
  const { keep } = o, log = keep && !history.some((m) => m.seq === keep.seq) ? [...history, keep].sort((a, b) => a.seq - b.seq) : history;
  const upto = o.target ?? log.at(-1)?.seq ?? 0;
  const { edits, deleted } = foldEdits(log);
  for (const seq of removed) deleted.add(seq);
  const target = log.find((m) => m.seq === upto && !m.op), targetDeleted = deleted.has(upto);
  const recent = log.filter((m) => !m.op && m.seq <= upto && m.seq > (o.since ?? -1)).slice(-(o.context ?? 20)), base = recent.filter((m) => !deleted.has(m.seq));
  if (target && !targetDeleted && !base.includes(target)) base.push(target);
  const textOf = (m: SeatMessage): string => edits.get(m.seq)?.text ?? m.text, row = (m: SeatMessage, short?: number): { m: SeatMessage; line: string } => ({ m, line: render(m, textOf(m), short) });
  const lines = base.sort((a, b) => a.seq - b.seq).map((m) => row(m));
  const count = (s: string): number => graphemes(s).length; // 一則的上限也是照看得到的字數
  let total = lines.reduce((n, l) => n + count(l.line) + 1, 0);
  const own = lines.find((l) => l.m.seq === target?.seq), kept = own ? count(own.line) + 1 : 0, room = Math.max(TOTAL, kept + SHORT[0]); // 它自己就塞滿了的時候，前面的至少還有這麼多
  // 還有哪幾題在等這一次的回答：別的都讓完了才縮（問題常常寫在最後），最長的先縮，被切到的最少；而且不丟——回完一起算處理過，不見了的那一題就沒有人回
  const asked = new Set(lines.filter((l) => l.m.trigger && l !== own && (o.since !== undefined || o.asked?.(l.m.seq))).map((l) => l.m.seq));
  const shrink = (waiting: boolean, limit: number, max: number): void => {
    const these = lines.flatMap((l, i) => (l !== own && asked.has(l.m.seq) === waiting ? [{ i, l, size: count(l.line) }] : []));
    for (const { i, l, size } of waiting ? these.sort((a, b) => b.size - a.size || a.i - b.i) : these) {
      if (total <= max) return;
      const short = row(l.m, limit);
      total += count(short.line) - size;
      lines[i] = short;
    }
  };
  shrink(false, SHORT[0], room); // 太長：舊的先縮短，還是放不下就從最舊的丟。要回的那則一個字都不動
  for (let i; total > room && (i = lines.findIndex((l) => l !== own && !asked.has(l.m.seq))) >= 0; ) total -= count(lines.splice(i, 1)[0]!.line) + 1;
  shrink(true, SHORT[0], room);
  shrink(true, SHORT[1], kept + 2 * TOTAL); // 很多題都很長，全部加起來超過兩倍：再縮一級
  const v = values(w);
  const fallback = target?.seq ?? Math.max(0, ...recent.map((m) => m.seq));
  return {
    system: fill(PROMPTS["agent-frame-system"], v),
    user: fill(PROMPTS["agent-frame-user"], { ...v, transcript: lines.map((l) => l.line).join("\n"), targetSeq: String(targetDeleted ? 0 : fallback) }),
    targetDeleted,
  };
}
