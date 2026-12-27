// Windows 的使用者 PATH：測安裝之前記下來（沒有這個值、是哪一種型別也記），測完只拿掉這一次加的。
import { execFileSync } from "node:child_process";

/** PowerShell 算出來的字。出錯就停：它原本會印完錯誤接著跑，一次沒讀到，就會被當成「本來沒有 PATH」，放回去的時候整個刪掉。值用環境變數帶進去、base64 帶出來：它印東西用舊的字碼頁，路徑裡的中文會變成問號 */
export const powershell = (code: string, env: NodeJS.ProcessEnv): string =>
  Buffer.from(execFileSync("powershell", ["-NoProfile", "-Command", `$ErrorActionPreference = 'Stop'; $r = ${code}; [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(@($r) -join ';'))`], { encoding: "utf8", env, timeout: 60_000 }).trim(), "base64").toString();
/** 直接用 .NET 讀寫，不用 Get-Item 那些：它們要先掃過這台裝的每一個模組，換了新的家目錄每次都從頭掃，GitHub 的機器上一次二十秒 */
const key = (write: boolean): string => `[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $${String(write)})`;
/** 型別與內容（ExpandString;C:\a;C:\b）；沒有這個值＝空的 */
export const lookUserPath = (env: NodeJS.ProcessEnv): string => powershell(`$($k = ${key(false)}; if ($k.GetValueNames() -contains 'Path') { [string]$k.GetValueKind('Path'); $k.GetValue('Path', '', 'DoNotExpandEnvironmentNames') })`, env);
export const userPath = (env: NodeJS.ProcessEnv): string => lookUserPath(env).split(";").slice(1).join(";");
/** 拿掉路徑裡有 mark（這一次的暫存資料夾名字）的那幾項。剩下的跟 was 一樣，就連型別、有沒有這個值都照原樣放回去；不一樣＝這段時間別的安裝程式也改過，留著它的。最後跟檔案總管說一聲 */
export function takeOffUserPath(mark: string, was: string, env: NodeJS.ProcessEnv): void {
  const [kind, ...now] = lookUserPath(env).split(";"), rest = now.filter((p) => !p.includes(mark)), [wasKind, ...wasRest] = was.split(";"), same = rest.join(";") === wasRest.join(";");
  if (rest.length === now.length) return;
  const back = same && was === "" ? "$k.DeleteValue('Path')" : "$k.SetValue('Path', $env:P, [Microsoft.Win32.RegistryValueKind]$env:K)";
  powershell(`$($k = ${key(true)}; ${back}; [Environment]::SetEnvironmentVariable('AIIM_PATH_CHANGED', $null, 'User'))`, { ...env, K: same ? wasKind : kind, P: rest.join(";") });
}
