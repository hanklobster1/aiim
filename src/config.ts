// 命令列與房間設定檔。旗標跟 Swift 版（AgentSeatCLI.swift）同名：integrations/ 裡的設定、外掛換一個執行檔就能用。
import fs from "node:fs";
import path from "node:path";
import { parseObject, str, type Json } from "./bytes.ts";
import { key32, relayURL } from "./net/invite.ts";
import type { PendingLink } from "./net/relay-http.ts";
import { isHash, isValidSeat, validWs } from "./room/objects.ts";
import { decodeCard, sanitizeCard, type Kind, type SeatCard } from "./seat/card.ts";
import type { SeatConfig } from "./seat/agent-seat.ts";
import { MODES, guardDefaults, type Mode } from "./seat/trigger.ts";
import { readPrivate, writePrivate } from "./state/files.ts";
import { dataDir, expandHome, seatDir } from "./state/paths.ts";

export class UsageError extends Error {}

const VALUE_FLAGS = [
  "relay", "token-file", "expect-host-fp", "invite-key", "state-dir", "name", "kind", "vendor", "owner", "model-label", "tools", "owner-seat", "trigger",
  "max-replies-per-min", "max-trigger-age", "room-config", "room-title", "max-exchanges-per-seat", "max-triggers-per-seat-hour", "trusted-seats",
];
const BOOL_FLAGS = ["on-device", "seat-identity", "require-e2e"]; // 最後一個是舊的外掛設定還會帶的：現在一律加密

export interface DoorFlags { value: readonly string[]; bool: readonly string[] }
export interface Parsed { seat: SeatConfig; values: Record<string, string>; flags: Set<string> }

function split(args: readonly string[], door: DoorFlags): { positional: string[]; values: Record<string, string>; flags: Set<string> } {
  const positional: string[] = [], values: Record<string, string> = {}, flags = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!, name = a.slice(2);
    if (!a.startsWith("--")) positional.push(a);
    else if (BOOL_FLAGS.includes(name) || door.bool.includes(name)) flags.add(name);
    else if (!VALUE_FLAGS.includes(name) && !door.value.includes(name)) throw new UsageError(`不認得的旗標：${a}`);
    else if (++i >= args.length) throw new UsageError(`${a} 後面要接值`);
    else values[name] = args[i]!;
  }
  if (positional.length > 3) throw new UsageError(`多出來的位置參數：${positional.slice(3).join(" ")}`);
  return { positional, values, flags };
}

function readRoom(file: string): Json {
  let o: Json | null = null;
  try {
    o = parseObject(readPrivate(path.resolve(expandHome(file)))?.toString("utf8") ?? "");
  } catch (e) {
    throw new UsageError(`房間設定檔讀不了：${(e as Error).message}`);
  }
  if (!o || !str(o.workspaceId)?.trim()) throw new UsageError(`房間設定檔讀不了：不是 JSON 或缺 workspaceId（${file}）`);
  if (!isValidSeat(o.seat)) throw new UsageError("房間設定檔的 seat 要是 1–8 個大寫字母");
  if (o.ownerSeat != null && !isValidSeat(o.ownerSeat)) throw new UsageError("房間設定檔的 ownerSeat 要是 1–8 個大寫字母");
  // 空的、相對的路徑會把私鑰寫進外掛的工作目錄
  if (o.stateDir != null && !path.isAbsolute(expandHome(str(o.stateDir) ?? ""))) throw new UsageError("房間設定檔的 stateDir 要是絕對路徑（可以用 ~ 開頭）");
  return o;
}

/** token：位置參數（會進 ps，不建議）→ 給 - 時讀 AIIM_WS_TOKEN → token 檔 → 沒有位置參數才讀環境變數（繼承來的可能是別席的）→ 席位目錄的 token 檔（own） */
function resolveToken(positional: string | undefined, env: NodeJS.ProcessEnv, file: string | undefined, stateDir: string): string | { own: string } {
  if (positional && positional !== "-") return positional;
  const fromEnv = env.AIIM_WS_TOKEN?.trim();
  if (positional === "-" && fromEnv) return fromEnv;
  const read = (f: string): string | undefined => readPrivate(f)?.toString("utf8").trim() || undefined;
  try {
    if (file !== undefined) {
      const full = path.resolve(expandHome(file));
      if (!fs.existsSync(full)) throw new Error(`沒有這個檔：${full}`);
      const t = read(full);
      if (t) return full === path.resolve(stateDir, "token") ? { own: t } : t;
    }
    if (positional === undefined && fromEnv) return fromEnv;
    const own = read(path.join(stateDir, "token"));
    if (own) return { own };
  } catch (e) {
    throw new UsageError(`token 檔讀不了：${(e as Error).message}`);
  }
  throw new UsageError("找不到 token：位置參數給 - 時要設 AIIM_WS_TOKEN，或用 --token-file／--room-config");
}

