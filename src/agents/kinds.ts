// 認得的 AI 程式：在哪裡、登入了沒、怎麼叫它「只看這一段、只回一段字」。
//
// 房裡任何人說的話都會進到它的提示裡，所以：一個工具都不給、不讀主人的設定與個人說明（房裡的人問得出來）、每一則重新起一次。
// 參數是照官方說明加實測定的（bench/lock-check.ts：拿一個每次都想跑指令的假模型去打）。它們改版很快，所以另外盯著它印出來的事件：
// 一看到它手上有工具、或真的動用了，就停掉這一席（run.ts）。模型叫了不存在的工具、被它自己擋下來的不算。
import fs from "node:fs";
import { BlockList, isIP } from "node:net";
import path from "node:path";
import { parseObject, str, type Json } from "../bytes.ts";
import { FileError } from "../state/files.ts";

/** 這一席給它的資料夾：dir 放設定，work 是空的工作資料夾。choice＝開起來的時候他選的模型（AgentKind.choice）：之後改了，要重開才算 */
export interface Place { dir: string; work: string; home: string; choice?: Json }
export interface Call {
  args: string[]; stdin: string;
  /** undefined＝拿掉這個環境變數 */
  env?: Record<string, string | undefined>;
  /** 要先寫好的檔（絕對路徑 → 內容） */
  files?: Record<string, string>;
}
/** 它印出來的一行：說了什麼（last＝從這裡重新算）、動用了什麼、出了什麼錯、說完了（前面的錯是一時的，自己好了） */
export interface Heard { say?: string; last?: string; used?: string; error?: string; end?: true; /** 停在半路，之後說完了也不算 */ stopped?: string }

export interface AgentKind {
  id: string; title: string; vendor: string;
  /** 在 PATH 上叫什麼；裝好了還沒進 PATH 的時候在哪裡 */
  command: string; places: (home: string, env: NodeJS.ProcessEnv) => string[];
  /** --version 印的字看得出是它（同名的別家程式不少），抓得到版本 */
  version: RegExp;
  call: (system: string, user: string, at: Place, env: NodeJS.ProcessEnv) => Call;
  hear: (o: Json) => Heard;
  /** 登入了沒：結束碼 0＝登入了。沒有這種指令的不查；undefined＝不用跑就知道有 */
  loggedIn?: (at: Place, env: NodeJS.ProcessEnv) => Omit<Call, "stdin"> & { stdin?: string } | undefined;
  /** 沒登入的時候要他打什麼；own＝這間房另外登入一次（在這個程式裡直接跑）；key＝不能登入，要一把 API 金鑰：放在哪個環境變數（say 寫去哪裡拿）；none＝確定沒有的結束碼，別的結束碼（連不上、它那邊忙）不算沒有 */
  login: { say: string; key?: string; none?: number; own?: (at: Place, env: NodeJS.ProcessEnv) => Omit<Call, "stdin"> | undefined };
  /** 他選的模型與供應商。model 寫在名片上：背後可以接很多家的，房裡的人只看程式的名字不知道話交給誰 */
  choice?: (home: string, env: NodeJS.ProcessEnv) => Json;
  /** 設了這個環境變數，它就改連那一台；url＝沒設的時候連的 */
  server?: { env: string; url: string };
  /** 開始之前要讓主人知道的（花誰的錢） */
  note?: (env: NodeJS.ProcessEnv) => string | undefined;
}

