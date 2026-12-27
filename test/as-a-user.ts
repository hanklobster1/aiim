// 當一次使用者：在這台開一個只給檔案的網站、一個縮小版的伺服器，用網站上給的那一行裝好、加入，有人 @ 它就回；關掉、再打開、檢查、更新、移除，最後看留下了什麼。
//   node test/as-a-user.ts [sh｜powershell｜pwsh｜cmd]   這台當成沒有 Node：跟真的一樣從 nodejs.org 抓官方的（60–90 MB）
//     --own-node   用這台的 Node（官方沒有給這個平台的時候）
//     --plain      家目錄的名字只有英文。沒有的話，名字裡有空白、中文、單引號
// 程式與安裝腳本是現在這一份原始碼打包的，只有簽新版的鑰匙換成臨時做的：要有東西可以更新。
// Windows 上會改到使用者的 PATH，跑完放回去。只在用完就丟的地方跑（CI、容器），所以要先設 AIIM_TEST_PATH=1。
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { IdentityKey } from "../src/crypto/suite1.ts";
import { formatCode, seal } from "../src/net/handoff.ts";
import type { Ran } from "./cli.ts";
import { fakeAgent } from "./fake-agent.ts";
import { FakeRoom, WS } from "./fake-room.ts";
import { lookUserPath, powershell, takeOffUserPath, userPath } from "./user-path.ts";

const win = process.platform === "win32", { values: o, positionals: [shell = win ? "powershell" : "sh"] } = parseArgs({ allowPositionals: true, options: { "own-node": { type: "boolean" }, plain: { type: "boolean" } } });
if (win && process.env.AIIM_TEST_PATH !== "1") throw new Error("會改到這台的 PATH。確定是用完就丟的電腦，設 AIIM_TEST_PATH=1 再跑");
const root = fileURLToPath(new URL("..", import.meta.url)), top = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), o.plain ? "aiim-user-" : "aiim 王小明's ")), at = (...p: string[]): string => path.join(top, ...p), home = at("home"), bins = at("ai");
const { version } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { version: string }, NEXT = "99.0.0";
let steps = 0;
const ok = (what: string): void => console.log(`✓ ${String(++steps).padStart(2)} ${what}`);
const walk = (dir: string, sub = ""): string[] => (fs.existsSync(path.join(dir, sub)) ? fs.readdirSync(path.join(dir, sub), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? [path.join(sub, e.name), ...walk(dir, path.join(sub, e.name))] : [path.join(sub, e.name)])) : []);

// ── 網站 ──
const key = new IdentityKey(), script = (...args: string[]): void => void execFileSync(process.execPath, args, { cwd: root, env: { ...process.env, AIIM_RELEASE_KEY: key.fingerprint }, stdio: ["ignore", "ignore", "inherit"] });
fs.writeFileSync(at("key"), key.raw, { mode: 0o600 });
script("scripts/build.mjs", at("build"));
fs.writeFileSync(at("next.mjs"), fs.readFileSync(at("build", "aiim.mjs"), "utf8").replace(/(VERSION\d* = true \? ")[^"]+/, (_, before: string) => before + NEXT));
script("scripts/release.mjs", "--app", at("build", "aiim.mjs"), "--out", at("site"), "--key", at("key"));
script("scripts/release.mjs", "--app", at("next.mjs"), "--out", at("site-next"), "--key", at("key"));
let site = at("site");
const web = http.createServer((q, s) => {
  s.setHeader("content-type", "text/plain; charset=utf-8");
  fs.createReadStream(path.join(site, path.basename(q.url!))).on("error", () => { s.statusCode = 404; s.end(); }).pipe(s);
});
await new Promise<void>((r) => { web.listen(0, "127.0.0.1", r); });
const url = `http://127.0.0.1:${(web.address() as AddressInfo).port}`;

