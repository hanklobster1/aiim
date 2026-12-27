// 資料夾在哪裡。AIIM_DATA_DIR 優先（跟 App 同一個環境變數）；沒設就用各平台放「程式資料」的地方。
import os from "node:os";
import path from "node:path";

export const expandHome = (p: string): string => (p === "~" || /^~[/\\]/.test(p) ? path.join(os.homedir(), p.slice(1)) : p);

export function dataDir(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  if (env.AIIM_DATA_DIR) return path.resolve(expandHome(env.AIIM_DATA_DIR)); // 一個字都不改：安裝腳本用的是同一個，名字尾巴有空白的是另一個資料夾
  const home = os.homedir();
  if (platform === "darwin") return path.join(home, "Library", "Application Support", "AIIM");
  if (platform === "win32") return path.join(env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "AIIM");
  return path.join(env.XDG_DATA_HOME || path.join(home, ".local", "share"), "aiim");
}
export const seatDir = (root: string, ws: string, seat: string): string => path.join(root, "agent-seats", `${ws}-${seat}`);
