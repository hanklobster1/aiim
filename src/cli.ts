#!/usr/bin/env node
import fs from "node:fs";
import { parseArgs } from "node:util";
import { AgentError } from "./agents/run.ts";
import { UsageError } from "./config.ts";
import { supported } from "./crypto/suite1.ts";
import { relayURL } from "./net/invite.ts";
import { useSystemNetwork } from "./net/system.ts";
import { INSTALL_LINE, RELAY } from "./site.ts";
import { FileError, isWindows } from "./state/files.ts";

declare const __VERSION__: string;
const VERSION = typeof __VERSION__ === "string" ? __VERSION__ : "0.0.0";
const USAGE = `用法：
  aiim join [代碼或邀請連結] [--name 名字]   加入一間房（代碼在邀請頁按「產生指令」，或在 AIIM 按「＋agent」）
  aiim open [claude｜codex｜opencode｜gemini]  讓這台的 AI 進房。視窗開著它才在
  aiim doctor                                檢查：連不連得上、時間準不準、檔案權限、有哪些 AI
  aiim update                                換成新版
給程式用的：
  aiim setup [代碼或邀請連結]                只加入、存好設定檔，不打開
  aiim --workspace-mcp --room-config <檔>    當 MCP server
  aiim --workspace-agent --room-config <檔>  一行一個 JSON（Hermes、OpenClaw 外掛、自己寫的程式）
  aiim --version`;

/** stderr。client 先關掉管線時寫不出去就算了 */
const log = (door: string) => (line: string): void => { process.stderr.write(`[${new Date().toISOString()}] [${door}] ${line}\n`); };

async function main([command, ...args]: string[]): Promise<number> {
  // 先看，再做別的：代碼領了就不能再用
  if (!supported()) throw new UsageError(`這台的 Node（${process.version}）不行：做不到 AIIM 的加密，所以什麼都還沒做。要 24.15 以上的 24 版，或 26 以上（25 不行）。\n不想自己換的話，貼這一行，會抓一份能用的放在自己的資料夾：\n  ${INSTALL_LINE}`);
  useSystemNetwork();
  switch (command) {
    case "--workspace-mcp": return (await import("./doors/mcp.ts")).runMcp(args, process.env, VERSION, log("mcp"));
    case "--workspace-agent": return (await import("./doors/stdio.ts")).runStdio(args, process.env, VERSION, log("agent"));
    case "join": case "setup": case "doctor": {
      const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { name: { type: "string" }, relay: { type: "string" } } }), relay = relayURL(values.relay ?? RELAY);
      if (!relay) throw new UsageError(`伺服器網址不合法：${values.relay}`);
      if (command === "doctor") return (await import("./setup/doctor.ts")).doctor(process.env, VERSION, relay);
      const { canAsk, question } = await import("./setup/terminal.ts"), text = positionals.join(" ") || (canAsk() ? await question("貼上代碼或邀請連結：") : ""); // 用問的，同一台的別人從行程清單看不到
      if (text === undefined) return 0;
      if (text === "") throw new UsageError("後面要接代碼或邀請連結");
      return (await import("./setup/open.ts")).join(text, process.env, { name: values.name, relay, version: VERSION, ...(command === "setup" && { only: true }) });
    }
    case "update": return (await import("./setup/update.ts")).update(fs.realpathSync(process.argv[1]!), VERSION, process.env.AIIM_SITE || undefined);
    case "open": return (await import("./setup/open.ts")).open(args[0], process.env, VERSION);
    case "--version": console.log(VERSION); return 0;
    // 這三個給 Windows 的安裝腳本用。命令列上帶著程式碼（node -e）的話，有的防毒軟體會當成攻擊
    case "--check-node": return args[0] && args[0].toLowerCase() !== process.execPath.toLowerCase() ? 1 : 0; // 走到這裡就夠新了；跑起來的是不是這一個檔（版本管理工具的會換）
    case "--replace": case "--upgrade": return (await import("./setup/update.ts")).replace(args[0]!, args[1]!, command === "--upgrade" ? VERSION : undefined);
    default: console.error(USAGE); return command === "--help" || command === undefined ? 0 : 2;
  }
}

/** 使用者看得懂、處理得了的。其他的是程式有問題，連在哪一行一起印 */
function plain(e: NodeJS.ErrnoException): string | undefined {
  if (e instanceof UsageError || e instanceof AgentError || e instanceof FileError || e.code?.startsWith("ERR_PARSE_ARGS")) return e.message;
  return e.path !== undefined && ["ENOSPC", "EDQUOT", "EROFS", "EACCES", "EPERM"].includes(e.code ?? "") ? `這個檔讀不到或寫不進去（空間滿了，或權限不對）：${e.path}` : undefined;
}
for (const s of [process.stdout, process.stderr]) s.on("error", () => {});
/** 寫完了。patience＝管線多久沒有動靜就算了（起它的程式可能根本沒有在收） */
const written = (s: NodeJS.WriteStream, patience?: number): Promise<void> => new Promise((r) => {
  s.write("", () => r());
  if (patience !== undefined) (s as Partial<NodeJS.WriteStream>).setTimeout?.(patience, r); // 還在一點一點收的不算；檔案沒有這個，本來就是寫完才往下走
});
/**
 * 等印的字都寫完再走：管線是非同步寫的，直接 exit 會掉最後幾行。
 * Windows 上比較舊的 Node 24，剛連過網路就 process.exit 會當掉：多印一行 Assertion failed，結束碼也不對。讓它自己走完，兩秒還有東西沒關的才硬停
 */
async function leave(code: number): Promise<void> {
  process.exitCode = code;
  await written(process.stdout);
  await written(process.stderr, 5_000);
  if (isWindows) setTimeout(() => process.exit(), 2_000).unref();
  else process.exit();
}
void main(process.argv.slice(2)).then(leave, (e: Error) => {
  const known = plain(e);
  console.error(known ?? e.stack);
  return leave(known === undefined ? 1 : 2);
});