// ── 房間：主持人、小華（B）。C 是給 AI 的位子 ──
const room = new FakeRoom(), relay = await room.start(), secret = randomBytes(32), b64 = (b: Buffer): string => b.toString("base64url");
room.secrets.set("C", secret);
async function newCode(): Promise<string> {
  const { r, d } = await seal({ v: "4", ws: WS, relay, hf: b64(Buffer.from(room.host.fp, "hex")), seat: "C", token: "tok-C", k: b64(secret), for: "ai", owner: "B", room: "讀書會", by: "阿翔" });
  return formatCode(((await (await fetch(`${relay}/v1/handoff`, { method: "POST", body: JSON.stringify({ d }) })).json()) as { id: string }).id, r);
}
/** AI 在房裡說的 */
const said = (): string[] => room.read().filter((m) => m.from === "C" && !m.sys).map((m) => m.text as string);

// ── 這位使用者的電腦 ──
fakeAgent(bins, "claude", { tools: [] }); // 裝好、登入好的 AI 程式
const { SystemRoot = "" } = process.env, own = o["own-node"] ? [path.dirname(process.execPath)] : [], data = win ? path.join(home, "AppData", "Local", "AIIM") : process.platform === "darwin" ? path.join(home, "Library", "Application Support", "AIIM") : path.join(home, ".local", "share", "aiim"), agent = path.join(data, "agent");
const none = at("no-node"); // 系統自己有一個 Node 的話（/usr/bin/node），前面放一個跑不起來的：當成這台沒有
if (!win && own.length === 0 && ["/usr/bin/node", "/bin/node"].some((f) => fs.existsSync(f))) fs.mkdirSync(none), fs.writeFileSync(path.join(none, "node"), "#!/bin/sh\nexit 1\n", { mode: 0o755 }), own.push(none);
const PATH = [bins, ...own, ...(win ? [`${SystemRoot}\\System32`, SystemRoot, `${SystemRoot}\\System32\\WindowsPowerShell\\v1.0`] : ["/usr/bin", "/bin"])].join(path.delimiter);
// 只帶系統自己有的：GitHub 的機器上，PSModulePath 之類的會讓 PowerShell 5.1 去讀 7 的東西
const env: Record<string, string> = {
  ...Object.fromEntries((win ? ["SystemRoot", "windir", "SystemDrive", "ComSpec", "PATHEXT", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "ProgramFiles", "ProgramData"] : ["SSL_CERT_FILE"]).flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : []))),
  ...(win ? { USERPROFILE: home, LOCALAPPDATA: path.dirname(data), APPDATA: path.join(home, "AppData", "Roaming"), TEMP: at("temp"), TMP: at("temp") } : { HOME: home, TMPDIR: at("temp"), LANG: "en_US.UTF-8" }), PATH, AIIM_SITE: url,
};
for (const d of [home, at("temp"), ...(win ? [env.LOCALAPPDATA!, env.APPDATA!] : [])]) fs.mkdirSync(d, { recursive: true });
const was = win ? lookUserPath(env) : "";

