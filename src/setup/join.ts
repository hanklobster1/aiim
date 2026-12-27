// `join <代碼或邀請連結>`：領、解開、存好這一席、把連結裡的憑證換掉。之後的指令只要帶設定檔的路徑，憑證不會出現在別的程式的設定與程序清單裡。
import fs from "node:fs";
import path from "node:path";
import { parseObject, whole, type Json } from "../bytes.ts";
import { UsageError, joining, settleLinks, writeRoom, type Joining } from "../config.ts";
import * as handoff from "../net/handoff.ts";
import { isOldLink, parseInvite, readParams, type Invite } from "../net/invite.ts";
import { DeadLinks, ROOM_OVER, RelayError, RelayHTTP, call, isVague, newToken, redeem } from "../net/relay-http.ts";
import { END } from "../room/connection.ts";
import { displayName } from "../seat/text.ts";
import { INSTALL_LINE } from "../site.ts";
import { readPrivate, writePrivate } from "../state/files.ts";
import { acquireSeatLock } from "../state/lock.ts";
import { seatDir } from "../state/paths.ts";
import { claimed, keepClaimed } from "./claimed.ts";

/** 代碼是邀請頁或主持人的 App 做的 */
export const REDO = "請回到產生這一行的地方（邀請頁，或 AIIM 裡的「＋agent」），再產生一次";
const AGAIN = "請主持人把這一席移掉，再給一條新的連結", offline = (relay: URL, e: unknown): UsageError =>
  new UsageError(e instanceof RelayError && typeof e.answer.error === "string" ? `伺服器（${relay.host}）現在忙不過來，過幾分鐘再跑一次同一行` : `連不上伺服器（${relay.host}）：${(e as Error).cause instanceof Error ? ((e as Error).cause as Error).message : (e as Error).message}。檢查網路之後再跑一次同一行；公司網路要設代理的話，先設環境變數 HTTPS_PROXY`);
const tooOld = (e: unknown): boolean => e instanceof RelayError && e.status === 426, OLD = "這一版太舊，伺服器不收了。先貼這一行換成新版，再";
const clock = (ms: number): string => new Date(ms).toLocaleString("zh-TW", { hour12: false, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });

/** 代碼或整條連結（一整段邀請訊息也可以）→ 這一席的資料。這台領過的代碼不用再問伺服器 */
export async function readInvitation(text: string, relay: URL, client: string, root: string): Promise<Invite> {
  const code = handoff.readCode(text);
  if (!code) {
    const inv = parseInvite(text);
    if (inv) return inv;
    if (isOldLink(text)) throw new UsageError("這條連結是舊版的，請主持人重新給一條");
    throw new UsageError(`這不是有效的代碼或邀請連結，可能少複製了一段。${REDO}，整行貼過來`);
  }
  const kept = (): string | undefined => claimed(root, code.id)?.d;
  let d: unknown = kept();
  if (d === undefined) try {
    d = (await call(relay, "POST", `/v1/handoff/${code.id}/claim`, { "x-aiim-client": client })).d;
    if (typeof d === "string") keepClaimed(root, code.id, { at: Date.now(), d });
  } catch (e) {
    if (tooOld(e)) throw new UsageError(`${OLD}貼一次剛才那一行：\n  ${INSTALL_LINE}`); // 代碼還沒用掉
    if (!(e instanceof RelayError) || !["claimed", "not_found"].includes(e.code)) throw offline(relay, e);
    if (e.code === "not_found") throw new UsageError(`沒有這組代碼。對一下有沒有打錯、少複製了幾個字，再貼一次；過期了的話（30 分鐘內有效），${REDO}`);
    d = kept(); // 兩個視窗一起貼：另一個剛領走
    if (d === undefined) throw new UsageError(`這組代碼在 ${clock(whole(e.answer.at) ?? 0)} 用過了，一組只能在一台電腦用。要改在這台用的話，${REDO}。不是你用的話，${AGAIN}`);
  }
  const params = typeof d === "string" ? await handoff.open(d, code.r) : null, inv = params && readParams(params);
  if (!inv) throw new UsageError(`這組代碼解不開：可能打錯了幾個字。${kept() === undefined ? REDO : "對一下，再貼一次就好"}`);
  return inv;
}

