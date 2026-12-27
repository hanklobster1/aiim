// 照使用者的走法：貼代碼 → 進房 → 有人 @ 就回；當 MCP server 起來、用官方 client SDK 讀與送；一行一個 JSON。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { Json } from "../src/bytes.ts";
import { formatCode, readCode, seal, type Params } from "../src/net/handoff.ts";
import type { Invite } from "../src/net/invite.ts";
import { safetyCode } from "../src/seat/safety-code.ts";
import { sweepClaimed } from "../src/setup/claimed.ts";
import { readInvitation } from "../src/setup/join.ts";
import { agree, question } from "../src/setup/terminal.ts";
import { CLI, aiim, exec } from "./cli.ts";
import { fakeAgent } from "./fake-agent.ts";
import { FakeRoom, WS } from "./fake-room.ts";

const [bin, app] = CLI;

test("問要不要：Enter、好＝要；不要、否、取消、q、Ctrl+C、Ctrl+D＝不要；看不懂的再問一次", async () => {
  /** 一個一個打。asked＝問了幾次 */
  const say = async <T>(ask: (io: { input: PassThrough; output: PassThrough; terminal: boolean }) => Promise<T>, ...typed: string[]): Promise<T> => {
    const input = new PassThrough(), got = ask({ input, output: new PassThrough().resume(), terminal: true });
    for (const t of typed) await new Promise((r) => { setTimeout(r, 30); }), input.write(t);
    return Promise.race([got, new Promise<never>((_, no) => { setTimeout(() => no(new Error(`打了 ${JSON.stringify(typed)}，還在問`)), 1_000); })]);
  };
  const a = (...typed: string[]): Promise<boolean> => say((io) => agree("要嗎？", io), ...typed);
  assert.deepEqual(await Promise.all(["\r", "y\r", " 好。\r", "ＯＫ\r"].map((t) => a(t))), [true, true, true, true]);
  assert.deepEqual(await Promise.all(["n\r", "N\r", "不要\r", "否\r", "取消\r", "q\r", "\u0003", "\u0004"].map((t) => a(t))), Array.from({ length: 8 }, () => false));
  assert.deepEqual([await a("先等等\r", "不要\r"), await a("？\r", "\r"), await a("…\r", "n\r"), await a("。\r", "n\r")], [false, true, false, false]);
  assert.equal(await say((io) => question("名字？", io), "\u0003"), undefined);
});

interface Home { r: FakeRoom; url: string; env: Record<string, string>; roomFile: string; params: Params }
async function home(t: TestContext): Promise<Home> {
  const r = new FakeRoom();
  t.after(() => r.stop());
  const url = await r.start(), dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiim cli 王%PATH%&x-")), secret = randomBytes(32), key = (b: Buffer): string => b.toString("base64url"); // 有空白、中文、% 與 & 的資料夾也要能用
  r.secrets.set("C", secret);
  const params = { v: "4", ws: WS, relay: url, hf: key(Buffer.from(r.host.fp, "hex")), seat: "C", token: "tok-C", k: key(secret), for: "ai", owner: "B", room: "讀書會", by: "阿翔" };
  return { r, url, params, env: { ...(process.env as Record<string, string>), AIIM_DATA_DIR: dir, PATH: "", ANTHROPIC_BASE_URL: "" }, roomFile: path.join(dir, "agent-seats", `${WS}-C`, "room.json") };
}
/** 邀請頁那一邊：加密、交給伺服器、組出代碼 */
async function codeFor({ url, params }: Home): Promise<string> {
  const { r, d } = await seal(params), res = await fetch(`${url}/v1/handoff`, { method: "POST", body: JSON.stringify({ d }) });
  return formatCode(((await res.json()) as { id: string }).id, r);
}
async function joined(t: TestContext): Promise<Home> {
  const h = await home(t), link = `aiim://join?${new URLSearchParams(h.params).toString()}`;
  assert.equal((await aiim(["join", link, "--name", "小明"], h.env)).code, 0);
  return h;
}

