// stdio v2 門（對照 StdioAgentProtocol.swift）：Hermes、OpenClaw 外掛與自寫腳本用。stdin 一行一個指令、stdout 一行一個事件，都是 JSON。
import { createInterface } from "node:readline";
import { parseObject, str, type Json } from "../bytes.ts";
import { UsageError, parseSeat } from "../config.ts";
import { AgentSeat, STOPPED, SeatInUse, exitCode, type SeatConfig, type SendResult } from "../seat/agent-seat.ts";
import type { SeatEvent, SeatMessage, SeatStatus } from "../seat/core.ts";
import { FRAME_VERSION } from "../seat/frame.ts";
import { graphemes } from "../seat/text.ts";

const PROTOCOL = 2;
/** 收到就做，不排在送出後面：送出可能等連線、等群鑰很久，外掛要先拿到進房框架才能開始一輪 */
const IMMEDIATE = new Set(["frame", "status", "history", "members", "ack"]);

const out = (o: Json): void => { process.stdout.write(`${JSON.stringify(o)}\n`); };
const error = (id: string | undefined, code: string, message: string): void => out({ type: "error", id, code, message });
const int = (v: unknown): number | undefined => (typeof v === "number" && Number.isInteger(v) && Math.abs(v) < 9e15 ? v : undefined);

export const encodeMessage = (m: SeatMessage, type?: string): Json => ({
  type, seq: m.seq, from: m.ai ? `${m.seat} (AI)` : m.seat, seat: m.seat, name: m.name, ai: m.ai, ts: m.ts, text: m.text, mentions: m.mentions, replyTo: m.replyTo,
  op: m.op, target: m.target, attachment: m.attachment, live: m.live, trigger: m.trigger, triggerReason: m.triggerReason, aiStreak: m.aiStreak, owner: m.owner,
  forMe: m.forMe, maybeForMe: m.maybeForMe, notice: m.notice || undefined,
});
const state = (s: SeatStatus): Json => ({ e2e: s.e2eActive, aiTurnBudget: s.aiTurnBudget, ack: s.ack });
export const encodeStatus = (st: SeatStatus): Json => ({ type: "status", connected: st.connected, aiStreak: st.aiStreak, hostFP: st.hostFP, roomEnded: st.roomEnded, ...state(st) });

export function encodeEvent(ev: SeatEvent): Json {
  switch (ev.t) {
    case "ready": return { type: "ready", protocol: PROTOCOL, seat: ev.status.seat, members: ev.members, ...state(ev.status) };
    case "message": return encodeMessage(ev.m, "message");
    case "policy": return { type: "room-policy", aiTurnBudget: ev.aiTurnBudget };
    case "memberRemoved": return { type: "member-removed", member: ev.seat };
    case "hostIdentity": return { type: "hostIdentity", message: ev.fingerprint };
    case "done": return { type: "done", message: STOPPED[ev.reason], reason: ev.reason };
    default: {
      const { t, ...rest } = ev;
      return { type: t, ...rest };
    }
  }
}

export function parseStdio(args: readonly string[], env: NodeJS.ProcessEnv, version: string, log: (s: string) => void): SeatConfig {
  const p = parseSeat(args, env, { value: ["ack"], bool: [] }, { ack: "auto", deliversForMe: false }, version, log);
  const ack = p.values.ack ?? "auto";
  if (ack !== "auto" && ack !== "manual") throw new UsageError("--ack 只能是 auto、manual");
  return { ...p.seat, ack };
}

