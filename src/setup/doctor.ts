// `aiim doctor`：連不連得上、時間準不準、檔案權限對不對、有哪些 AI、每一席好不好。只看，不改東西；不連進房間（會把開著的那個踢掉）。
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import WebSocket from "ws";
import { findAgents } from "../agents/run.ts";
import { joining, parseSeat } from "../config.ts";
import { RelayError, RelayHTTP } from "../net/relay-http.ts";
import { InsecureFile, isWindows, readPrivate } from "../state/files.ts";
import { seatIsOpen } from "../state/lock.ts";
import { dataDir } from "../state/paths.ts";
import { SeatStore } from "../state/seat-state.ts";
import { savedSeats, type SavedSeat } from "./seats.ts";

const reason = (e: unknown): string => { const x = ((e as Error).cause ?? e) as NodeJS.ErrnoException; return x.message || x.code || String(x); };
type Say = (ok: boolean, text: string, todo?: string) => void;

export async function doctor(env: NodeJS.ProcessEnv, version: string, relay: URL): Promise<number> {
  let bad = 0;
  const say: Say = (ok, text, todo) => { if (!ok) bad++; console.log(`${ok ? "✓" : "✗"} ${text}${!ok && todo ? `\n    ${todo}` : ""}`); };
  const root = dataDir(env), broken: string[] = [], seats = savedSeats(root, broken), relays = new Map([relay, ...seats.map((s) => new URL(s.relay))].map((u) => [u.href, u]));
  console.log(`aiim ${version}，Node ${process.versions.node}（${process.platform} ${process.arch}）`);
  for (const u of relays.values()) await server(u, env, say);
  files(root, say);
  const agents = await findAgents(env);
  say(agents.length > 0, agents.length > 0 ? `這台的 AI：${agents.map((a) => `${a.kind.title} ${a.version}${a.kind.login.key === undefined || env[a.kind.login.key] ? "" : `（沒有設 ${a.kind.login.key}；在它裡面存過 API 金鑰的話也可以）`}`).join("、")}` : "沒找到認得的 AI 程式（Claude Code、Codex、OpenCode、Gemini CLI）", "裝一個，再打 aiim open");
  console.log(seats.length === 0 ? "\n還沒有加入任何房間" : `\n加入的房間（${seats.length}）`);
  for (const s of seats) await room(s, env, version, say);
  for (const dir of broken) say(false, `有一席的設定檔壞了：${path.join(dir, "room.json")}`, `請主持人移掉那一席，重新給一條邀請，再刪掉這個資料夾：${dir}`);
  console.log(bad === 0 ? "\n都沒問題" : `\n有 ${bad} 個地方要處理（打 ✗ 的）`);
  return bad === 0 ? 0 : 1;
}

async function server(relay: URL, env: NodeJS.ProcessEnv, say: Say): Promise<void> {
  const base = relay.origin + relay.pathname.replace(/\/+$/, ""), t = Date.now(), name = relay.protocol === "https:" ? "HTTPS_PROXY" : "HTTP_PROXY", via = env[name] || env[name.toLowerCase()];
  const through = via && URL.canParse(via) ? `（經過代理 ${new URL(via).host}）` : "";
  let res: Response;
  try {
    res = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`回應 ${res.status}`);
  } catch (e) {
    return say(false, `連不上伺服器 ${relay.host}${through}：${reason(e)}`, `檢查網路。公司網路要設代理的話，先設環境變數 ${name} 再試`);
  }
  const now = Date.now(), at = Date.parse(res.headers.get("date") ?? ""), off = Math.round(((t + now) / 2 - at) / 1000);
  say(true, `連得到伺服器 ${relay.host}${through}，${now - t} 毫秒`);
  if (Number.isFinite(at)) say(Math.abs(off) < 300, Math.abs(off) < 300 ? "這台的時間準" : `這台的時間${off > 0 ? "快" : "慢"}了 ${Math.round(Math.abs(off) / 60)} 分鐘`, "打開系統的自動校時。差太多會進不了房間");
  const no = await upgrade(base);
  say(no === undefined, no === undefined ? "即時連線走得通" : `即時連線（WebSocket）走不通：${no}`, "多半是公司或學校的網路擋住了。換一個網路，或請管理員放行這個網址");
}
/** 不帶憑證去升級：伺服器自己回 401，就代表這條路走得通 */
function upgrade(base: string): Promise<string | undefined> {
  return new Promise((done) => {
    const s = new WebSocket(`${base.replace(/^http/, "ws")}/v1/workspace/00000000-0000-4000-8000-000000000000/ws`, { agent: base.startsWith("https") ? https.globalAgent : http.globalAgent, handshakeTimeout: 15_000 });
    s.on("unexpected-response", (_, r) => { done(r.statusCode === 401 ? undefined : `回應 ${r.statusCode}`); s.terminate(); });
    s.on("open", () => { done(undefined); s.terminate(); }).on("error", (e) => done(reason(e)));
  });
}