test("檔案寫不進去、權限不對：說得出是哪一個檔，不是印一串程式碼", { skip: process.platform === "win32" }, async (t) => {
  const h = await home(t), code = await codeFor(h), dir = h.env.AIIM_DATA_DIR!;
  fs.chmodSync(dir, 0o500);
  const full = await aiim(["join", code, "--relay", h.url], h.env);
  fs.chmodSync(dir, 0o700);
  assert.deepEqual([full.code, /寫不進去[\s\S]*agent-seats/.test(full.out), /\n\s+at /.test(full.out)], [2, true, false], full.out);
  assert.equal((await aiim(["join", code, "--relay", h.url], h.env)).code, 0, "代碼還沒領，照樣能用");
  fs.writeFileSync(path.join(path.dirname(h.roomFile), "identity.v4"), "短", { mode: 0o600 });
  const broken = await aiim(["--workspace-agent", "--room-config", h.roomFile], h.env);
  assert.deepEqual([/席位私鑰格式不對/.test(broken.out), /\n\s+at /.test(broken.out)], [true, false], broken.out);
});

test("join：領代碼、換掉憑證、存好；用過的代碼說得出是什麼時候用掉的", async (t) => {
  const h = await home(t), code = await codeFor(h), { out } = await aiim(["join", code, "--relay", h.url, "--name", "小明"], h.env);
  assert.match(out, /讀書會[\s\S]*阿翔[\s\S]*C，給 AI 的[\s\S]*加入好了/);
  const room = JSON.parse(fs.readFileSync(h.roomFile, "utf8")) as Json, token = fs.readFileSync(room.tokenFile as string, "utf8").trim();
  assert.deepEqual([room.seat, room.name, room.expectHostFP, room.inviteKey, room.ownerSeat, (room.card as Json).ownerSeat], ["C", "小明", h.r.host.fp, h.params.k, undefined, "B"], "主人坐哪一席只寫進名片，不因此聽他的");
  assert.ok(token !== "tok-C" && token.length === 43 && !out.includes(token) && !out.includes(h.params.k!), "憑證換過了，也沒有印出來");
  assert.deepEqual(fs.readdirSync(path.dirname(h.roomFile)).filter((f) => f !== "lock").sort(), ["room.json", "token"]);
  // 接下來要打的，照著打要打得到：~/.local/bin 不一定在 PATH 上
  const next = (o: string): string | undefined => /打：\n +(.+ open)$/m.exec(o)?.[1], bins = path.join(h.env.AIIM_DATA_DIR!, "on path");
  if (process.platform !== "win32") {
    assert.equal(next(out), "~/.local/bin/aiim open");
    fs.mkdirSync(bins);
    fs.writeFileSync(path.join(bins, "aiim"), "");
  }
  const again = await home(t);
  assert.equal(next((await aiim(["join", await codeFor(again), "--relay", again.url, "--name", "小明"], { ...again.env, PATH: bins })).out), "aiim open");
  const fails = (args: string[]): Promise<string> => aiim(args, h.env).then((r) => `${r.code} ${r.out}`);
  assert.match(await fails(["join", code, "--relay", h.url]), /^0 這一行在這台用過了，已經加入「讀書會」。\n要讓它進房，打：\n +\S*aiim open\n$/);
  assert.match(await fails(["join", formatCode("00000000", "0".repeat(26)), "--relay", h.url]), /^2 沒有這組代碼.*對一下.*邀請頁.*＋agent/);
  const link = `aiim://join?${new URLSearchParams(h.params).toString()}`, elsewhere = await aiim(["join", link], { ...h.env, AIIM_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "aiim-other-")) });
  assert.match(`${elsewhere.code} ${elsewhere.out}`, /^2 [\s\S]*\n這條連結已經用過了/, "別台電腦拿同一條來");
  assert.match(await fails(["join", link]), /^0 [\s\S]*加入好了/, "同一台再貼一次：本來就坐著");
  assert.equal(fs.readFileSync(room.tokenFile as string, "utf8").trim(), token, "原本的不動");
  assert.match(await fails(["join", `aiim://join?${new URLSearchParams({ ...h.params, hf: Buffer.alloc(32, 9).toString("base64url") }).toString()}`]), /不是同一位/);
  assert.match(await fails(["join", "https://example.com"]), /^2 這不是有效的代碼.*邀請頁.*＋agent/);
  assert.match(await fails(["join"]), /^2 後面要接/);
});