class StdioDoor {
  readonly #seat: AgentSeat;
  #queue: Promise<unknown> = Promise.resolve();
  #warned = false;
  constructor(seat: AgentSeat) {
    this.#seat = seat;
  }
  /** 其他指令照收到的順序做完一個再做下一個：不然 quit 會跑到前一則 send 前面 */
  line(line: string): void {
    if (line.trim() === "") return;
    const o = parseObject(line);
    const run = (): Promise<void> | void => (o ? this.#run(o) : error(undefined, "bad_json", "這一行不是 JSON 物件"));
    if (o && IMMEDIATE.has(str(o.cmd) ?? "")) void run();
    else this.#queue = this.#queue.then(run).catch((e: Error) => error(undefined, "send_failed", e.message));
  }
  drained(): Promise<unknown> {
    return this.#queue;
  }

  async #run(o: Json): Promise<void> {
    const seat = this.#seat, { core, cfg } = seat;
    const id = (typeof o.id === "string" ? graphemes(o.id).slice(0, 128).join("") : undefined) ?? int(o.id)?.toString(), cmd = str(o.cmd);
    const bad = (why: string): void => error(id, "bad_cmd", `${cmd ?? "?"}：${why}`);
    const text = str(o.text), target = int(o.target), seq = int(o.seq);
    switch (cmd) {
      case "send": {
        const idem = o.idem;
        if (text === undefined) return bad("缺 text");
        if (idem !== undefined && !(typeof idem === "string" && /^[A-Za-z0-9._:-]{1,100}$/.test(idem))) return bad("idem 要是 1–100 字的英數與 . _ : -");
        if (core.isAI && o.ai === false && !this.#warned) {
          this.#warned = true;
          out({ type: "warning", code: "ai_flag_forced", message: "agent 席位一律以 AI 身分送出（AI 不裝人）；要以真人身分請用 --kind human" });
        }
        const mentions = Array.isArray(o.mentions) ? o.mentions.filter((m) => typeof m === "string") : undefined;
        return this.#report(id, await seat.send({ text, replyTo: int(o.replyTo), mentions, ai: o.ai === true, notice: o.notice === true, idem }));
      }
      case "edit":
        return target === undefined || text === undefined ? bad("缺 target 或 text") : this.#report(id, await seat.edit(target, text));
      case "delete":
        return target === undefined ? bad("缺 target") : this.#report(id, await seat.delete(target));
      case "ack":
        return seq === undefined ? bad("缺 seq") : seat.ack(seq);
      case "typing":
        return seat.typing();
      case "frame": {
        const f = core.frame({ ws: cfg.ws, title: cfg.roomTitle }, { target: int(o.targetSeq), since: int(o.since) });
        return out({ type: "frame", id, system: f.system, user: f.user, version: FRAME_VERSION, skip: f.targetDeleted ? "target_deleted" : undefined });
      }
      case "members":
        return out({ type: "members", id, members: core.members() });
      case "history": {
        const before = int(o.before);
        return out({ type: "history", id, messages: core.log.filter((m) => before === undefined || m.seq < before).slice(-Math.min(300, Math.max(1, int(o.limit) ?? 50))).map((m) => encodeMessage(m)) });
      }
      case "status":
        return out({ ...encodeStatus(core.status()), id });
      case "profile": {
        const name = str(o.name);
        return name === undefined || name.trim() === "" ? bad("缺 name") : seat.setProfile(name);
      }
      case "quit":
        return this.onQuit();
      default:
        return bad(cmd === undefined ? "缺 cmd" : "未知指令");
    }
  }
  onQuit: () => void = () => {};
  #report(id: string | undefined, r: SendResult): void {
    if (r.ok) return out({ type: "sent", id, seq: r.seqs[0], seqs: r.seqs, silent: r.seqs.length === 0 || undefined });
    error(id, r.code, r.message + (r.seqs.length > 0 ? `（已送出前 ${r.seqs.length} 段：seq ${r.seqs.join(",")}）` : ""));
  }
}

/** 結束碼：0＝房間結束、quit、stdin 關了；3＝token 連續被拒；4＝要更新；5＝同一席已經有程序在跑；1＝其他 */
export async function runStdio(args: readonly string[], env: NodeJS.ProcessEnv, version: string, log: (s: string) => void): Promise<number> {
  const cfg = parseStdio(args, env, version, log);
  let ended: (code: number) => void;
  const finished = new Promise<number>((resolve) => { ended = resolve; });
  let seat: AgentSeat;
  try {
    seat = await AgentSeat.open(cfg, (ev) => {
      out(encodeEvent(ev));
      if (ev.t === "done") ended(exitCode(ev.reason));
    });
  } catch (e) {
    const busy = e instanceof SeatInUse;
    error(undefined, busy ? "seat_in_use" : "start_failed", (e as Error).message);
    return busy ? 5 : 1;
  }
  const door = new StdioDoor(seat);
  door.onQuit = () => ended(0);
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on("line", (l) => door.line(l));
  lines.on("close", () => void door.drained().then(() => ended(0)));
  log(`agent 席位啟動（房間 ${cfg.ws.slice(0, 8)}…、席位 ${cfg.seat}、pid ${process.pid}）；這一席的安全碼 ${seat.safetyCode}`);
  seat.start();
  const code = await finished;
  lines.close();
  seat.stop();
  return code;
}
