// 席位卡與「送的人同意交給哪幾位 AI」（aiFor）：協定 v4 第 7 章。
import { str, type Json } from "../bytes.ts";
import { isHash, isValidSeat } from "../room/objects.ts";
import { cleanText, graphemes } from "./text.ts";

export type Kind = "human" | "agent" | "model";
export interface SeatCard {
  kind: Kind; vendor?: string; owner?: string; model?: string; offDevice?: boolean; tools?: "none" | "limited" | "full";
  /** 真人的卡：他帶進來的 AI。AI 的卡：主人坐哪一席。兩邊都說、指紋跟名單上的一樣，別人才看得到「他的 AI」 */
  agents?: { seat: string; id: string }[]; ownerSeat?: string;
}
export interface Grant { seat: string; card?: SeatCard }

const KINDS: readonly unknown[] = ["human", "agent", "model"];
const TOOLS: readonly unknown[] = ["none", "limited", "full"];

/** 容錯解碼：不認得的類型當 agent（不是已知的真人就不能顯示成真人），其他看不懂的欄位當沒寫 */
export function decodeCard(o: Json): SeatCard {
  const agents = Array.isArray(o.agents) ? (o.agents as Json[]) : [];
  return sanitizeCard({
    kind: KINDS.includes(o.kind) ? (o.kind as Kind) : "agent",
    vendor: str(o.vendor), owner: str(o.owner), model: str(o.model),
    offDevice: typeof o.offDevice === "boolean" ? o.offDevice : undefined,
    tools: TOOLS.includes(o.tools) ? (o.tools as SeatCard["tools"]) : undefined,
    agents: agents.every((a) => typeof a?.seat === "string" && typeof a.id === "string") ? agents.map(({ seat, id }) => ({ seat, id }) as { seat: string; id: string }) : [],
    ownerSeat: str(o.ownerSeat),
  });
}
export function sanitizeCard(c: SeatCard): SeatCard {
  const agents = c.agents?.filter((a) => isValidSeat(a.seat) && isHash(a.id)).slice(0, 16);
  return {
    kind: c.kind, offDevice: c.offDevice, tools: c.tools,
    vendor: graphemes(c.vendor?.toLowerCase() ?? "").filter((g) => /^[a-z0-9._:/-]$/.test(g)).join("").slice(0, 40) || undefined,
    owner: cleanText(c.owner, 32), model: cleanText(c.model, 64), agents: agents?.length ? agents : undefined, ownerSeat: isValidSeat(c.ownerSeat) ? c.ownerSeat : undefined,
  };
}

/** 這裡要嚴：看不懂就當沒寫的話，會變成同意了別的對象。整份有一處不對＝一位都沒同意（card 是 null 也是：不是「他還沒看到名片就同意了」） */
export function decodeGrants(v: unknown): Grant[] {
  if (!Array.isArray(v)) return [];
  const out: Grant[] = [];
  for (const g of v as Json[]) {
    const seat = str(g?.seat), c = g?.card as Json | null | undefined;
    if (seat === undefined || c === null) return [];
    if (c === undefined) { out.push({ seat }); continue; }
    const ok = (k: string, t: string): boolean => c[k] == null || typeof c[k] === t;
    if (typeof c !== "object" || Array.isArray(c) || !ok("kind", "string") || !ok("vendor", "string") || !ok("model", "string") || !ok("offDevice", "boolean")) return [];
    out.push({ seat, card: decodeCard({ kind: c.kind, vendor: c.vendor, model: c.model, offDevice: c.offDevice }) });
  }
  return out;
}

/** 內容實際交到誰手上。兩張卡算出來一樣＝同一個對象，不用再問一次。只拿來比相等，規則照 AIDisclosure.Recipient */
function recipient(card: SeatCard | undefined): string {
  if (card?.offDevice === false) return "on-device";
  const raw = card?.vendor?.trim().toLowerCase() ?? "";
  const colon = raw.indexOf(":");
  const vendor = colon < 0 ? raw : raw.slice(0, colon), rest = colon < 0 || colon === raw.length - 1 ? undefined : raw.slice(colon + 1);
  const server = vendor === "custom" ? rest : undefined;
  const models = [server === undefined ? rest : undefined, card?.model].filter((m) => m !== undefined);
  const cloud = models.some((m) => /-cloud$|:cloud$|-cloud:/i.test(m));
  // 換了模型廠商一樣是換對象（OpenRouter 這類轉接的）
  const makers = [...new Set(models.filter((m) => m.includes("/")).map((m) => m.toLowerCase().split("/")[0]))].sort().join("/");
  const company = vendor.startsWith("claude") ? "anthropic" : ALIASES[vendor] ?? vendor;
  const who = vendor === "ollama" && cloud ? "ollama-cloud" : server !== undefined ? `custom:${server}${cloud ? "+ollama-cloud" : ""}` : company;
  return `${who}\n${makers}`;
}
/** 同一家公司的不同寫法 */
const ALIASES: Record<string, string> = {
  gemini: "google", "gemini-cli": "google", "grok-build": "xai", "grok-bot": "xai", "qwen-code": "qwen", "kimi-code": "moonshot",
};

/** 這一則送的人同意交給我嗎。沒附名單的（別的 agent、舊版 App）照讀 */
export const mayRead = (grants: Grant[], seat: string, mine: SeatCard): boolean =>
  mine.kind === "human" || grants.some((g) => g.seat === seat && (g.card === undefined || recipient(g.card) === recipient(mine)));
