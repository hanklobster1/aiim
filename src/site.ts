// 跟網域有關的字只寫在這裡。安裝腳本由 scripts/release.mjs 從這裡填。
/** 下載頁、邀請頁 */
export const SITE = "https://aiim.merkledigital.co";
/** 官方的伺服器：一次性代碼裡沒有寫是哪一台，沒有另外指定就到這裡領 */
export const RELAY = "https://relay.merkledigital.co";
/** 簽新版的那把身分的指紋（deliver/release-key.txt，打包時填）。空的＝還沒有：更新就再貼一次安裝的那一行 */
declare const __RELEASE_KEY__: string;
export const RELEASE_KEY = typeof __RELEASE_KEY__ === "string" ? __RELEASE_KEY__ : "";
/** 只裝、不加入：裝過的會換成新版 */
export const INSTALL_LINE = process.platform === "win32" ? `irm ${SITE}/i.ps1 | iex` : `curl -fsSL ${SITE}/i.sh | sh`;