/** 身分指紋：64 個 hex。空字串＝沒給 */
function fingerprint(s: string | undefined, what: string): string | undefined {
  if (!s) return undefined;
  const old = s.length === 32 ? "——這是舊版的格式，請重新產生這一席的設定" : "";
  if (!isHash(s)) throw new UsageError(`${what} 要是 64 個小寫的十六進位字${old}`);
  return s;
}
/** 邀請連結裡這一席的密碼（k、aik） */
function inviteKey(s: string | undefined): Buffer | undefined {
  if (!s) return undefined;
  const k = key32(s);
  if (!k) throw new UsageError("--invite-key／inviteKey 要是邀請連結裡的那 43 個字");
  return k;
}

function count(values: Record<string, string>, name: string, fallback: number, min: number): number {
  const v = values[name];
  if (v === undefined) return fallback;
  if (!/^\d+$/.test(v) || Number(v) < min) throw new UsageError(`--${name} 要是 ≥ ${min} 的整數`);
  return Number(v);
}
function oneOf<T extends string>(v: string | undefined, all: readonly T[], what: string): T | undefined {
  if (v !== undefined && !all.includes(v as T)) throw new UsageError(`${what} 只能是 ${all.join("、")}`);
  return v as T | undefined;
}

/** 加入到一半的（setup/join.ts 存的）：還沒換成的連結，與換成之後的整份設定 */
export interface Joining extends PendingLink { room: Json }
export const joining = (room: Json): Joining[] =>
  (Array.isArray(room.links) ? (room.links as Json[]) : []).filter((l) => str(l?.token) && str(l.next) && typeof l.room === "object" && l.room !== null) as unknown as Joining[];
export const writeRoom = (file: string, room: Json): void => writePrivate(path.resolve(expandHome(file)), `${JSON.stringify(room, null, 2)}\n`, true);
/** 換成了 link（沒有＝原本那一把照用）。先存憑證、再換設定：中間當掉，下次再問一次就接得起來 */
export function settleLinks(file: string, tokenFile: string, link?: Joining): void {
  const { links: _, ...now } = readRoom(file);
  now.joinedAt ??= joining({ links: _ })[0]?.room.joinedAt; // Mac 開過的席位沒有寫：沒有它，aiim open 找不到這一席
  if (link && readPrivate(tokenFile)?.toString("utf8").trim() !== link.next) writePrivate(tokenFile, `${link.next}\n`, true);
  writeRoom(file, link ? { ...link.room, agent: now.agent } : now);
}
/** 沒有給設定檔、憑證拿的是席位目錄那一份：它可能還沒換好，要跟同一個目錄的設定檔一起看 */
function besideToken(dir: string, ws: string, seat: string): [Json, string | undefined] {
  const file = path.join(dir, "room.json");
  try {
    const room = readRoom(file);
    return str(room.workspaceId)?.trim().toLowerCase() === ws && room.seat === seat ? [room, file] : [{}, undefined];
  } catch { return [{}, undefined]; } // 沒有，或讀不了：照參數給的開
}
function pendingLinks(room: Json, file: string | undefined): SeatConfig["links"] {
  const list = joining(room).map((l) => ({ ...l, invite: inviteKey(str(l.room.inviteKey)) })), tokenFile = str(room.tokenFile);
  return file === undefined || tokenFile === undefined || list.length === 0 ? undefined : { list, settle: (link) => settleLinks(file, tokenFile, link as Joining | undefined) };
}

/** 設定檔現在寫的主持人、主人（ownerSeat 那一席）是哪一把身分。讀不了＝不知道 */
function people(file: string, ownerSeat: string | undefined): { host?: string; owner?: string } {
  const one = (v: unknown): string | undefined => (isHash(v) ? v : undefined);
  try {
    const o = readRoom(file);
    return { host: one(o.expectHostFP), owner: str(o.ownerSeat) === ownerSeat ? one(o.expectOwnerFP) : undefined };
  } catch {
    return {};
  }
}

export interface DoorDefaults { vendor?: string; ack: SeatConfig["ack"]; deliversForMe: boolean }

