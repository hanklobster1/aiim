// 假的 AI 程式：印的東西照 Claude Code 的樣子（stream-json）。hold＝有那個檔才回，測「正在回的時候」；more＝接在後面，讓它回得很長；says＝就說這個。asked、answered 裡一個字＝被問過、回過一次
import fs from "node:fs";
import path from "node:path";

export function fakeAgent(dir: string, name: string, o: { tools: string[]; hold?: string; fail?: string; more?: string; says?: string }): void {
  fs.mkdirSync(dir, { recursive: true });
  const js = path.join(dir, `${name}.cjs`);
  fs.writeFileSync(js, `
const fs = require("node:fs"), args = process.argv.slice(2), o = ${JSON.stringify(o)};
if (args[0] === "--version") { console.log("9.9.9 (Claude Code)"); process.exit(0); }
if (args[0] === "auth") process.exit(0);
if (process.env.CLAUDECODE) { console.log("別的視窗的設定帶進來了"); process.exit(3); }
const out = (x) => console.log(JSON.stringify(x)), rules = fs.readFileSync(args[args.indexOf("--system-prompt-file") + 1], "utf8");
if (args[args.indexOf("--tools") + 1] !== "" || !rules.includes("AIIM")) { console.error("參數不對：" + args.join(" ")); process.exit(4); }
fs.appendFileSync(${JSON.stringify(path.join(dir, "asked"))}, "x");
let text = "";
process.stdin.on("data", (d) => { text += d; }).on("end", () => {
  out({ type: "system", subtype: "init", tools: o.tools, mcp_servers: [] });
  const go = () => {
    if (o.hold && !fs.existsSync(o.hold)) return setTimeout(go, 20);
    fs.appendFileSync(${JSON.stringify(path.join(dir, "answered"))}, "x");
    const last = [...text.matchAll(/<msg [^>]*>([^<]*)<\\/msg>/g)].at(-1)[1].replace(/^@\\S+ /, "");
    out(o.fail ? { type: "result", is_error: true, result: o.fail } : { type: "result", is_error: false, result: o.says ?? "聽到：" + last + (o.more ?? "") });
  };
  setTimeout(go, o.tools.length ? 3000 : 0);
});
`);
  if (process.platform === "win32") fs.writeFileSync(path.join(dir, `${name}.cmd`), `@ECHO off\r\n"${process.execPath}" "%~dp0\\${name}.cjs" %*\r\n`);
  else fs.writeFileSync(path.join(dir, name), `#!/bin/sh\nexec "${process.execPath}" "$(/usr/bin/dirname "$0")/${name}.cjs" "$@"\n`, { mode: 0o755 });
}