test("一次性代碼：看完先關掉、打錯幾個字，在這台再貼一次還打得開；別台不行。加入之後就換成記哪一席", async (t) => {
  const h = await home(t), root = h.env.AIIM_DATA_DIR!, code = await codeFor(h), file = path.join(root, "claimed-codes", `${readCode(code)!.id}.json`), read = (c: string, at = root): Promise<Invite> => readInvitation(c, new URL(h.url), "t", at);
  const other = (i: number): string => code.slice(0, i) + (code[i] === "Z" ? "Y" : "Z") + code.slice(i + 1);
  await assert.rejects(read(other(3)), /沒有這組代碼.*對一下/, "編號打錯：代碼沒有用掉");
  await assert.rejects(read(other(code.length - 1)), /解不開.*對一下，再貼一次就好/, "後面打錯：領走了");
  h.r.stop(); // 這之後都不用再問伺服器
  assert.deepEqual([(await read(code)).token, (await read(code.toLowerCase())).seat], ["tok-C", "C"]);
  const kept = fs.readFileSync(file, "utf8");
  assert.deepEqual([kept.includes("tok-C"), kept.includes(h.params.k!), kept.includes(code.slice(-5)), process.platform === "win32" || (fs.statSync(file).mode & 0o777) === 0o600], [false, false, false, true]);
  const now = Date.now(), put = (id: string, x: object): void => fs.writeFileSync(path.join(root, "claimed-codes", `${id}.json`), JSON.stringify(x), { mode: 0o600 }), left = (): string[] => (sweepClaimed(root), fs.readdirSync(path.join(root, "claimed-codes")).sort());
  put("AAAAAAAA", { at: now - 25 * 3_600_000, d: "x" }), put("BBBBBBBB", { at: now - 23 * 3_600_000, d: "x" }), put("CCCCCCCC", { at: now, seat: "gone-C" }), put("DDDDDDDD", { at: 1, seat: "here-C" }), put("EEEEEEEE", { at: now, seat: "../.." });
  fs.mkdirSync(path.join(root, "agent-seats", "here-C"), { recursive: true });
  assert.deepEqual(left(), [path.basename(file), "BBBBBBBB.json", "DDDDDDDD.json"].sort());
});

test("一次性代碼：別台領走的說得出來；加入過、那一席後來刪掉了，就不再說已經加入", async (t) => {
  const h = await home(t), code = await codeFor(h), run = (env = h.env): Promise<string> => aiim(["join", code, "--relay", h.url, "--name", "小明"], env).then((r) => `${r.code} ${r.out}`);
  assert.match(await run(), /^0 [\s\S]*沒找到。加入之後，還要裝一個[\s\S]*Claude Code +https[\s\S]*讓它進房的話[\s\S]*加入好了/, "沒有 AI 程式：加入之前就說");
  assert.match(await run({ ...h.env, AIIM_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "aiim-other-")) }), /^2 這組代碼在 .+ 用過了，一組只能在一台電腦用。要改在這台用的話.*＋agent.*不是你用的話/);
  assert.match(await run(), /^0 這一行在這台用過了/);
  fs.rmSync(path.dirname(h.roomFile), { recursive: true });
  assert.match(await run(), /^2 這組代碼在 .+ 用過了，一組只能在一台電腦用/);
});

