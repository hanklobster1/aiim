// `aiim join`、`aiim open`：領邀請、講清楚會做什麼、存好這一席，然後在這個視窗裡讓這台的 AI 進房。
import os from "node:os";
import path from "node:path";
import { vendorOf, type AgentKind, type Place } from "../agents/kinds.ts";
import { AgentError, dropWorkDir, findAgents, hasKey, isLoggedIn, login, onPath, workDir, type Found } from "../agents/run.ts";
import { str } from "../bytes.ts";
import { UsageError, joining, parseSeat } from "../config.ts";
import { RELAY } from "../site.ts";
import { Answerer, DAILY } from "../doors/answer.ts";
import { AgentSeat, SeatInUse } from "../seat/agent-seat.ts";
import { displayName } from "../seat/text.ts";
import { checkWritable, isWindows } from "../state/files.ts";
import { dataDir } from "../state/paths.ts";
import { readCode } from "../net/handoff.ts";
import { claimed, keepClaimed, sweepClaimed } from "./claimed.ts";
import { REDO, readInvitation, saveSeat } from "./join.ts";
import { remember, savedSeats, type SavedSeat } from "./seats.ts";
import { agree, canAsk, choose, question } from "./terminal.ts";

/** 接下來要他打的：安裝腳本把指令放在 ~/.local/bin，那裡不一定在 PATH 上 */
const typed = (env: NodeJS.ProcessEnv, what = "open"): string => `${isWindows || onPath("aiim", env).length > 0 ? "" : "~/.local/bin/"}aiim ${what}`;
const AIS = "  Claude Code  https://code.claude.com/docs/en/setup\n  Codex        https://developers.openai.com/codex/cli\n  OpenCode     https://opencode.ai/docs";
const install = (env: NodeJS.ProcessEnv): string => `先裝一個，再打 ${typed(env)}：\n${AIS}`;
const keyGuide = ({ kind: { title, login } }: Found): string => `${title} 在這裡要用 API 金鑰；平常用帳號登入的，這裡不能用。
  1. 到 ${login.say} 拿一把
  2. ${isWindows ? `打 setx ${login.key} 你的金鑰，然後另外開一個視窗` : `打 export ${login.key}=你的金鑰（寫進 ~/.zshrc 或 ~/.bashrc，之後就不用再打）`}`;
const UNFINISHED = "還沒加入完：伺服器剛剛沒有回應，或這台存不下。用這份設定檔的程式一打開，就會接著做完。";
/** only＝只加入、存好設定檔：接自己的程式用，不看這台有哪些 AI、也不打開 */
export interface JoinOptions { name?: string; relay: URL; version: string; only?: boolean }