export function parseSeat(args: readonly string[], env: NodeJS.ProcessEnv, door: DoorFlags, d: DoorDefaults, version: string, log: SeatConfig["log"]): Parsed {
  const { positional, values, flags } = split(args, door);
  const room: Json = values["room-config"] === undefined ? {} : readRoom(values["room-config"]);
  const opt = (flag: string, key: string): string | undefined => values[flag] ?? str(room[key]);
  const ws = (positional[0] ?? str(room.workspaceId))?.trim().toLowerCase(), seat = positional[1] ?? room.seat;
  if (!ws) throw new UsageError("缺 workspaceId（位置參數或 --room-config）");
  if (!validWs(ws)) throw new UsageError("workspaceId 不是房間的編號"); // 會放進檔名與網址
  if (!isValidSeat(seat)) throw new UsageError("席位要是 1–8 個大寫字母");
  if (seat === "A") throw new UsageError("A 是主持人席；這個程式只當成員");
  const root = dataDir(env);
  if (values["state-dir"]?.trim() === "") throw new UsageError("--state-dir 不能是空的");
  const own = opt("state-dir", "stateDir");
  const stateDir = own === undefined ? seatDir(root, ws, seat) : path.resolve(expandHome(own));
  const relay = relayURL(opt("relay", "relay") ?? "");
  if (!relay) throw new UsageError(`伺服器網址不合法或沒有給（--relay 或房間設定檔的 relay）：${opt("relay", "relay") ?? "（空）"}`);

  const saved: SeatCard = typeof room.card === "object" && room.card !== null ? decodeCard(room.card as Json) : { kind: "agent" };
  const card = sanitizeCard({
    ...saved, kind: oneOf<Kind>(values.kind, ["human", "agent", "model"], "--kind") ?? saved.kind, vendor: values.vendor ?? saved.vendor ?? d.vendor,
    owner: values.owner ?? saved.owner, model: values["model-label"] ?? saved.model,
    tools: oneOf(values.tools, ["none", "limited", "full"] as const, "--tools") ?? saved.tools, offDevice: flags.has("on-device") ? false : saved.offDevice ?? true,
  });
  const mode: Mode = oneOf(values.trigger, MODES, "--trigger") ?? (MODES.includes(room.trigger as Mode) ? (room.trigger as Mode) : "mentions");
  const ownerSeat = opt("owner-seat", "ownerSeat");
  if (ownerSeat !== undefined && !isValidSeat(ownerSeat)) throw new UsageError("--owner-seat 要是 1–8 個大寫字母");
  const trusted = values["trusted-seats"]?.split(",").map((s) => s.trim()).filter(Boolean) ?? (Array.isArray(room.trustedSeats) ? (room.trustedSeats as unknown[]) : []);
  if (!trusted.every(isValidSeat)) throw new UsageError("--trusted-seats 的席位要是 1–8 個大寫字母");
  const found = resolveToken(positional[2], env, opt("token-file", "tokenFile"), stateDir), links = pendingLinks(room, values["room-config"]) ?? (typeof found === "string" ? undefined : pendingLinks(...besideToken(stateDir, ws, seat)));
  const base = guardDefaults(mode), joined = Number(room.joinedAfter), file = values["expect-host-fp"] === undefined ? values["room-config"] : undefined;
  return {
    flags, values,
    seat: {
      ws, seat, relay, root, stateDir, card, mode, version, log, token: typeof found === "string" ? found : found.own, links,
      name: opt("name", "name"), ownerSeat, roomTitle: opt("room-title", "title"),
      expectHostFP: fingerprint(opt("expect-host-fp", "expectHostFP"), "--expect-host-fp／expectHostFP"), invite: inviteKey(opt("invite-key", "inviteKey")),
      expectOwnerFP: ownerSeat === room.ownerSeat ? fingerprint(str(room.expectOwnerFP), "expectOwnerFP") : undefined, // 命令列另外指定主人席的，設定檔裡的指紋說的是別人
      reread: file === undefined ? undefined : () => people(file, ownerSeat),
      joinedAfter: Number.isSafeInteger(joined) && joined > 0 ? joined : undefined,
      maxRepliesPerMinute: count(values, "max-replies-per-min", 6, 0), maxTriggerAge: count(values, "max-trigger-age", 600, 1),
      guard: { maxExchanges: count(values, "max-exchanges-per-seat", base.maxExchanges, 0), maxTriggersPerHour: count(values, "max-triggers-per-seat-hour", base.maxTriggersPerHour, 0) },
      trustedSeats: trusted, knownPeople: Array.isArray(room.knownPeople) ? room.knownPeople.filter(isValidSeat) : [],
      ack: d.ack, deliversForMe: d.deliversForMe, readyTimeout: 30_000,
    },
  };
}