test("Gemini CLI 沒有 API 金鑰：還沒加入就說怎麼設，位子留著；設好再貼同一行就加入。金鑰存在它裡面的也算", async (t) => {
  if (process.platform === "win32") return t.skip("假的程式是 sh 寫的");
  const h = await home(t), bins = path.join(h.env.AIIM_DATA_DIR!, "bin"), code = await codeFor(h), go = (env: Record<string, string>): Promise<string> => aiim(["join", code, "--relay", h.url, "--name", "小明"], { ...h.env, PATH: `${bins}:/usr/bin:/bin`, ...env }).then((r) => `${r.code} ${r.out}`);
  fs.mkdirSync(bins, { recursive: true });
  fs.writeFileSync(path.join(bins, "gemini"), `#!/bin/sh\n[ "$1" = --version ] && { echo 0.74.1; exit 0; }\n[ -n "$GEMINI_API_KEY$STORED" ] || exit 41\ncat > /dev/null\n`, { mode: 0o755 });
  const no = await go({ GEMINI_API_KEY: "" });
  assert.match(no, /^1 [\s\S]*Gemini CLI 0\.74\.1（還要設 API 金鑰才能用）[\s\S]*aistudio\.google\.com\/apikey[\s\S]*GEMINI_API_KEY[\s\S]*再貼一次同一行[\s\S]*還沒有加入/);
  assert.doesNotMatch(no, /加入好了|讓它進房的話/);
  assert.ok(!fs.existsSync(h.roomFile));
  assert.match(await go({ STORED: "1", GEMINI_API_KEY: "" }), /^0 [\s\S]*Gemini CLI 0\.74\.1\n[\s\S]*加入好了/);
  const other = await home(t), line = await codeFor(other), only = await aiim(["setup", line, "--relay", other.url], { ...other.env, PATH: `${bins}:/usr/bin:/bin`, GEMINI_API_KEY: "" });
  assert.match(`${only.code} ${only.out}`, /^0 [\s\S]*加入好了[\s\S]*設定檔：.+room\.json/, "只要設定檔（接自己的程式）的，不看這個");
  assert.doesNotMatch(only.out, /這台電腦上的 AI|讓它進房的話|還要裝一個/, "接自己的程式：不用裝我們認得的那幾種 AI，也不是照那些規矩回話");
  const twice = await aiim(["setup", line, "--relay", other.url], { ...other.env, PATH: `${bins}:/usr/bin:/bin`, GEMINI_API_KEY: "x" });
  assert.match(`${twice.code} ${twice.out}`, /^0 [\s\S]*在這台用過了[\s\S]*設定檔：.+room\.json/, "再打一次同一行：一樣只印設定檔在哪，不打開");
  assert.doesNotMatch(twice.out, /要讓它進房|進來了/);
  fs.writeFileSync(path.join(bins, "gemini"), `#!/bin/sh\n[ "$1" = --version ] && { echo 0.74.1; exit 0; }\nexit 1\n`, { mode: 0o755 }); // 它那邊一時連不上：不算沒有金鑰
  const busy = await home(t), sure = await aiim(["join", await codeFor(busy), "--relay", busy.url], { ...busy.env, PATH: `${bins}:/usr/bin:/bin`, GEMINI_API_KEY: "" });
  assert.match(`${sure.code} ${sure.out}`, /^0 [\s\S]*Gemini CLI 0\.74\.1\n[\s\S]*加入好了/);
  fs.writeFileSync(path.join(bins, "gemini"), `#!/bin/sh\n[ "$1" = --version ] && { echo 0.74.1; exit 0; }\nexit 41\n`, { mode: 0o755 });
  const p = await aiim(["open"], { ...h.env, PATH: `${bins}:/usr/bin:/bin`, GEMINI_API_KEY: "" });
  assert.match(`${p.code} ${p.out}`, /^1 [\s\S]*要用 API 金鑰[\s\S]*再打一次/);
});

test("aiim setup：領到了、伺服器剛好沒有回應：兩次都說還沒加入完，不說已經加入", async (t) => {
  const h = await home(t), code = await codeFor(h), run = (): Promise<string> => aiim(["setup", code, "--relay", h.url], h.env).then((r) => `${r.code} ${r.out}`);
  h.r.answers = [{ path: /\/token$/, status: 503, body: { error: "workspace_unavailable" } }];
  for (const out of [await run(), await run()]) {
    assert.match(out, /^0 [\s\S]*還沒加入完[\s\S]*接著做完[\s\S]*設定檔：.+room\.json/);
    assert.doesNotMatch(out, /加入好了|已經加入/);
  }
});

