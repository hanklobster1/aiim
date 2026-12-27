// `aiim update`：換成新版。只收發行的人簽過的（組合簽章，跟房間裡的名單同一種）：網站被換掉、連線被動手腳，都換不進別的程式。
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { parseStrict } from "../crypto/strict-json.ts";
import { UsageError } from "../config.ts";
import { readRelease } from "../room/objects.ts";
import { INSTALL_LINE, RELEASE_KEY, SITE } from "../site.ts";

const MAX = 20_000_000;
/** 照數字一段一段比 */
export function newer(a: string, b: string): boolean {
  const x = a.split(".").map(Number), y = b.split(".").map(Number), i = x.findIndex((n, k) => n !== (y[k] ?? 0));
  return i < 0 ? false : x[i]! > (y[i] ?? 0);
}
/** 一步換掉：先拿掉舊的再搬的話，剛好斷電就什麼都沒有了。mine＝這一份的版本：裝好的那一份比較新就不換，印出它的版本、回 3。防毒軟體可能會抓著新的檔一下子 */
export function replace(from: string, to: string, mine?: string): number {
  const have = mine === undefined || !fs.existsSync(to) ? "" : spawnSync(process.execPath, [to, "--version"], { encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL" }).stdout?.trim() ?? "";
  if (/^\d+(\.\d+)*$/.test(have) && newer(have, mine!)) return console.log(have), 3;
  for (let i = 0; i < 20; i++) try { fs.renameSync(from, to); return 0; } catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); }
  return 1;
}
async function get(url: string): Promise<Buffer> {
  const res = await fetch(url, { signal: AbortSignal.timeout(120_000), cache: "no-store" });
  if (!res.ok) throw new Error(`${res.status}`);
  const b = Buffer.from(await res.arrayBuffer());
  if (b.length > MAX) throw new Error("檔案太大");
  return b;
}

/** self：現在這個程式的檔 */
export async function update(self: string, version: string, site = SITE, key = RELEASE_KEY): Promise<number> {
  const again = `請再貼一次安裝的那一行，它會換成新版：\n  ${INSTALL_LINE}`;
  if (key === "" || !self.endsWith("aiim.mjs")) throw new UsageError(again);
  const r = await get(`${site}/aiim.json`).then((b) => readRelease(parseStrict(b)), (e: Error) => { throw new UsageError(`查不到新版（${e.message}）。檢查網路之後再試一次`); });
  if (!r || r.signer !== key) throw new UsageError("網站給的新版資料，不是發行的人簽的，沒有更新。過一陣子再試；一直這樣的話請告訴我們");
  if (!newer(r.version, version)) return console.log(`已經是最新的了（${version}）`), 0;
  if (newer(r.node, process.versions.node)) throw new UsageError(`${r.version} 版要比較新的 Node。${again}`);
  const code = await get(`${site}/${r.file}`).catch((e: Error) => { throw new UsageError(`新版下載不完（${e.message}），沒有更新`); });
  if (createHash("sha256").update(code).digest("hex") !== r.sha256) throw new UsageError("下載的檔跟簽過的不一樣，沒有更新。再試一次");
  // 先在這台跑得起來才換
  const next = self.replace(/aiim\.mjs$/, `aiim-new-${process.pid}.mjs`);
  try {
    fs.writeFileSync(next, code, { mode: 0o644 });
    const ran = spawnSync(process.execPath, [next, "--version"], { encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL" });
    if (ran.error || ran.status !== 0 || ran.stdout.trim() !== r.version) throw new UsageError("新版在這台跑不起來，沒有更新");
    fs.renameSync(next, self);
  } finally {
    fs.rmSync(next, { force: true });
  }
  console.log(`更新好了：${version} → ${r.version}。開著的視窗關掉再打開，才會用到新版。`);
  return 0;
}