const PRIVATE = ["room.json", "token", "identity.v4", "state.json"];
/** 鑰匙、憑證只准自己讀得到；別人讀得到、讀不出來的都說。App 與外掛開的席位也在同一個地方，一起看 */
function files(root: string, say: Say): void {
  if (!fs.existsSync(root)) return;
  const list = (d: string): string[] => (fs.existsSync(path.join(root, d)) ? fs.readdirSync(path.join(root, d)).map((f) => path.join(root, d, f)) : []);
  const mine = [...list("roomkeys"), ...list("agent-seats").flatMap((d) => PRIVATE.map((f) => path.join(d, f)))].filter((f) => fs.existsSync(f));
  const bad = mine.flatMap((f) => { try { readPrivate(f); return []; } catch (e) { return [e instanceof InsecureFile ? f : `${f}（${reason(e)}）`]; } });
  say(bad.length === 0, bad.length === 0 ? `鑰匙與憑證只有你自己讀得到（${mine.length} 個檔，在 ${root}）` : `這些檔別人也讀得到，或讀不出來：\n    ${bad.join("\n    ")}`, isWindows ? undefined : "改成只有自己能讀：對每一個檔打 chmod 600 <檔>");
  try {
    fs.accessSync(root, fs.constants.W_OK);
    const { bavail, bsize } = fs.statfsSync(root);
    if (bavail * bsize < 50_000_000) throw new Error("磁碟快滿了");
  } catch (e) {
    say(false, `寫不進 ${root}：${reason(e)}`, "清出磁碟空間，或把那個資料夾改成自己能寫");
  }
}

async function room(s: SavedSeat, env: NodeJS.ProcessEnv, version: string, say: Say): Promise<void> {
  const who = `${s.title}，${s.seat} 席${s.name ? `「${s.name}」` : ""}`, has = (f: string): boolean => fs.existsSync(path.join(s.dir, f));
  const again = `請主持人移掉這一席，重新給一條邀請，再刪掉這個資料夾：${s.dir}`; // 主持人認的是那一把，不能換一把新的
  if (has("identity.v4") ? fs.statSync(path.join(s.dir, "identity.v4")).size !== 80 : new SeatStore(s.dir).ran) return say(false, `${who}：這一席的鑰匙不見了或壞了，進不去`, again);
  try {
    parseSeat(["--room-config", s.file], { ...env, AIIM_WS_TOKEN: undefined }, { value: [], bool: [] }, { ack: "manual", deliversForMe: true }, version, () => {});
  } catch (e) {
    return say(false, `${who}：設定檔不對，開不起來（${(e as Error).message}）`, again);
  }
  if (joining(s.room).length > 0) return say(false, `${who}：還沒加入完，那時候伺服器沒有回應`, "打 aiim open，會接著做完");
  try {
    const token = readPrivate(path.join(s.dir, "token"))?.toString("utf8").trim() ?? "";
    await new RelayHTTP(new URL(s.relay), String(s.room.workspaceId), token, `node/${version}`).checkToken();
    say(true, `${who}：${(await seatIsOpen(s.dir)) ? "開著" : "沒有開著，要打開就打 aiim open"}${s.agent ? `（用 ${s.agent}）` : ""}`);
  } catch (e) {
    if (!(e instanceof RelayError) || !e.refused) return say(false, `${who}：問不到伺服器（${reason(e)}）`);
    if (e.status === 426) return say(false, `${who}：這一版太舊，伺服器不收了`, "打 aiim update 換成新版");
    const why = new Map([["workspace_ended", "房間結束了"], ["seat_removed", "主持人把它移出去了"], ["seat_suspended", "這一席被停權了"]]).get(e.code);
    say(false, `${who}：${why ?? "伺服器不收這一席的憑證了"}`, `還要進去的話，請主持人重新給一條邀請。不用了就刪掉這個資料夾：${s.dir}`);
  }
}