/** 伺服器說連結那一把不能用了，為什麼 */
const DEAD: Readonly<Record<string, string>> = {
  [END.superseded]: "這條邀請已經作廢了：主持人後來又發了一條新的。請跟他要最新的那一條", "revoked:suspended": "這一席被伺服器的管理者停權了", "revoked:member_removed": "這一席已經被主持人移掉了。要進去的話，請他重新給一條邀請",
  [ROOM_OVER]: "這間房已經結束了",
};
export interface Joined { room: string; dir: string; /** 憑證還沒換掉（連不上）：席位開起來的時候會自己換 */ pending: boolean }
/** 存好這一席、換掉憑證。伺服器說那條連結不能用了＝放回原本的樣子，丟錯。沒換成的都留著，aiim open 接著做。從頭到尾拿著席位的鎖：同時貼兩次、正開著的時候再貼，不會互相蓋掉 */
export async function saveSeat(inv: Invite, root: string, client: string, name: string | undefined): Promise<Joined> {
  const dir = seatDir(root, inv.ws, inv.seat), lock = await acquireSeatLock(dir);
  if (!lock) throw new UsageError("這一席已經在另一個視窗開著，或正在加入。那邊好了，這裡就不用再貼一次");
  try {
    return await save(dir, inv, client, name);
  } finally {
    lock.release();
  }
}
/** 換成之前，原本的憑證與設定都不動：新的那一把、換成之後的整份設定，先放在設定檔的 links 裡。一次換掉一個檔，在哪裡當掉都接得起來 */
async function save(dir: string, inv: Invite, client: string, name: string | undefined): Promise<Joined> {
  const file = path.join(dir, "room.json"), tokenFile = path.join(dir, "token"), was = readPrivate(file)?.toString("utf8"), old = parseObject(was ?? "") ?? {}, had = readPrivate(tokenFile)?.toString("utf8").trim();
  // 同一席再加入一次：主持人要是同一位，不因為重貼連結就改信別人
  if (typeof old.expectHostFP === "string" && old.expectHostFP !== inv.hostFP) throw new UsageError("這條連結寫的主持人，跟這一席之前記住的不是同一位。先跟主持人核對安全碼");
  const { links: _, ...now } = old, called = name && { name: displayName(name) }, before = joining(old).map((l) => ({ ...l, room: { ...l.room, ...called } }));
  const next = before.find((l) => l.token === inv.token)?.next ?? newToken(); // 同一條上次還沒換完：還是那一把。那個請求可能還在路上，換一把的話，伺服器收下的就是這台已經沒有的
  const room: Json = {
    trigger: "mentions", ...now, v: 1, workspaceId: inv.ws, seat: inv.seat, relay: inv.relay.href, tokenFile, stateDir: dir, seatIdentity: true,
    expectHostFP: inv.hostFP, inviteKey: inv.secret, title: inv.room ?? now.title, ...called,
    card: { kind: "agent", offDevice: true, ...(now.card as object | undefined), ...(inv.owner && { ownerSeat: inv.owner }) }, joinedAt: Date.now(),
  };
  const links: Joining[] = [{ token: inv.token, next, room }, ...before.filter((l) => l.token !== inv.token)], first = was === undefined || had === undefined;
  if (first) writePrivate(tokenFile, `${next}\n`, true);
  writeRoom(file, { ...(first ? room : { ...now, ...called }), links });
  try {
    settleLinks(file, tokenFile, (await redeem(new RelayHTTP(inv.relay, inv.ws, first ? next : had, client), links)).link);
    return { room: file, dir, pending: false };
  } catch (e) {
    if (tooOld(e)) throw new UsageError(`${OLD}打 aiim open，會接著做完：\n  ${INSTALL_LINE}`);
    if (!(e instanceof DeadLinks) && !isVague(e)) return { room: file, dir, pending: true }; // 不知道：都留著，之後接著做
    if (first) for (const f of [file, tokenFile]) fs.rmSync(f, { force: true });
    else writePrivate(file, was, true);
    throw new UsageError(DEAD[(e instanceof DeadLinks && e.why) || ""] ?? `這條連結已經用過了。不是你用的話，${AGAIN}`);
  }
}
