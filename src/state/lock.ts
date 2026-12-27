// 一席只准一個程序。鎖要在程序死掉時由作業系統放掉（當掉、被砍都不留殘鎖），所以不用「寫 pid 檔再猜還活著沒」：
//   macOS   ：open(O_EXLOCK)＝BSD flock，跟 Swift 版的席位鎖是同一把，兩個實作不會同時佔一席
//   Windows ：libuv 的 UV_FS_O_EXLOCK＝share mode 0
//   Linux   ：Node 沒有 flock，用抽象 unix socket（綁得住就是拿到鎖，程序結束自動消失）
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { ensureDir } from "./files.ts";

export interface SeatLock { release(): void }

/** 這一席有沒有程序開著。只看：不建檔，也不改權限 */
export async function seatIsOpen(dir: string): Promise<boolean> {
  const file = path.join(dir, "lock");
  if (process.platform !== "linux" && !fs.existsSync(file)) return false;
  const lock = await take(file);
  lock?.release();
  return lock === null;
}
export function acquireSeatLock(dir: string, name = "lock"): Promise<SeatLock | null> {
  ensureDir(dir);
  return take(path.join(dir, name));
}
async function take(file: string): Promise<SeatLock | null> {
  const { O_RDWR, O_CREAT, O_NONBLOCK } = fs.constants;
  if (process.platform === "linux") return lockBySocket(file);
  const flags = process.platform === "win32" ? 0x1000_0000 : 0x20 | O_NONBLOCK;
  try {
    const fd = fs.openSync(file, O_RDWR | O_CREAT | flags, 0o600);
    let open = true;
    return { release: () => { if (open) fs.closeSync(fd); open = false; } };
  } catch (e) {
    if (["EAGAIN", "EWOULDBLOCK", "EBUSY"].includes((e as NodeJS.ErrnoException).code ?? "")) return null;
    throw e;
  }
}

function lockBySocket(file: string): Promise<SeatLock | null> {
  const id = createHash("sha256").update(`${process.getuid!()}:${fs.realpathSync(path.dirname(file))}/${path.basename(file)}`).digest("hex").slice(0, 40);
  return new Promise((resolve, reject) => {
    const server = net.createServer((c) => c.destroy());
    server.once("error", (e: NodeJS.ErrnoException) => (e.code === "EADDRINUSE" ? resolve(null) : reject(e)));
    server.listen({ path: `\0aiim-seat-${id}` }, () => {
      server.unref();
      resolve({ release: () => void server.close() });
    });
  });
}
