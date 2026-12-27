// 席位狀態檔（state.json）與席位私鑰（identity.v4）。跟 Swift 版的 AgentSeatStore 同一個資料夾、同樣的欄位；不認得的鍵原樣留著。
import fs from "node:fs";
import path from "node:path";
import { parseObject } from "../bytes.ts";
import { IdentityKey } from "../crypto/suite1.ts";
import type { RoomPolicy } from "../room/body.ts";
import type { SeatCard } from "../seat/card.ts";
import type { SeatMessage } from "../seat/core.ts";
import { FileError, readPrivate, writePrivate } from "./files.ts";

/** aiim open 想好了的一題。m＝那一題，照想的時候的樣子 */
export interface Answer {
  m: SeatMessage;
  /** 貼出去的編號：同一段再送一次，伺服器認得 */
  id: string;
  parts: string[]; at: number;
  /** 確定貼出去幾段 */
  sent: number;
  /** 每一段封過的每一份：沒等到回音的，補課的時候憑它認出那是這台貼的 */
  mids: string[][];
}
export interface SeatState {
  v: 1;
  /** 已處理到哪一則；沒有＝從沒進過這房 */
  lastSeenSeq?: number;
  hostFP?: string;
  roomPolicy?: RoomPolicy;
  roomPolicySeq?: number;
  loopPausedSeats?: string[];
  stickyAISeats?: string[];
  /** 這席用自己的私鑰 */
  seatIdentity?: boolean;
  /** 已處理位置越過了、還沒處理完的晚到 */
  lateUnackedSeqs?: number[];
  memberIdentityFP?: Record<string, string>;
  humanSeats?: string[];
  ownSeqs?: number[];
  /** 自己的名片、編輯、刪除是第幾則（最近的）。只拿來看伺服器清掉的是不是自己的 */
  ownControls?: number[];
  /** 大家報過的名字與名片。讀過了伺服器就不會再給：不存的話，重開之後就不認得人 */
  people?: Record<string, { name?: string; card?: SeatCard }>;
  /** 這一席在另一個地方打開了，那時候這台處理到第幾則。接回來就清掉 */
  replacedAt?: number;
  /** 送出去了、不知道到了沒有的：h＝哪一則（不存原文），base＝用過的編號，after＝那時候看到第幾則，at＝什麼時候。照說好的「同樣的字再送一次」，重開之後也只會有一則 */
  unsure?: { h: string; base: string; after: number; at: number }[];
  /** aiim open：最近一天什麼時候回過（一天的上限，關掉再開也算） */
  answeredAt?: number[];
  /** aiim open：想好了、還沒貼完的，一題一份 */
  answers?: Answer[];
  /** aiim open：有結果了、前面還有沒回的那幾題：讀到哪還不能越過它們，伺服器會再給一次 */
  finished?: number[];
}

const CORRUPT = "state.json.corrupt-";

export class SeatStore {
  readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
  }
  /** 這一席以前開過。內容壞了、改名留著的也算：不然會當成第一次來，換一把新的身分 */
  get ran(): boolean {
    return fs.readdirSync(this.dir).some((f) => f === "state.json" || f.startsWith(CORRUPT));
  }
  file(name: string): string {
    return path.join(this.dir, name);
  }
  load(): { state: SeatState; warning?: string } {
    const file = this.file("state.json");
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { state: { v: 1 } };
      throw new FileError(`席位狀態檔讀不到：${file}（${(e as Error).message}）`); // 當成新的寫下去，會把原本那一份蓋掉
    }
    const o = parseObject(text);
    if (o) return { state: { ...(o as Partial<SeatState>), v: 1 } };
    fs.renameSync(file, this.file(CORRUPT + Date.now()));
    return { state: { v: 1 }, warning: `席位狀態檔的內容壞了，改名留著（${file}）——大家的名字、今天回過幾則這些要重新記` };
  }
  save(s: SeatState, durable = false): void {
    writePrivate(this.file("state.json"), JSON.stringify(s), durable);
  }

  /**
   * 這一席的身分私鑰（80 bytes 的種子）。主持人放行的是這席第一次出示的身分，所以弄丟了不能默默換一把：
   * 有跑過（state.json 在）、私鑰卻不見了＝拒絕啟動。
   */
  identity(state: SeatState): IdentityKey {
    const file = this.file("identity.v4"), raw = readPrivate(file);
    if (raw) {
      if (raw.length !== 80) throw new FileError(`席位私鑰格式不對：${file}`);
      return new IdentityKey(raw);
    }
    if (this.ran) {
      throw new FileError(state.seatIdentity
        ? `這席的席位私鑰遺失（${this.dir}）：主持人認的是那一把，換新的會被擋下來。請主持人移除這席，再重新邀請`
        : `這席之前用裝置身分進過房（${this.dir}），改用席位私鑰會被主持人擋下來。請另外要一個新的席位`);
    }
    const key = new IdentityKey();
    writePrivate(file, key.raw, true);
    return key;
  }
}