test("印的字都寫完才結束：收的那一邊慢，錯誤訊息的最後一行也不會不見", { skip: process.platform === "win32" && "Windows 的管線是同步寫的" }, async () => {
  const clog = `data:text/javascript,${encodeURIComponent('process.stderr.write("x".repeat(600000) + "\\n");')}`; // 先把管線塞滿
  const p = spawn(bin, ["--import", clog, app, "setup", "--bad-flag"], { stdio: ["ignore", "ignore", "pipe"] });
  await new Promise((r) => { setTimeout(r, 1_500); }); // 它早就要結束了
  let out = "";
  p.stderr!.setEncoding("utf8").on("data", (d: string) => { out += d; });
  const [code] = await once(p, "close") as [number];
  assert.deepEqual([code, out.lastIndexOf("x\n"), out.slice(600_000).includes("--bad-flag")], [2, 599_999, true], out.slice(600_000));
  // 收得很慢、可是一直在收：超過五秒也等。完全沒有在收的：五秒就走，不會一直掛著
  const slow = spawn(bin, ["--import", clog, app, "setup", "--bad-flag"], { stdio: ["ignore", "ignore", "pipe"] }), began = Date.now(), gone = once(slow, "exit").then(() => Date.now() - began);
  let all = "";
  for await (const d of slow.stderr!) all += String(d), await new Promise((r) => { setTimeout(r, 1_200); });
  assert.deepEqual([(await gone) > 5_000, all.length > 600_000, all.slice(600_000).includes("--bad-flag")], [true, true, true], `${await gone} 毫秒、${all.length} 個字`);
  const deaf = spawn(bin, ["--import", clog, app, "setup", "--bad-flag"], { stdio: ["ignore", "ignore", "pipe"] }), from = Date.now(), [end] = await once(deaf, "exit") as [number];
  assert.ok(end === 2 && Date.now() - from < 15_000, `${end} ${Date.now() - from}`);
});

test("aiim open：一開始就連不上伺服器，十秒後說還連不上、要打什麼", async (t) => {
  const h = await home(t);
  fakeAgent(path.join(h.env.AIIM_DATA_DIR!, "bin"), "claude", { tools: [] });
  await aiim(["join", await codeFor(h), "--relay", h.url, "--name", "小明"], h.env);
  h.r.stop();
  const p = spawn(bin, [app, "open"], { env: { ...h.env, PATH: path.join(h.env.AIIM_DATA_DIR!, "bin") } });
  t.after(() => p.kill());
  let out = "";
  p.stdout.setEncoding("utf8").on("data", (d: string) => { out += d; });
  for (let i = 0; i < 100 && !out.includes("還連不上"); i++) await new Promise((r) => { setTimeout(r, 200); });
  assert.match(out, /安全碼[\s\S]*還連不上伺服器，會一直試.*aiim doctor/);
});

test("這台的 Node 做不到加密要的（24.15 以前、整個 25 版）：一開始就說，什麼都不做，代碼沒有用掉", async (t) => {
  const h = await home(t), code = await codeFor(h), dir = h.env.AIIM_DATA_DIR!, old = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aiim-old-")), "old.mjs");
  fs.writeFileSync(old, `import crypto from "node:crypto"; import { syncBuiltinESMExports } from "node:module"; const was = crypto.createPrivateKey;
crypto.createPrivateKey = (k) => { if (String(k?.format).startsWith("raw")) throw new TypeError("The property 'options.format' is invalid. Received '" + k.format + "'"); return was(k); }; syncBuiltinESMExports();`);
  const run = (...args: string[]) => exec(bin, ["--import", pathToFileURL(old).href, app, ...args], h.env), join = ["join", code, "--relay", h.url, "--name", "小明"];
  for (const args of [join, ["open"], ["doctor", "--relay", h.url], ["--version"], ["--workspace-agent", "--room-config", h.roomFile], ["--workspace-mcp", "--room-config", h.roomFile]]) {
    const { code: status, out } = await run(...args);
    assert.deepEqual([status, /^這台的 Node（v[\d.]+）不行[^]*24\.15[^]*i\.(sh|ps1)/.test(out), out.includes("options.format")], [2, true, false], `${args[0]}：${out}`);
  }
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal((await aiim(join, h.env)).code, 0);
});

test("join：換憑證的時候剛好連不上，打開的時候會自己補", async (t) => {
  const h = await home(t);
  h.r.answers = [{ path: /\/token$/, status: 503, body: { error: "workspace_unavailable" } }];
  assert.match((await aiim(["join", `aiim://join?${new URLSearchParams(h.params).toString()}`, "--name", "小明"], h.env)).out, /等一下會自動補完/);
  const p = spawn(bin, [app, "--workspace-agent", "--room-config", h.roomFile], { env: h.env, stdio: ["pipe", "ignore", "ignore"] });
  t.after(() => p.kill());
  p.stdin.write('{"cmd":"send","text":"補好了"}\n');
  await h.r.until(() => h.r.read().some((m) => m.text === "補好了"));
  await h.r.until(() => !fs.readFileSync(h.roomFile, "utf8").includes("tok-C"));
});