export async function join(text: string, env: NodeJS.ProcessEnv, o: JoinOptions): Promise<number> {
  const root = dataDir(env), client = `node/${o.version}`;
  checkWritable(path.join(root, "agent-seats")); // 代碼領了就不能再用：先看存不存得下
  sweepClaimed(root);
  const id = readCode(text)?.id, before = id && claimed(root, id)?.seat;
  if (before) return again(path.join(root, "agent-seats", before), env, o);
  const inv = await readInvitation(text, o.relay, client, root), agents = o.only ? [] : findAgents(env);
  console.log(`打開邀請……好了
  房間      ${inv.room ?? "（沒有取名字）"}
  邀請人    ${inv.inviter ?? "（沒有寫）"}
  位子      ${inv.seat}${inv.forAI ? "，給 AI 的" : "。這條邀請只有這一個位子：給 AI 用掉，你本人要進來就得請主持人再給一條"}
  伺服器    ${inv.relay.host}${inv.relay.host === new URL(RELAY).host ? "" : "（不是官方的那一台）"}`);
  const all = await agents, keys = await Promise.all(all.map((f) => hasKey(f, env))), found = all.filter((_, i) => keys[i]);
  if (!o.only) console.log(`\n這台電腦上的 AI：${all.length === 0 ? `沒找到。加入之後，還要裝一個、登入好，它才會回：\n${AIS}` : ""}`);
  for (const [i, f] of all.entries()) console.log(`  ${f.kind.title} ${f.version}${keys[i] ? "" : "（還要設 API 金鑰才能用）"}`);
  if (all.length > 0 && found.length === 0) return console.log(`\n${keyGuide(all[0]!)}\n  3. ${id ? "一天內再貼一次同一行" : "再貼一次"}。現在還沒有加入，位子還在。\n（只是要接自己的程式的話，打 ${typed(env, "setup")}，貼上代碼。）`), 1;
  if (!o.only) console.log(`
讓它進房的話：
  什麼時候回  房裡有人 @ 它才回
  能做什麼    只能聊天。不能看你的檔案、不能改東西、不能跑指令、不能上網
  花誰的      你自己的帳號與額度。每分鐘大約 6 則，一天最多 ${DAILY} 則
  誰看得到    房裡每一個人都看得到它說的話；房裡的訊息會交給它背後的公司處理`);
  let name = o.name;
  const usual = `AI-${inv.seat}`; // 帶著代號：兩個人都直接按 Enter 的話，房裡兩個 AI 同名，打 @ 就叫不到
  if (canAsk()) {
    name ??= await question(`\n它在房裡叫什麼名字（直接按 Enter＝${usual}）：`);
    if (name === undefined || !(await agree("按 Enter 加入，打 n 取消："))) {
      console.log(`沒有加入。${id && !claimed(root, id) ? `這組代碼領過就不能再用了；要再來一次，${REDO}` : `改變主意的話，${id ? "一天內" : ""}再貼一次同一行就好`}。`);
      return 0;
    }
  }
  const j = await saveSeat(inv, root, client, displayName(name || usual) ?? usual);
  if (id) keepClaimed(root, id, { at: Date.now(), seat: path.basename(j.dir) });
  console.log(!j.pending ? "加入好了，這組代碼已經作廢。" : o.only ? UNFINISHED : "加入好了（伺服器剛剛沒有回應，等一下會自動補完）。");
  if (o.only) return console.log(`設定檔：${j.room}`), 0;
  if (found.length === 0) return console.log(`裝好 AI 之後，打：\n  ${typed(env)}`), 0;
  if (canAsk()) return open(undefined, env, o.version, found, j.dir);
  console.log(`\n要讓它進房，打：\n  ${typed(env)}${found.length > 1 ? ` ${found.map((f) => f.kind.id).join("｜")}` : ""}\n設定檔：${j.room}`);
  return 0;
}

/** 同一行再貼一次、已經加入過了：他想再打開 */
async function again(dir: string, env: NodeJS.ProcessEnv, o: JoinOptions): Promise<number> {
  const seat = savedSeats(dataDir(env)).find((s) => s.dir === dir);
  if (!seat) throw new UsageError("這一行在這台用過了，可是那一席的設定讀不到。打 aiim doctor 看哪裡不對");
  console.log(o.only && joining(seat.room).length > 0 ? UNFINISHED : `這一行在這台用過了，已經加入「${seat.title}」。`);
  if (o.only) return console.log(`設定檔：${path.join(dir, "room.json")}`), 0;
  if (canAsk()) return open(undefined, env, o.version, undefined, dir);
  console.log(`要讓它進房，打：\n  ${typed(env)}`);
  return 0;
}

/** which：哪個 AI 程式；沒給就用上次的，再不然問。dir：哪一席；沒給、有好幾間就問 */
export async function open(which: string | undefined, env: NodeJS.ProcessEnv, version: string, known?: Found[], dir?: string): Promise<number> {
  const root = dataDir(env), seats = savedSeats(root);
  if (seats.length === 0) throw new UsageError("這台還沒有加入任何房間。在邀請頁按「產生指令」，或在 AIIM 按「＋agent」，把那一行貼過來。加入過的話，打 aiim doctor 看哪裡不對");
  const seat = seats.find((s) => s.dir === dir) ?? (seats.length > 1 && canAsk() ? await choose(seats, (s) => `${s.title}（${s.name ?? s.seat}）`, "要打開哪一間") : seats[0]!);
  if (!seat) return 1;
  const wanted = which ?? seat.agent, found = (known ?? (await findAgents(env, wanted))).filter((f) => wanted === undefined || f.kind.id === wanted);
  if (found.length === 0) throw new UsageError(wanted === undefined ? `這台電腦上沒找到認得的 AI 程式。${install(env)}` : `這台電腦上沒找到 ${wanted}。`);
  const agent = found.length > 1 && canAsk() ? await choose(found, (f) => `${f.kind.title} ${f.version}`, "用哪一個") : found[0]!;
  if (!agent) return 1;
  const home = os.homedir(), make = (): string => workDir(root, seat.dir), at: Place = { dir: path.join(seat.dir, "ai"), work: make(), home, choice: agent.kind.choice?.(home, env) };
  const note = agent.kind.note?.(env);
  if (note) console.log(`注意：${note}`);
  if (vendorOf(agent.kind, env) !== agent.kind.vendor) console.log(`注意：這台設了 ${agent.kind.server!.env}：房裡的訊息會交給那個伺服器，不是 ${agent.kind.title} 原本那一家。名片上也這樣寫。`);
  if (at.choice && at.choice.model === undefined) console.log(`注意：你沒有在 ${agent.kind.title} 的設定檔選定模型，它會用自己預設的。房裡的人看不出話交給哪一家，可能不同意它讀。`);
  if (!(await ready(agent, at, env, make))) return 1;
  return run(seat, agent, at, env, version, make);
}