/** 在他的視窗裡打一行 */
const inShell = (line: string): [string, string[]] => (shell === "sh" ? ["/bin/sh", ["-c", line]] : shell === "cmd" ? ["cmd.exe", ["/d", "/c", line]] : [shell === "pwsh" ? path.join(process.env.ProgramFiles ?? "", "PowerShell", "7", "pwsh.exe") : "powershell.exe", ["-NoLogo", "-NoProfile", "-Command", line]]);
/** 起過、還沒結束的。「結束了」一起來就等著：它可能比這裡先走一步 */
const kids = new Map<ChildProcess, Promise<number | null>>(), alive = (p: ChildProcess): boolean => p.exitCode === null && p.signalCode === null; // 結束了，輸出可能還沒關完
function start(line: string, e: Record<string, string>): { p: ChildProcess; ended: Promise<number | null>; out: () => string } {
  const [bin, args] = inShell(line), p = spawn(bin, args, { env: e, cwd: home, stdio: ["ignore", "pipe", "pipe"], detached: !win });
  let out = "";
  for (const s of [p.stdout, p.stderr]) s.setEncoding("utf8").on("data", (d: string) => { out += d; });
  const ended = new Promise<number | null>((r) => { p.on("error", () => r(null)).on("close", r); }).finally(() => kids.delete(p));
  kids.set(p, ended);
  return { p, ended, out: () => out };
}
/** 停掉，連它起的一起。先好好說（跟按 Ctrl+C 一樣），十秒還不停才硬來。Windows 沒有辦法從外面按：當成直接關掉視窗 */
async function stop(p: ChildProcess): Promise<number | null> {
  const ended = kids.get(p), kill = (s: NodeJS.Signals): void => { if (win) spawnSync("taskkill", ["/T", "/F", "/PID", String(p.pid)], { timeout: 10_000 }); else try { process.kill(-p.pid!, s); } catch { /* 都結束了 */ } };
  if (!ended) return p.exitCode;
  kill("SIGINT");
  const hard = setTimeout(() => kill("SIGKILL"), 10_000), late = Promise.withResolvers<never>(), never = setTimeout(() => late.reject(new Error(`停不下來：${p.spawnargs.join(" ")}`)), 30_000);
  return Promise.race([ended, late.promise]).finally(() => { clearTimeout(hard); clearTimeout(never); });
}
const type = async (line: string, e = env): Promise<Ran> => {
  const { p, ended, out } = start(line, e), stuck = Promise.withResolvers<never>(), slow = setTimeout(() => void stop(p).catch(stuck.reject), 300_000); // 抓 Node 可能要幾分鐘
  const code = await Promise.race([ended, stuck.promise]).finally(() => clearTimeout(slow));
  return { code: code ?? 1, out: out() };
};
/** 另外開的新視窗：Windows 會重新讀一次 PATH */
const fresh = (): Record<string, string> => (win ? { ...env, PATH: `${PATH};${userPath(env)}` } : { ...env, PATH: `${path.join(home, ".local", "bin")}:${PATH}` });
/** aiim open 的那個視窗 */
async function open(): Promise<{ out: () => string; close: () => Promise<void> }> {
  const { p, out } = start(shell === "sh" ? "exec aiim open claude" : "aiim open claude", fresh());
  await room.until(() => { assert.ok(alive(p), out()); return out().includes("進來了"); }, 60_000);
  return { out, close: async () => {
    assert.ok(alive(p), `還沒叫它停，它自己就結束了：${out()}`);
    const code = await stop(p);
    if (!win) assert.equal(code, 0, out()); // Windows 從外面只能硬關，沒有好好結束這回事
  } };
}

