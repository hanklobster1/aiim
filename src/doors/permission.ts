// Claude Code 的權限請求 → 房裡問主人（owner-approval.md A 節）。純函式：排版、清洗、比對主人的回覆。
import type { Json } from "../bytes.ts";
import { str } from "../bytes.ts";
import { fill } from "../seat/frame.ts";
import { GLUE, safeSeat, stripInvisible, trim } from "../seat/text.ts";
import { PROMPTS } from "./prompts.ts";

export const REQUEST_METHOD = "notifications/claude/channel/permission_request";
export const VERDICT_METHOD = "notifications/claude/channel/permission";
const MAX_CHARS = 300;
const MAX_LINES = 6;

export const validRequestId = (s: string): boolean => /^[a-km-z]{5}$/.test(s);
/** AIIM 自己的工具不轉進房：aiim_send 的預覽就是草稿全文，貼出去等於還沒核准就送了 */
export const isOwnTool = (name: string): boolean => name.split(/__|[^\p{L}\p{N}_]+/u).some((t) => ["aiim_room", "aiim_read", "aiim_wait", "aiim_send"].includes(t));

/** 主人的回覆：整則只能是「yes <id>」「no <id>」 */
export function parseVerdict(text: string): { allow: boolean; id: string } | null {
  const m = /^(yes|no)\s+([a-km-z]{5})$/.exec(text.normalize("NFKC").toLowerCase().trim());
  return m && { allow: m[1] === "yes", id: m[2]! };
}

export function toolName(raw: string): { name: string; altered: boolean } {
  const kept = raw.replace(/[^A-Za-z0-9_.:-]/g, "");
  return { name: kept.length > 64 ? `${kept.slice(0, 64)}…` : kept || "（沒有工具名）", altered: kept !== raw || kept.length > 64 };
}

const BREAKS = new RegExp(`\\r\\n(?!${GLUE})|[\\r\\u2028\\u2029]`, "gu");
/** agent 寫的字：每行前面加「│ 」，跟我們自己的指示行分得開；@ 換全形，不然會點名到別人。照 code point 算：組合字元不能把請求撐爆 */
function quote(raw: string, empty: string): { text: string; cut: boolean } {
  const clean = trim(stripInvisible(raw.replace(BREAKS, "\n").replace(/\t/g, " ")).replace(/@/g, "＠"));
  if (clean === "") return { text: `│ ${empty}`, cut: false };
  const chars = [...clean];
  const long = chars.length > MAX_CHARS;
  const lines = (long ? `${chars.slice(0, MAX_CHARS).join("")}…` : clean).split("\n");
  const tall = lines.length > MAX_LINES;
  return { text: (tall ? [...lines.slice(0, MAX_LINES), "…"] : lines).map((l) => `│ ${l}`).join("\n"), cut: long || tall };
}

/** truncated＝主人看不到全部：房裡只能拒絕，要允許得到終端機 */
export function requestText(p: Json, id: string, agent: string, ownerSeat: string): { text: string; tool: string; truncated: boolean } {
  const tool = toolName(str(p.tool_name) ?? "");
  const why = quote(str(p.description) ?? "", "（沒有說明）"), preview = quote(str(p.input_preview) ?? "", "（沒有預覽）");
  const truncated = tool.altered || why.cut || preview.cut;
  const template = PROMPTS["approval-permission-request"].split("\n").filter((l) => truncated || l !== "{truncatedNotice}").join("\n");
  const text = fill(template, {
    ownerSeat: safeSeat(ownerSeat), name: agent.replace(/@/g, "＠"), requestId: id, toolName: tool.name, description: why.text, inputPreview: preview.text,
    truncatedNotice: `（預覽太長，只顯示開頭；這則在房裡只能回「no ${id}」，要允許請到終端機看完整內容）`,
  });
  return { text, tool: tool.name, truncated };
}

export type Outcome = "allowed" | "denied" | "notPending" | "truncatedYes" | "mustReply";
const LINES: readonly Outcome[] = ["allowed", "denied", "notPending", "truncatedYes", "mustReply"];
export const outcomeText = (o: Outcome, agent: string, id: string, tool: string): string =>
  fill(PROMPTS["approval-permission-result"].split("\n")[LINES.indexOf(o)] ?? "", { name: agent.replace(/@/g, "＠"), requestId: id, toolName: tool });
