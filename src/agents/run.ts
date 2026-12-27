// 找出這台有哪些 AI 程式、起一次問一句。
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { parseObject, str } from "../bytes.ts";
import { isWindows, writePrivate } from "../state/files.ts";
import { KINDS, type AgentKind, type Call, type Heard, type Place } from "./kinds.ts";

export interface Found { kind: AgentKind; file: string; version: string }
/** 回不了話的原因，寫給主人看的。stop＝不能再叫它了（鎖不住） */
export class AgentError extends Error {
  readonly stop: boolean;
  constructor(message: string, stop = false) {
    super(message);
    this.stop = stop;
  }
}

/** 在 PATH 上找執行檔。Windows 的 npm 指令是 .cmd，要自己補副檔名；WSL 裡 /mnt/ 底下的是 Windows 那邊的程式，登入與路徑都不是這邊的 */
export function onPath(name: string, env: NodeJS.ProcessEnv, platform = process.platform): string[] {
  const win = platform === "win32", p = win ? path.win32 : path.posix, exts = win ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";") : [""];
  const dirs = (env.PATH ?? env.Path ?? "").split(p.delimiter).filter((d) => d !== "" && !(platform === "linux" && /^\/mnt\/[a-z]\//.test(d)));
  return dirs.flatMap((d) => exts.map((x) => p.join(d, name + x))).filter((f) => fs.statSync(f, { throwIfNoEntry: false })?.isFile());
}

/**
 * .cmd／.bat 只能經 cmd.exe 跑（Node 2024-04 起直接 spawn 會 EINVAL；shell:true 不跳脫參數）。
 * 先照 C runtime 的規則加引號，再把 cmd 會解讀的字加 ^；npm 的 .cmd 會把參數再交給 cmd 解讀一次，所以加兩層。
 */
export function cmdLine(file: string, args: readonly string[]): string {
  const caret = (s: string): string => s.replace(/[()\][%!^"`<>&|;, *?]/g, "^$&");
  const quote = (a: string): string => `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
  return `"${[caret(path.win32.normalize(file)), ...args.map((a) => caret(caret(quote(a))))].join(" ")}"`;
}
export function start(file: string, { args, env }: Pick<Call, "args" | "env">, base: NodeJS.ProcessEnv, stdio: "pipe" | "inherit", cwd?: string): ChildProcess {
  const shim = /\.(cmd|bat)$/i.test(file), full = Object.fromEntries(Object.entries({ ...base, ...env }).filter(([, v]) => v !== undefined));
  const [bin, list] = shim ? [process.env.ComSpec?.trim() || "cmd.exe", ["/d", "/s", "/c", cmdLine(file, args)]] : [file, args];
  return spawn(bin, list, { env: full, cwd, stdio, windowsVerbatimArguments: shim, windowsHide: true, detached: !isWindows && stdio === "pipe" });
}
/** 連它自己起的程式一起停。它自己結束了、起的程式還開著管線的，不等 */
function kill(p: ChildProcess): void {
  if (p.pid === undefined) return;
  try {
    // 起不來、做不到的：至少停掉它本身
    if (isWindows) spawn("taskkill", ["/pid", String(p.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true }).on("error", () => p.kill()).on("exit", (code) => { if (code !== 0) p.kill(); });
    else process.kill(-p.pid, "SIGKILL");
  } catch { /* 都結束了 */ }
  for (const s of [p.stdout, p.stderr]) s?.destroy();
}
/** 還在跑的。它們自己一組，這個視窗關掉的時候不會跟著停 */
const running = new Set<ChildProcess>();
let watching = false;
/** 起一個、記著，到它結束為止。它自己結束了，起的程式還在跑的一起停；還開著管線的，再等一秒 */
function launch(file: string, call: Pick<Call, "args" | "env">, env: NodeJS.ProcessEnv, cwd: string | undefined): { p: ChildProcess; ended: Promise<number | string | null> } {
  const p = start(file, call, env, "pipe", cwd);
  running.add(p);
  if (!watching) {
    watching = true;
    process.on("exit", () => { for (const x of running) kill(x); });
    for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(s, () => { if (process.listenerCount(s) === 1) process.exit(130); }); // 開始回話之後，由 aiim open 收尾
  }
  const ended = new Promise<number | string | null>((done) => {
    let left: NodeJS.Timeout | undefined;
    p.on("error", (e) => done(e.message)).on("exit", () => { left = setTimeout(() => kill(p), 1_000); }).on("close", (code) => { clearTimeout(left); if (!isWindows) kill(p); done(code); });
  }).finally(() => running.delete(p));
  return { p, ended };
}
/** 跑完，回結束碼與它印的字。逾時、起不來＝null */
async function output(file: string, call: Pick<Call, "args" | "env"> & { stdin?: string }, env: NodeJS.ProcessEnv, ms: number, cwd?: string): Promise<{ code: number | null; out: string }> {
  const { p, ended } = launch(file, call, env, cwd);
  let out = "";
  for (const s of [p.stdout!, p.stderr!]) s.on("data", (d: Buffer) => { if (out.length < 10_000) out += d.toString(); });
  p.stdin!.on("error", () => {}).end(call.stdin);
  const timer = setTimeout(() => kill(p), ms), code = await ended;
  clearTimeout(timer);
  return { code: typeof code === "number" ? code : null, out: out.trim() };
}

/** 檔案在不等於能用（npm 裝到一半的、同名的別家程式）：每個都真的跑一次 --version，看它印什麼 */
export async function findAgents(env: NodeJS.ProcessEnv, only?: string): Promise<Found[]> {
  const home = os.homedir();
  const found = await Promise.all(KINDS.filter((k) => only === undefined || k.id === only).map(async (kind): Promise<Found | undefined> => {
    for (const file of new Set([...onPath(kind.command, env), ...kind.places(home, env).filter((f) => fs.existsSync(f))])) {
      const at = path.resolve(file), { code, out } = await output(at, { args: ["--version"] }, env, 10_000), version = code === 0 ? kind.version.exec(out)?.[1] : undefined;
      if (version) return { kind, file: at, version }; // 之後在別的資料夾裡跑它：PATH 寫相對路徑的也要找得到
    }
    return undefined;
  }));
  return found.filter((f) => f !== undefined);
}

const prepare = <T extends Pick<Call, "files">>(call: T): T => {
  for (const [f, text] of Object.entries(call.files ?? {})) writePrivate(f, text);
  return call;
};
export async function isLoggedIn({ kind, file }: Found, at: Place, env: NodeJS.ProcessEnv): Promise<boolean> {
  const call = kind.loggedIn?.(at, env);
  if (!call) return true;
  const { code } = await output(file, prepare(call), env, 60_000, at.work);
  return kind.login.none === undefined ? code === 0 : code !== kind.login.none;
}
/** 還沒加入之前先看：要 API 金鑰的那幾種，這台有沒有。檔案寫在暫存的地方，看完就刪 */
export async function hasKey(f: Found, env: NodeJS.ProcessEnv): Promise<boolean> {
  if (f.kind.login.key === undefined) return true;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiim-key-"));
  try {
    return await isLoggedIn(f, { dir, work: dir, home: os.homedir() }, env);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
/** 在這個視窗裡跑它自己的登入 */
export async function login({ file }: Found, call: Omit<Call, "stdin">, env: NodeJS.ProcessEnv): Promise<void> {
  prepare(call);
  await new Promise<void>((done) => { start(file, call, env, "inherit").on("error", () => done()).on("close", () => done()); });
}

const INSTRUCTIONS = ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", "GEMINI.md", ".git"], SETTINGS = [".claude", ".codex", ".gemini"];
/** 空的工作資料夾。這些程式會從這裡一路往上層找說明檔，所以不放在家目錄底下（Windows 沒有別的地方是只有自己能寫的） */
export function workDir(root: string, seat: string): string {
  const base = isWindows ? path.join(root, "work") : `/var/tmp/aiim-agents-${process.getuid!()}`, dir = path.join(base, path.basename(seat));
  for (const d of [base, dir]) {
    try { fs.mkdirSync(d, { recursive: isWindows, mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
    const st = fs.lstatSync(d);
    if (!st.isDirectory() || (!isWindows && (st.uid !== process.getuid!() || (st.mode & 0o077) !== 0))) throw new AgentError(`${d} 不是你自己的資料夾：可能是這台別的帳號先建的。請確認內容、刪掉它再試一次`, true);
  }
  for (let d = dir; ; d = path.dirname(d)) {
    const hit = [...INSTRUCTIONS, ...(d === os.homedir() ? [] : SETTINGS)].find((f) => fs.existsSync(path.join(d, f))); // 家目錄本來就有各家的設定資料夾
    if (hit) throw new AgentError(`${path.join(d, hit)} 會被它當成說明讀進去，房裡的人問得出內容。先把那個檔移走`, true);
    if (path.dirname(d) === d) return dir;
  }
}

/** 用完了，空的就不留著 */
export function dropWorkDir(dir: string): void {
  for (const d of [dir, path.dirname(dir)]) try { fs.rmdirSync(d); } catch { return; } // 裡面有東西（它們自己放的、別的房間還在用）：不動
}

const TURN_MS = 300_000, MAX_OUT = 4_000_000;
/** 問一句，回它說的話。signal：不等了 */
export async function ask({ kind, file }: Found, system: string, user: string, at: Place, env: NodeJS.ProcessEnv, signal: AbortSignal, ms = TURN_MS): Promise<string> {
  if (signal.aborted) throw new AgentError("停了");
  const call = prepare(kind.call(system, user, at, env)), { p, ended } = launch(file, call, env, at.work), stop = (): void => kill(p), timer = setTimeout(() => { late = true; stop(); }, ms);
  let late = false, big = false, end = false, said = "", errors = "", rest = "", used: string | undefined, error: string | undefined, stopped: string | undefined, size = 0;
  signal.addEventListener("abort", stop);
  p.stdin!.on("error", () => {}).end(call.stdin); // 它還沒讀完就結束的話，管線會先關
  p.stderr!.on("data", (d: Buffer) => { errors = (errors + d.toString()).slice(-2_000); });
  const text = new StringDecoder("utf8"), hear = (line: string): void => {
    const o = big ? null : parseObject(line);
    if (!o || used !== undefined) return;
    let h: Heard;
    try { h = kind.hear(o); } catch { h = { used: "看不懂它印的東西" }; }
    if (h.used !== undefined) used = h.used, stop(); // 一個工具都不該有
    stopped ??= h.stopped;
    if (h.error !== undefined) error = h.error;
    if (h.last !== undefined) [said, end] = [h.last, false];
    else if (h.say !== undefined) said += h.say;
    if (h.end) [end, error] = [true, undefined];
  };
  p.stdout!.on("data", (d: Buffer) => {
    if ((size += d.length) > MAX_OUT) return void ((big = true), stop()); // 照位元組數：它可以一直不換行
    const lines = (rest + text.write(d)).split("\n");
    rest = lines.pop()!;
    lines.forEach(hear);
  });
  const code = await ended;
  hear(rest); // 最後一行可以不換行
  clearTimeout(timer);
  signal.removeEventListener("abort", stop);
  if (used !== undefined) throw new AgentError(`${kind.title} 這一版沒有鎖住：它手上有工具（${used}）。已經停掉它，請更新 AIIM（aiim update）`, true);
  if (late) throw new AgentError(`${kind.title} 五分鐘沒有回完，先停了這一則`);
  if (signal.aborted) throw new AgentError("停了");
  if (big) throw new AgentError(`${kind.title} 印了太多東西，先停了這一則`);
  if (stopped !== undefined) throw new AgentError(`${kind.title} 說到一半就停了，不拿半句來貼：${brief(stopped)}`);
  if (error !== undefined || code !== 0 || (said.trim() === "" && errors.trim() !== "")) throw new AgentError(`${kind.title} 沒有回話：${brief(error ?? (errors.trim() || str(code) || `結束碼 ${String(code)}`))}`);
  if (!end) throw new AgentError(`${kind.title} 沒有說完就結束了，不拿半句來貼`);
  return said;
}
/** 它自己的錯誤訊息，留最後有字的那幾行 */
const brief = (s: string): string => s.replace(/\u001b\[[0-9;]*m/g, "").split("\n").map((l) => l.trim()).filter(Boolean).slice(-3).join(" ").slice(0, 400);
