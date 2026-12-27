// 做出要原封不動放到網站根目錄的那幾個檔：i.sh、i.ps1、i.cmd、aiim-<版本>.mjs，有簽章的鑰匙再加 aiim.json（給 aiim update 看的）。
//   node scripts/release.mjs [--out 資料夾] [--key 私鑰檔]     先跑過 scripts/build.mjs。預設放 dist/site（--app、--node：測試換成自己的檔與 Node 清單）
//   node scripts/release.mjs --new-key <私鑰檔>               第一次：做一把簽新版用的身分，指紋寫進 deliver/release-key.txt
// 私鑰檔只留在發行的人自己的電腦上，不進 repo；弄丟了，裝好的人就只能再貼一次安裝的那一行。
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const at = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url)), sha = (b) => createHash("sha256").update(b).digest("hex");
const { values: o } = parseArgs({ options: { out: { type: "string", default: at("dist/site") }, app: { type: "string", default: at("dist/aiim.mjs") }, node: { type: "string", default: at("deliver/node.txt") }, key: { type: "string" }, "new-key": { type: "string" } } });
const { IdentityKey } = await import("../src/crypto/suite1.ts"), { sign, readRelease } = await import("../src/room/objects.ts"), { SITE } = await import("../src/site.ts");
if (o["new-key"]) {
  const key = new IdentityKey();
  writeFileSync(o["new-key"], key.raw, { mode: 0o600, flag: "wx" });
  writeFileSync(at("deliver/release-key.txt"), `${key.fingerprint}\n`);
  console.log(`私鑰：${o["new-key"]}（請另外備份）\n指紋寫進 deliver/release-key.txt：${key.fingerprint}\n重新打包之後，新裝的人才認得它。`);
  process.exit(0);
}

const app = readFileSync(o.app), version = execFileSync(process.execPath, [o.app, "--version"], { encoding: "utf8" }).trim(), file = `aiim-${version}.mjs`;
const lines = readFileSync(o.node, "utf8").split("\n").filter((l) => l && !l.startsWith("#")).map((l) => l.split(/\s+/));
const node = lines.find(([k]) => k === "version")[1], sums = lines.filter(([k]) => k !== "version").map(([h, f]) => [f, h]);
const fill = (name, shas) => {
  const v = { SITE, VERSION: version, AIIM_SHA: sha(app), NODE_VERSION: node, NODE_SHAS: shas };
  return readFileSync(at(`deliver/${name}`), "utf8").replace(/\r\n/g, "\n").replace(/@([A-Z_]+)@/g, (_, k) => v[k] ?? (() => { throw new Error(`${name} 裡的 @${k}@ 沒有東西可填`); })());
};
const ascii = (name, text) => { if (/[^\x00-\x7f]/.test(text)) throw new Error(`${name} 要全部是 ASCII（原因寫在那個檔的開頭）`); return text; };
mkdirSync(o.out, { recursive: true });
// 整個資料夾會原封不動放上網站：上一版的檔混在裡面，或 aiim.json 寫的是上一版，都不行
const ours = ["i.sh", "i.ps1", "i.cmd", file];
for (const n of [...ours, "aiim.json"]) rmSync(`${o.out}/${n}.part`, { force: true }); // 上次寫到一半（磁碟滿了）
const others = readdirSync(o.out).filter((n) => ![...ours, ".DS_Store", ...(o.key ? ["aiim.json"] : [])].includes(n));
if (others.length > 0) throw new Error(`${o.out} 裡還有別的檔（${others.join("、")}）：先把整個資料夾移走再跑一次`);
const put = (name, data) => { writeFileSync(`${o.out}/${name}.part`, data); renameSync(`${o.out}/${name}.part`, `${o.out}/${name}`); console.log(`${sha(data)}  ${name}`); };
put("i.sh", fill("i.sh", sums.filter(([f]) => f.endsWith(".tar.gz")).map(([f, h]) => `      ${f.slice(`node-v${node}-`.length, -7)}) sum=${h} ;;`).join("\n")));
put("i.ps1", ascii("i.ps1", fill("i.ps1", sums.filter(([f]) => f.endsWith(".exe")).map(([f, h]) => `${/win-(\w+)/.exec(f)[1]} = '${h}'`).join("; "))));
put("i.cmd", ascii("i.cmd", fill("i.cmd", "")).replace(/\r?\n/g, "\r\n")); // 命令提示字元的批次檔要 CRLF
put(file, app);
if (o.key) {
  const key = new IdentityKey(readFileSync(o.key)), wire = sign("release", { ts: Date.now(), version, file, sha256: sha(app), node: "24.15" }, key);
  const pinned = process.env.AIIM_RELEASE_KEY ?? readFileSync(at("deliver/release-key.txt"), "utf8").trim();
  if (readRelease({ ...wire })?.signer !== pinned) throw new Error("這把私鑰不是 release-key.txt 寫的那一把");
  put("aiim.json", `${JSON.stringify(wire)}\n`);
} else console.log("沒有給 --key：不做 aiim.json，aiim update 會請人再貼一次安裝的那一行");
