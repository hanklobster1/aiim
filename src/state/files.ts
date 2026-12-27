// 機密小檔的讀寫：只有自己讀得到、寫到一半不會留下壞檔。
//
// macOS、Linux 看權限位；Windows 的 Node 沒有權限位可看（mode 只剩唯讀旗標），靠的是資料夾繼承使用者設定檔的 ACL
// （本人、SYSTEM、Administrators），建立時不另外放寬。
import fs from "node:fs";
import path from "node:path";

export const isWindows = process.platform === "win32";
/** 檔案有問題、要使用者自己處理的：說明寫給他看 */
export class FileError extends Error {}
export class InsecureFile extends FileError {}

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!isWindows) fs.chmodSync(dir, 0o700);
}

/** Windows 上防毒、索引程式會短暫開著剛寫好的檔，rename 會回 EPERM／EBUSY：等一下再試 */
function rename(from: string, to: string): void {
  for (let i = 0; ; i++) {
    try {
      return fs.renameSync(from, to);
    } catch (e) {
      if (!isWindows || i >= 20 || !["EPERM", "EACCES", "EBUSY"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 + i * 5);
    }
  }
}

/** 暫存檔＋改名：從建立那一刻就是 0600。durable＝突然斷電也要在：丟了就再也進不去的（憑證、身分） */
export function writePrivate(file: string, data: string | Uint8Array, durable = false): void {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}`;
  fs.rmSync(tmp, { force: true });
  try {
    fs.writeFileSync(tmp, data, { mode: 0o600, flag: "wx", flush: durable });
    rename(tmp, file);
    if (durable && !isWindows) {
      const dir = fs.openSync(path.dirname(file), "r");
      try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
    }
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/** 寫不進去就丟錯。要做一件不能重來的事（領代碼）之前先看 */
export function checkWritable(dir: string): void {
  const f = path.join(dir, `.write-${process.pid}`);
  writePrivate(f, "0".repeat(16_384)); // 磁碟滿了，空的檔還是建得起來
  fs.rmSync(f);
}

/** 沒有這個檔＝null；有、但不是「自己的、別人讀不到的一般檔」就丟錯，不默默採用 */
export function readPrivate(file: string): Buffer | null {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  if (!st.isFile()) throw new InsecureFile(`不是一般檔案：${file}`);
  if (!isWindows && ((st.mode & 0o077) !== 0 || st.uid !== process.getuid!())) throw new InsecureFile(`檔案權限不安全（要 0600 或 0400、屬於自己）：${file}`);
  return fs.readFileSync(file);
}