/** 登入了沒。沒有的話請他登入，登入完按 Enter 再看一次；不碰他的帳密 */
async function ready(agent: Found, at: Place, env: NodeJS.ProcessEnv, make: () => string): Promise<boolean> {
  const { title, login: how }: AgentKind = agent.kind, isIn = (): Promise<boolean> => (make(), isLoggedIn(agent, at, env)); // 上一個視窗收工的時候會清掉那個資料夾
  while (!(await isIn())) {
    if (how.key !== undefined) return console.log(`\n${keyGuide(agent)}\n  3. 再打一次：${typed(env)}`), false;
    const own = how.own?.(at, env);
    if (own) console.log(`\n你給 ${title} 寫過個人說明或技能，它每次都會讀，房裡的人問得出內容。\n所以這間房另外登入一次，不帶那些東西。接下來幾行是 ${title} 自己的登入步驟：\n`);
    else console.log(`\n${title} 還沒登入。請另外開一個視窗，打：\n  ${how.say}`);
    if (!canAsk()) return console.log(`登入之後再打一次：${typed(env)}`), false;
    if (own) await login(agent, own, env);
    else if (!(await agree("登入好了按 Enter，打 n 取消："))) return false;
    else continue;
    if (!(await isIn()) && !(await agree("看起來還沒登入成功。按 Enter 再試一次，打 n 取消："))) return false;
  }
  return true;
}

async function run(saved: SavedSeat, agent: Found, at: Place, env: NodeJS.ProcessEnv, version: string, make: () => string): Promise<number> {
  const say = (line: string): void => console.log(`${new Date().toLocaleTimeString("zh-TW", { hour: "2-digit", minute: "2-digit", hour12: false })}  ${line}`);
  // 說好了有人 @ 才回：同一席以前給外掛用過、設定成每一則都回的，這裡不照它
  const { seat: cfg } = parseSeat(["--room-config", saved.file, "--trigger", "mentions"], { ...env, AIIM_WS_TOKEN: undefined }, { value: [], bool: [] }, { ack: "manual", deliversForMe: true }, version, () => {});
  let door: Answerer | undefined;
  let seat: AgentSeat;
  try {
    // 它就是 AI、模型就是外面的公司的：同一席以前給外掛用過、設定寫別的，這裡不照它——不然不用別人同意就讀得到
    seat = await AgentSeat.open({ ...cfg, answers: true, card: { ...cfg.card, kind: "agent", offDevice: true, vendor: vendorOf(agent.kind, env), model: str(at.choice?.model), tools: "none" } }, (ev) => door?.onEvent(ev));
  } catch (e) {
    if (e instanceof SeatInUse) throw new UsageError("這一席已經在另一個視窗開著了");
    throw e;
  }
  make(); // 拿到鎖了：之後沒有別的視窗會清它
  if (saved.agent !== agent.kind.id) remember(saved, agent.kind.id);
  door = new Answerer(seat, agent, at, env, say);
  console.log(`\n房間：${saved.title}\n用的是 ${agent.kind.title} ${agent.version}\n安全碼：${seat.safetyCode}（房裡的人想確認這是你的 AI，就跟你對這一串）`);
  const silent = setTimeout(() => { if (!seat.core.connected) say("還連不上伺服器，會一直試。久了還是不行的話，另外開一個視窗打 aiim doctor，看是哪裡不通"); }, 10_000);
  let over = false;
  const code = await new Promise<number>((resolve) => {
    door.onEnd = (c) => { over = true; resolve(c); };
    for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(s, () => resolve(0));
    seat.start();
  });
  clearTimeout(silent);
  door.close();
  dropWorkDir(at.work); // 放鎖以前清：之後就是下一個視窗的了
  seat.stop();
  console.log(over ? "停了。" : `停了。要再打開：${typed(env)}`);
  return code;
}
export { AgentError };