test("open：有人 @ 就起一次 AI 程式、把它說的貼回去", async (t) => {
  const h = await joined(t), bins = path.join(h.env.AIIM_DATA_DIR!, "bin");
  fakeAgent(bins, "claude", { tools: [] });
  const p = spawn(bin, [app, "open"], { env: { ...h.env, PATH: bins, CLAUDECODE: "1" }, stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => p.kill());
  let out = "";
  for (const s of [p.stdout, p.stderr]) s.on("data", (d) => { out += String(d); });
  await h.r.until(() => out.includes("進來了"));
  assert.ok(out.includes(`安全碼：${safetyCode(h.r.turns.at(-1)!.seats.find((s) => s.s === "C")!.id)}`), "App 請主人看這裡印的那一串");
  h.r.say("B", { text: "沒有叫它" });
  const asked = h.r.say("B", { text: "@小明 幾點集合？" }), mid = h.r.read().find((m) => m.seq === asked)!.mid;
  const said = await h.r.until(() => h.r.read().find((m) => m.from === "C" && !m.sys));
  assert.deepEqual([said.text, said.replyTo, said.ai], ["聽到：幾點集合？", mid, true]);
  const card = h.r.read().find((m) => m.sys === "profile" && m.from === "C")!.card as Json;
  assert.deepEqual([card.vendor, card.tools, card.kind, card.ownerSeat], ["claude-code", "none", "agent", "B"]);
  await h.r.until(() => /@小明 幾點集合？ → 回了/.test(out));
  assert.ok(fs.existsSync(path.join(h.env.AIIM_DATA_DIR!, "roomkeys", `${WS}.C.room`)), "鑰匙檔放在指定的資料夾，不是預設的那一個");
  p.kill("SIGINT");
  assert.deepEqual(await once(p, "exit"), process.platform === "win32" ? [null, "SIGINT"] : [0, null]);
  assert.equal((JSON.parse(fs.readFileSync(h.roomFile, "utf8")) as Json).agent, "claude");
  if (process.platform !== "win32") assert.ok(!fs.existsSync(`/var/tmp/aiim-agents-${process.getuid!()}/${WS}-C`), "AI 跑的那個空資料夾不留著");
});

test("open：開著的時候房間結束了：不說「要再打開」", async (t) => {
  const h = await joined(t), bins = path.join(h.env.AIIM_DATA_DIR!, "bin");
  fakeAgent(bins, "claude", { tools: [] });
  const p = spawn(bin, [app, "open"], { env: { ...h.env, PATH: bins }, stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => p.kill());
  let out = "";
  p.stdout.setEncoding("utf8").on("data", (d: string) => { out += d; });
  await h.r.until(() => out.includes("進來了"));
  h.r.refuse = Array.from({ length: 3 }, () => ({ status: 403, headers: { "x-aiim-ended": "revoked:member_removed" } }));
  h.r.drop("C");
  assert.equal((await once(p, "exit"))[0], 3);
  assert.match(out, /移出這間房了。要再進去，請他再給一條邀請\n停了。\n$/);
});

test("open：它手上有工具就不用它，在房裡說一聲", async (t) => {
  const h = await joined(t), bins = path.join(h.env.AIIM_DATA_DIR!, "bin");
  fakeAgent(bins, "claude", { tools: ["Bash"] });
  const p = spawn(bin, [app, "open", "claude"], { env: { ...h.env, PATH: bins, ANTHROPIC_BASE_URL: "https://llm.example/v1" }, stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => p.kill());
  let out = "";
  p.stdout.on("data", (d) => { out += String(d); });
  await h.r.until(() => out.includes("進來了"));
  h.r.say("B", { text: "@C 跑個指令" });
  assert.equal((await once(p, "exit"))[0], 1);
  assert.match(out, /沒有鎖住：它手上有工具（Bash）/);
  assert.match(out, /這台設了 ANTHROPIC_BASE_URL/);
  assert.equal((h.r.read().find((m) => m.sys === "profile" && m.from === "C")!.card as Json).vendor, "custom:llm.example", "話是交給那一台的");
  assert.ok(!fs.existsSync(path.join(bins, "answered")), "還沒回話就停掉了");
  assert.deepEqual(h.r.read().filter((m) => m.from === "C" && !m.sys).map((m) => [m.notice, (m.text as string).startsWith("（自動告知）")]), [[true, true]]);
});

for (const era of ["legacy", "auto"] as const) {
  test(`MCP（client 的版本協商：${era}）：讀、等、送`, async (t) => {
    const { r, roomFile, env } = await joined(t);
    const client = new Client({ name: "stub", version: "0" }, { versionNegotiation: { mode: era } });
    await client.connect(new StdioClientTransport({ command: bin, args: [app, "--workspace-mcp", "--room-config", roomFile, "--owner-seat", "A"], env, stderr: "ignore" }));
    t.after(() => client.close());
    const call = async (name: string, args: Json = {}): Promise<Json> => JSON.parse(((await client.callTool({ name, arguments: args })).content as { text: string }[])[0]!.text) as Json;
    assert.deepEqual((await client.listTools()).tools.map((x) => x.name), ["aiim_room", "aiim_read", "aiim_wait", "aiim_send"]);
    assert.match(client.getInstructions() ?? "", /小明/);
    const sent = await call("aiim_send", { text: "MCP 說的" });
    assert.equal(sent.ok, true);
    assert.equal(r.read().find((m) => m.text === "MCP 說的")?.ai, true);
    const waiting = call("aiim_wait", { timeout_sec: 20 });
    const seq = r.say("A", { text: "@C 收到嗎" });
    const got = (await waiting).messages as Json[];
    assert.deepEqual([got[0]!.seq, got[0]!.from_owner, got[0]!.for_me], [seq, true, true]);
    const room = await call("aiim_room");
    assert.deepEqual([room.e2e, "e2e_required" in room], [true, false]);
    assert.equal(((await call("aiim_read", { since_seq: seq - 1 })).messages as Json[]).length, 1);
    assert.equal(((await call("aiim_send", { text: " " })).error as Json).code, "invalid_argument");
    r.refuse = [{ status: 426, headers: { "x-aiim-min-client": "9" } }];
    r.drop("C");
    const last = await call("aiim_wait", { timeout_sec: 20 }), now = await call("aiim_room");
    assert.deepEqual([last.needs_update, last.room_ended, now.needs_update, now.room_ended, now.room_ended_reason], [true, undefined, "client_too_old", false, undefined], "房間還在，只是這一版太舊");
    assert.match(((await call("aiim_send", { text: "x" })).error as Json).what_to_do as string, /has to be updated/);
  });
}

test("stdio：一行一個 JSON，stdin 關掉就收工", async (t) => {
  const { r, roomFile, env } = await joined(t);
  const p = spawn(bin, [app, "--workspace-agent", "--room-config", roomFile], { env, stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => p.kill());
  const lines: Json[] = [];
  createInterface({ input: p.stdout }).on("line", (l) => lines.push(JSON.parse(l) as Json));
  p.stdin.write(`${JSON.stringify({ cmd: "send", id: "1", text: "外掛說的", idem: "k" })}\n不是 JSON\n`);
  await r.until(() => lines.find((l) => l.type === "sent" && l.id === "1"));
  await r.until(() => lines.find((l) => l.type === "error" && l.code === "bad_json"));
  r.say("B", { text: "@C 嗨" });
  const m = await r.until(() => lines.find((l) => l.type === "message" && l.seat === "B"));
  p.stdin.write(`${JSON.stringify({ cmd: "frame", id: "2", targetSeq: m.seq })}\n`);
  assert.match((await r.until(() => lines.find((l) => l.type === "frame"))).user as string, /<msg seq="\d+" seat="B"/);
  p.stdin.end();
  assert.deepEqual(await once(p, "exit"), [0, null]);
});

test("stdio：這一版太舊，伺服器不收了：說要更新，結束碼是 4，不說成房間結束", async (t) => {
  const { r, roomFile, env } = await joined(t);
  r.refuse = [{ status: 426, headers: { "x-aiim-min-client": "9" } }];
  const { code, out } = await exec(bin, [app, "--workspace-agent", "--room-config", roomFile], env, undefined, true), done = out.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as Json).find((l) => l.type === "done");
  assert.deepEqual([code, done?.reason, /aiim update/.test(String(done?.message))], [4, "client_too_old", true], out);
});
