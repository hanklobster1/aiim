// 打包成一個檔。用法：node scripts/build.mjs [輸出資料夾]（預設 dist）
//   aiim.mjs     整個程式，看得懂的程式碼，後面附用到的別人的程式與它們的授權全文；哪台機器打包雜湊都一樣
//   handoff.js   只有「產生一次性代碼」那一段，給邀請頁、別的程式用（瀏覽器的 ES module）
//   THIRD-PARTY-LICENSES.txt   aiim.mjs 後面附的那些授權，單獨一份
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const at = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url)), out = resolve(process.argv[2] ?? at("dist")), { version } = JSON.parse(readFileSync(at("package.json"), "utf8"));
// 簽新版的那把身分的指紋（scripts/release.mjs --new-key 做的）。測試用 AIIM_RELEASE_KEY 換掉
const key = process.env.AIIM_RELEASE_KEY ?? (existsSync(at("deliver/release-key.txt")) ? readFileSync(at("deliver/release-key.txt"), "utf8").trim() : "");
if (key !== "" && !/^[0-9a-f]{64}$/.test(key)) throw new Error("release-key.txt 要是 64 個十六進位字");
const common = { bundle: true, format: "esm", legalComments: "none", charset: "utf8", metafile: true, absWorkingDir: at("") }; // 註解裡的檔名從這裡算起：從哪個資料夾打包都一樣
const r = await build({
  ...common, entryPoints: [at("src/cli.ts")], outfile: `${out}/aiim.mjs`, platform: "node", target: "node24", define: { __VERSION__: JSON.stringify(version), __RELEASE_KEY__: JSON.stringify(key) },
  external: ["bufferutil", "utf-8-validate"], // ws 的選用原生加速：沒有也照跑
  banner: { js: 'import{createRequire as __cr}from"node:module";const require=__cr(import.meta.url);' },
});
await build({ ...common, entryPoints: [at("src/net/handoff.ts")], outfile: `${out}/handoff.js`, platform: "browser", target: "es2022" });

// 別人的程式要附上它的授權全文（MIT、Apache-2.0 都這樣要求）；同一份全文只放一次
const inputs = Object.keys(Object.values(r.metafile.outputs)[0].inputs), names = new Set(inputs.map((f) => /node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(f)?.[1]).filter(Boolean)), texts = new Map();
const add = (text, who) => texts.set(text, [...(texts.get(text) ?? []), who]);
for (const name of [...names].sort()) {
  const dir = at(`node_modules/${name}`), file = readdirSync(dir).find((f) => /^licen[cs]e/i.test(f));
  if (!file) throw new Error(`${name} 沒有附授權`);
  const text = readFileSync(`${dir}/${file}`, "utf8").trim(), { version: v } = JSON.parse(readFileSync(`${dir}/package.json`, "utf8"));
  add(text, `${name} ${v}`);
}
// 有的套件把別人的程式先包進自己的檔案裡：看它留下的檔名，授權全文放在 deliver/licenses，少一份就停
const inner = new Set(inputs.flatMap((f) => [...readFileSync(at(f), "utf8").matchAll(/#region \S*node_modules\/\.pnpm\/((?:@[^/+]+\+)?[^/@]+@[^/_(]+)/g)].map((m) => m[1].replace("+", "/"))));
for (const p of [...inner].sort()) {
  const file = at(`deliver/licenses/${p.replace("/", "+")}.txt`);
  if (!existsSync(file)) throw new Error(`打包進來的 ${p} 沒有附授權：把它的授權全文放進 ${file}`);
  add(readFileSync(file, "utf8").trim(), p.replace(/@(?=[^@]*$)/, " "));
}
appendFileSync(`${out}/aiim.mjs`, [...texts].map(([text, who]) => `\n/*!\n${who.join(", ")}\n\n${text.replaceAll("*/", "* /")}\n*/\n`).join(""));
writeFileSync(`${out}/THIRD-PARTY-LICENSES.txt`, `These packages are inside aiim.mjs. Licences of the packages only used to build and test it are in their own folders after npm ci.\n${[...texts].map(([text, who]) => `\n${"=".repeat(80)}\n${who.join(", ")}\n\n${text}\n`).join("")}`);
for (const f of ["aiim.mjs", "handoff.js"]) {
  const code = readFileSync(`${out}/${f}`);
  console.log(`${createHash("sha256").update(code).digest("hex")}  ${f}  ${code.length} bytes`);
}
console.log(`用到的別人的程式：${[...names, ...inner].sort().join("、")}`);