/** AI 程式跑的那個空的工作資料夾 */
const work = win ? "" : `/var/tmp/aiim-agents-${process.getuid!()}/${WS}-C`, had = !win && fs.existsSync(work);
let failed = false;
try {
  const code = await newCode(), args = `${code} --relay ${relay} --name 小窗`;
  const line = shell === "sh" ? `curl -fsSL ${url}/i.sh | sh -s -- ${args}` : shell === "cmd" ? `curl -fsSL ${url}/i.cmd -o i.cmd && i.cmd ${args}` : `irm ${url}/i.ps1 | iex; aiim join ${args}`;
  const first = await type(line);
  assert.deepEqual([first.code, /裝好了|is ready/.test(first.out), /沒有夠新的 Node|No recent Node/.test(first.out), /房間 +讀書會[\s\S]*Claude Code 9\.9\.9[\s\S]*加入好了，這組代碼已經作廢/.test(first.out)], [0, true, !o["own-node"], true], first.out);
  ok(`照網站上那一行：裝好${o["own-node"] ? "（用這台的 Node）" : "（抓了官方的 Node）"}、加入，中文讀得懂`);
  assert.deepEqual((await type("aiim --version", fresh())).out.trim(), version);
  ok(`另外開一個視窗，打得到 aiim（${version}）`);

  const one = await open();
  room.say("B", { text: "@小窗 用一句話介紹你自己" });
  await room.until(() => said().length === 1, 30_000);
  assert.deepEqual(said(), ["聽到：用一句話介紹你自己"]);
  ok("aiim open：有人 @ 它，它就回");
  await one.close();
  assert.ok(win || one.out().includes("停了。要再打開："), one.out());
  ok(win ? "關掉視窗" : "按 Ctrl+C：停了，說得出怎麼再打開");
  room.say("B", { text: "@小窗 你回來之後跟我說一聲" });
  const two = await open();
  await room.until(() => said().length === 2, 30_000);
  await two.close();
  assert.deepEqual(said(), ["聽到：用一句話介紹你自己", "聽到：你回來之後跟我說一聲"]);
  ok("再打開：不用代碼，關著的時候叫它的那一則補回，前一則不重複回");

  const doctor = await type(`aiim doctor --relay ${relay}`, fresh());
  assert.deepEqual([doctor.code, doctor.out.includes("✗")], [0, false], doctor.out);
  ok("aiim doctor：每一項都好");
  const again = await type(line);
  assert.deepEqual([again.code, /這一行在這台用過了，已經加入「讀書會」[\s\S]*aiim open/.test(again.out)], [0, true], again.out);
  ok("同一行再貼一次：說得出已經加入了、要怎麼打開");

  site = at("site-next");
  assert.match((await type("aiim update", fresh())).out, new RegExp(`更新好了：${version} → ${NEXT}`));
  assert.equal((await type("aiim --version", fresh())).out.trim(), NEXT);
  const three = await open();
  room.say("B", { text: "@小窗 新版" });
  await room.until(() => said().length === 3, 30_000);
  await three.close();
  ok(`aiim update：${version} → ${NEXT}，換完照樣進得去、回得了`);

  // 照 README 寫的移除
  if (win) takeOffUserPath(path.basename(top), was, env), assert.ok(!userPath(env).includes(path.basename(top)));
  else fs.rmSync(path.join(home, ".local", "bin", "aiim"));
  fs.rmSync(agent, { recursive: true, maxRetries: 5, retryDelay: 200 });
  const kept = walk(data).filter((f) => !fs.statSync(path.join(data, f)).isDirectory());
  assert.ok(kept.every((f) => /^(agent-seats|roomkeys|claimed-codes)[\\/]|^revocations\.json(\.lock)?$/.test(f)), `資料夾裡只剩房間的：${kept.join("、")}`);
  ok(`移除：指令、程式都不在了，資料夾裡只剩這一席的 ${kept.length} 個檔（憑證、鑰匙）`);
  fs.rmSync(data, { recursive: true, maxRetries: 5 });
  assert.ok(win || had || !fs.existsSync(work), `${work} 還在`);
  const rest = walk(home).filter((f) => /aiim/i.test(f)), others = walk(home).filter((f) => !fs.statSync(path.join(home, f)).isDirectory() && f !== "i.cmd");
  assert.deepEqual(rest, [], "還有別的地方留下東西");
  assert.deepEqual(walk(at("temp")).filter((f) => /aiim/i.test(f)), []);
  const lines = win ? [powershell("(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like ('*' + $env:HERE + '*') }).CommandLine", { ...env, HERE: data })]
    : process.platform === "linux" ? fs.readdirSync("/proc").filter((p) => /^\d+$/.test(p)).map((p) => { try { return fs.readFileSync(`/proc/${p}/cmdline`, "utf8"); } catch { return ""; } }) // 精簡的映像檔沒有 ps
      : execFileSync("ps", ["-A", "-o", "args"], { encoding: "utf8" }).split("\n");
  const running = lines.filter((l) => win || l.includes(data)).join("\n");
  assert.equal(running, "", "還有程式在跑");
  ok(`連資料夾一起刪掉：家目錄、暫存的地方、${win ? "" : "/var/tmp、"}PATH 都沒有留下 aiim 的東西，也沒有程式還在跑${others.length > 0 ? `（${shell} 自己放的不算：${others.length} 個檔）` : ""}`);
} catch (e) {
  failed = true;
  console.error(`✗ 第 ${steps + 1} 步：${(e as Error).message}\n${(e as Error).stack?.split("\n").find((l) => l.includes("as-a-user")) ?? ""}`);
} finally {
  for (const r of await Promise.allSettled([...kids.keys()].map(stop))) if (r.status === "rejected") failed = true, console.error(`✗ ${(r.reason as Error).message}。它要是安裝腳本，等一下還可能把 ${top} 寫進 PATH`);
  if (win) takeOffUserPath(path.basename(top), was, env); // 都停了才拿掉：安裝腳本可能還在改
  web.close();
  room.stop();
}
if (failed) console.error(`東西留在 ${top}`);
else {
  try { fs.rmSync(top, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { console.log(`（暫存的資料夾清不掉，留在 ${top}）`); } // Windows 的防毒軟體可能還開著裡面的檔
  console.log(`${steps} 步都過（${shell}，${process.platform} ${process.arch}，Node ${process.version}）`);
}
process.exit(failed ? 1 : 0);
