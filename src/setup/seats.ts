// 這台用 `aiim join` 加進來的席位。App、外掛自己開的席位也在同一個資料夾，那些不歸這裡管。
import fs from "node:fs";
import path from "node:path";
import { parseObject, str, whole, type Json } from "../bytes.ts";
import { relayURL } from "../net/invite.ts";
import { joining, writeRoom } from "../config.ts";
import { readPrivate } from "../state/files.ts";

export interface SavedSeat { dir: string; file: string; seat: string; title: string; name: string | undefined; agent: string | undefined; joinedAt: number; relay: string; room: Json }

/** broken：設定檔壞了的那幾席放進這裡（資料夾） */
export function savedSeats(root: string, broken: string[] = []): SavedSeat[] {
  const all = path.join(root, "agent-seats"), out: SavedSeat[] = [];
  for (const d of fs.existsSync(all) ? fs.readdirSync(all) : []) {
    const dir = path.join(all, d), file = path.join(dir, "room.json");
    if (!fs.existsSync(file)) continue;
    let room: Json | null = null;
    try { room = parseObject(readPrivate(file)?.toString("utf8") ?? ""); } catch { continue; /* 權限不對的由 doctor 說 */ }
    const joinedAt = whole(room?.joinedAt) ?? whole(joining(room ?? {})[0]?.room.joinedAt); // Mac 開過的席位沒有寫；重新加入、還沒換好的，在 links 裡
    if (!room || (joinedAt !== undefined && !relayURL(str(room.relay) ?? ""))) broken.push(dir);
    else if (joinedAt !== undefined) out.push({ dir, file, room, joinedAt, seat: str(room.seat) ?? "?", title: str(room.title) ?? `房間 ${d.slice(0, 8)}`, name: str(room.name), agent: str(room.agent), relay: str(room.relay) ?? "" });
  }
  return out.sort((a, b) => b.joinedAt - a.joinedAt);
}
/** 記下這一席用哪個 AI 程式。拿到席位的鎖之後才寫，照檔案現在的內容改：等登入的時候，別的視窗可能換過邀請 */
export const remember = (s: SavedSeat, agent: string): void => writeRoom(s.file, { ...(parseObject(readPrivate(s.file)?.toString("utf8") ?? "") ?? s.room), agent });