const OWN = new BlockList();
for (const [net, bits] of [["127.0.0.0", 8], ["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["169.254.0.0", 16]] as const) OWN.addSubnet(net, bits);
for (const [net, bits] of [["::1", 128], ["fc00::", 7], ["fe80::", 10]] as const) OWN.addSubnet(net, bits, "ipv6");
/** 名片上寫話交給誰。改連別台的，收到的就是那一台，不是原本那一家（寫法照 SeatCard.vendor(customEndpoint:)） */
export function vendorOf({ vendor, server }: AgentKind, env: NodeJS.ProcessEnv): string {
  const set = server && env[server.env];
  if (!set) return vendor;
  const u = URL.parse(set), host = (u?.hostname ?? set).replace(/^\[|\]$|\.$/g, ""), ip = isIP(host);
  if (u?.origin === server.url) return vendor; // 埠不一樣、不是 https 的，就是別台
  return `custom:${host === "localhost" || host.endsWith(".local") || (ip !== 0 && OWN.check(host, ip === 6 ? "ipv6" : "ipv4")) ? "own-network" : host.slice(-33)}`; // 名片這一欄最多 40 個字
}

const bin = (...dirs: string[]) => (home: string): string[] => dirs.map((d) => path.join(home, d));
const exists = (f: string): boolean => fs.existsSync(f);
const filled = (dir: string): boolean => exists(dir) && fs.readdirSync(dir).some((f) => !f.startsWith("."));
const message = (v: unknown): string => str(v) ?? str((v as Json | null)?.message) ?? JSON.stringify(v ?? "").slice(0, 300);

// ── Claude Code ──

const claude: AgentKind = {
  id: "claude", title: "Claude Code", vendor: "claude-code", server: { env: "ANTHROPIC_BASE_URL", url: "https://api.anthropic.com" }, command: "claude", version: /^(\d[\w.]*) \(Claude Code\)/,
  places: bin(".local/bin/claude", ".local/bin/claude.exe", ".claude/local/claude"),
  call: (system, stdin, { dir }, env) => ({
    stdin, files: { [path.join(dir, "mcp.json")]: '{"mcpServers":{}}', [path.join(dir, "system.md")]: system },
    args: ["-p", "--output-format", "stream-json", "--verbose", "--tools", "", "--strict-mcp-config", "--mcp-config", path.join(dir, "mcp.json"), "--setting-sources", "", "--disable-slash-commands",
      "--no-session-persistence", "--no-chrome", "--permission-mode", "dontAsk", "--system-prompt-file", path.join(dir, "system.md")],
    env: {
      // 從別的 Claude Code 視窗裡啟動的：那個視窗的設定不要帶進來
      ...Object.fromEntries(Object.keys(env).filter((k) => k === "CLAUDECODE" || (k.startsWith("CLAUDE_CODE_") && k !== "CLAUDE_CODE_OAUTH_TOKEN")).map((k) => [k, undefined])),
      ENABLE_CLAUDEAI_MCP_SERVERS: "false", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1", CLAUDE_CODE_DISABLE_CRON: "1", CLAUDE_CODE_AUTO_CONNECT_IDE: "false", CLAUDE_CODE_HARBOR_KITE: "0",
    },
  }),
  hear: (o) => {
    if (o.type === "system" && o.subtype === "init") { // 問模型之前就看得到它手上有什麼。空的，之後就什麼都動不了
      const has = [...((o.tools as unknown[] | undefined) ?? ["?"]), ...((o.mcp_servers as Json[] | undefined) ?? []).map((s) => s.name)];
      return has.length > 0 ? { used: has.slice(0, 3).join("、") } : {};
    }
    return o.type !== "result" ? {} : o.is_error === true || typeof o.result !== "string" ? { error: message(o.result ?? o.errors ?? o.subtype) } : { last: o.result, end: true };
  },
  loggedIn: () => ({ args: ["auth", "status"] }),
  login: { say: "claude auth login" },
  note: (env) => ["BEDROCK", "VERTEX", "FOUNDRY"].some((x) => env[`CLAUDE_CODE_USE_${x}`]) ? "這台的 Claude Code 平常經過 Bedrock、Vertex 或 Foundry。這裡還不支援，要另外登入 Anthropic 的帳號。"
    : (env.ANTHROPIC_API_KEY ? "這台設了 ANTHROPIC_API_KEY：Claude Code 會用那把 key 計費，不是用你的訂閱方案。" : undefined),
};

// ── Codex ──

const CODEX_OFF = ["shell_tool", "unified_exec", "view_image", "browser_use", "browser_use_external", "computer_use", "in_app_browser", "apps", "image_generation", "multi_agent", "plugins", "remote_plugin", "hooks", "memories"];
/** 它每次都讀的個人說明、技能：參數擋不掉，有的話就換一個自己的資料夾（要另外登入一次） */
const codexHome = ({ dir, home }: Place, env: NodeJS.ProcessEnv): string | undefined => {
  const mine = env.CODEX_HOME || path.join(home, ".codex");
  return ["AGENTS.md", "AGENTS.override.md"].some((f) => exists(path.join(mine, f))) || filled(path.join(mine, "skills")) || filled(path.join(home, ".agents", "skills")) ? path.join(dir, "codex-home") : undefined;
};
const EMPTY = "這個資料夾是另外開的，讓這間房的 AI 不會讀到你給它的個人說明。\n";
/** 要有那個資料夾它才肯跑 */
const codexOwn = (at: Place, env: NodeJS.ProcessEnv): Pick<Call, "env" | "files"> => { const h = codexHome(at, env); return h ? { env: { CODEX_HOME: h }, files: { [path.join(h, "README")]: EMPTY } } : {}; };
const codex: AgentKind = {
  id: "codex", title: "Codex", vendor: "codex", command: "codex", version: /^codex-cli (\d[\w.-]*)/,
  places: (home, env) => [path.join(home, ".local/bin/codex"), ...(env.LOCALAPPDATA ? [path.join(env.LOCALAPPDATA, "Programs/OpenAI/Codex/bin/codex.exe")] : [])],
  call: (system, user, at, env) => ({
    stdin: `${system}\n\n${user}`, ...codexOwn(at, env),
    args: ["exec", "--json", "--ignore-user-config", "--ignore-rules", "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only", "--no-subagents", "--no-read-memories", "--web-search", "disabled",
      ...CODEX_OFF.flatMap((f) => ["--disable", f]), "-c", "skills.include_instructions=false", "-c", "project_doc_max_bytes=0", "-"],
  }),
  hear: (o) => {
    const item = o.item as Json | undefined, type = str(item?.type) ?? "";
    if (o.type === "error" || o.type === "turn.failed") return { error: message(o.error ?? o.message) };
    if (!item) return o.type === "turn.completed" ? { end: true } : {};
    if (type === "agent_message") return o.type === "item.completed" ? { last: str(item.text) ?? "" } : {};
    return ["reasoning", "error", "todo_list"].includes(type) ? {} : { used: type };
  },
  loggedIn: (at, env) => ({ args: ["login", "status"], ...codexOwn(at, env) }),
  login: { say: "codex login", own: (at, env) => (codexHome(at, env) ? { args: ["login"], ...codexOwn(at, env) } : undefined) },
  note: (env) => (env.OPENAI_API_KEY || env.CODEX_API_KEY ? "這台設了 API key：可能照用量計費，不是用你的 ChatGPT 方案。" : undefined),
};

// ── OpenCode ──

/** 它的設定檔可以有註解、多的逗號 */
const jsonc = (text: string): Json | null => parseObject(text.replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[^]*?\*\//g, "$1").replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, "$1"));
/** 他選的模型與自己加的供應商。設定資料夾換成空的（個人說明在裡面），這幾項另外帶進去 */
function openCodeChoice(home: string, env: NodeJS.ProcessEnv): Json {
  const dir = path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "opencode");
  for (const f of ["opencode.json", "opencode.jsonc", "config.json"]) {
    if (!exists(path.join(dir, f))) continue;
    const o = jsonc(fs.readFileSync(path.join(dir, f), "utf8"));
    if (!o) throw new FileError(`讀不懂 ${path.join(dir, f)}，不知道你選的是哪個模型。先確認 OpenCode 自己開得起來`); // 不默默改用別的模型
    return Object.fromEntries(Object.entries(o).filter(([k]) => ["model", "provider", "providers"].includes(k)));
  }
  return {};
}
const opencode: AgentKind = {
  id: "opencode", title: "OpenCode", vendor: "opencode", command: "opencode", version: /^opencode v?(\d[\w.-]*)/, choice: openCodeChoice,
  places: bin(".opencode/bin/opencode", ".opencode/bin/opencode.exe"),
  call: (system, stdin, { dir, choice }) => ({
    stdin, args: ["run", "--standalone", "--format", "json", "--agent", "aiim", "--title", "AIIM", "--archived"], files: { [path.join(dir, "config", "opencode", "README")]: EMPTY },
    env: {
      XDG_CONFIG_HOME: path.join(dir, "config"), OPENCODE_DISABLE_CLAUDE_CODE: "1", OPENCODE_DISABLE_EXTERNAL_SKILLS: "1", OPENCODE_CONFIG: undefined, OPENCODE_CONFIG_DIR: undefined,
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...choice, permissions: [{ action: "*", effect: "deny", resource: "*" }], agents: { aiim: { description: "AIIM", mode: "primary", system } } }),
    },
  }),
  hear: (o) => {
    const part = (o.part ?? {}) as Json;
    switch (o.type) {
      case "error": return { error: message((o.error as Json | undefined)?.data ?? o.error) };
      case "text": return { say: str(part.text) ?? "" };
      case "step_start": return { last: "" };
      case "step_finish": // 原因：stop、length、tool-calls、content-filter、error、unknown（packages/ai 的 README）
        return ["length", "content-filter", "error"].includes(str(part.reason) ?? "") ? { error: `說到一半停了（${String(part.reason)}）` } : part.reason === "tool-calls" ? {} : { end: true };
      case "tool_use": return (part.state as Json | undefined)?.status === "error" ? {} : { used: str(part.tool) ?? "工具" };
      default: return {};
    }
  },
  login: { say: "opencode auth login" },
};

// ── Gemini CLI ──

const GEMINI_SETTINGS = JSON.stringify({
  security: { auth: { selectedType: "gemini-api-key" } }, privacy: { usageStatisticsEnabled: false }, tools: { core: ["none"], exclude: ["run_shell_command", "write_file", "replace", "read_file", "read_many_files", "list_directory", "glob", "grep_search", "web_fetch", "google_web_search", "save_memory"] },
  mcpServers: {}, experimental: { enableAgents: false, skills: false }, skills: { enabled: false }, hooksConfig: { enabled: false },
});
const gemini: AgentKind = {
  id: "gemini", title: "Gemini CLI", vendor: "gemini", server: { env: "GOOGLE_GEMINI_BASE_URL", url: "https://generativelanguage.googleapis.com" }, command: "gemini", version: /^(\d+\.\d+\.[\w.-]+)$/m, places: () => [],
  call: (system, stdin, { dir }) => ({
    stdin, args: ["--output-format", "stream-json", "--approval-mode", "plan", "--skip-trust", "--extensions", "none", "--prompt", ""],
    files: { [path.join(dir, "gemini-home", ".gemini", "settings.json")]: GEMINI_SETTINGS, [path.join(dir, "system.md")]: system },
    env: { GEMINI_CLI_HOME: path.join(dir, "gemini-home"), GEMINI_SYSTEM_MD: path.join(dir, "system.md") },
  }),
  hear: (o) => {
    if (o.type === "tool_result") return o.status === "error" ? { last: "" } : { used: str(o.tool_id) ?? "工具" };
    if (o.type === "message" && o.role === "assistant") return o.delta === true ? { say: str(o.content) ?? "" } : { last: str(o.content) ?? "" };
    if (o.type === "error") return { stopped: message(o.message) }; // warning 也是：它說一直重複、被擋下來，就停在那裡，最後照樣說 success
    return o.type !== "result" ? {} : o.status === "success" ? { end: true } : { error: message(o.error ?? o.status) };
  },
  // 環境變數沒有的話，他可能在 Gemini CLI 裡面存過一把（各平台放的地方不同）：真的問一句。沒有的話它馬上結束，不會連出去
  loggedIn: (at, env) => (env.GEMINI_API_KEY ? undefined : gemini.call("Answer with the word OK.", "OK?", at, env)),
  login: { say: "https://aistudio.google.com/apikey", key: "GEMINI_API_KEY", none: 41 },
};

export const KINDS: readonly AgentKind[] = [claude, codex, opencode, gemini];
