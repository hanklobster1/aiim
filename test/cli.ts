// 照使用者的走法起這個程式。AIIM_CLI 可以換成打包好的那個檔（npm run build 之後 AIIM_CLI=dist/aiim.mjs）
import { execFile, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export const CLI: [string, string] = [process.execPath, path.resolve(process.env.AIIM_CLI ?? fileURLToPath(new URL("../src/cli.ts", import.meta.url)))];
export interface Ran { code: number; out: string }
const LIMIT = 120_000;
/** 起一個程式、等它結束。假的伺服器跟測試同一個程序，不能用同步的等。open＝stdin 留著不關 */
export async function exec(bin: string, args: string[], env: Record<string, string>, cwd?: string, open = false): Promise<Ran> {
  const p = promisify(execFile)(bin, args, { env, cwd, encoding: "utf8" }), late = Promise.withResolvers<never>();
  // 太久了就停，算失敗。不等它真的結束：停不掉的、還有別的程式占著它的輸出的，會一直等下去
  const slow = setTimeout(() => {
    // Windows 要連它起的一起停：只停它的話，它起的安裝腳本還會接著改這台的 PATH
    const stopped = process.platform === "win32" ? spawnSync("taskkill", ["/T", "/F", "/PID", String(p.child.pid)], { timeout: 10_000 }).status === 0 : p.child.kill("SIGKILL");
    for (const s of [p.child.stdout, p.child.stderr]) s?.destroy();
    p.child.unref();
    late.reject(new Error(`兩分鐘還沒跑完，${stopped ? "停掉了" : "也停不掉"}：${bin} ${args.join(" ")}`));
  }, LIMIT);
  if (!open) p.child.stdin!.end();
  return Promise.race([late.promise, p.then(({ stdout, stderr }) => ({ code: 0, out: stdout + stderr }), (e: { code: number; stdout: string; stderr: string }) => ({ code: e.code, out: e.stdout + e.stderr }))]).finally(() => clearTimeout(slow));
}
export const aiim = (args: string[], env: Record<string, string>): Promise<Ran> => exec(CLI[0], [CLI[1], ...args], env);
