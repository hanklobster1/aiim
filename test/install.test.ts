// 安裝腳本、更新：在本機開一個放那幾個檔的網站，照使用者的走法貼一行。官方的 Node 用這台自己的這一個代替（清單裡的雜湊跟著換）。
// PowerShell 的那一支：找得到 pwsh、powershell 才跑（Windows 的 CI 兩個都有；別的平台可以用 PWSH 指定）。
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { IdentityKey } from "../src/crypto/suite1.ts";
import { exec as run, type Ran } from "./cli.ts";
import { lookUserPath, takeOffUserPath } from "./user-path.ts";

const win = process.platform === "win32", root = fileURLToPath(new URL("..", import.meta.url)), dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiim-install-")), site = path.join(dir, "site");
const sha = (f: string): string => createHash("sha256").update(fs.readFileSync(f)).digest("hex"), VERSION = "9.9.9", key = new IdentityKey(), asked: string[] = [];
const node = (args: string[], env: Record<string, string> = {}): string => execFileSync(process.execPath, args, { cwd: root, encoding: "utf8", env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "inherit"] });
/** 換一個版本號：要一個真的跑得起來的「新版」 */
function bundle(version: string): string {
  const f = path.join(dir, `app-${version}.mjs`), code = fs.readFileSync(path.join(dir, "aiim.mjs"), "utf8"), changed = code.replace(/(VERSION\d* = true \? ")[^"]+/, `$1${version}`);
  assert.notEqual(changed, code);
  fs.writeFileSync(f, changed);
  return f;
}
const release = (version: string, out: string, nodes = "node.txt"): string => node(["scripts/release.mjs", "--app", bundle(version), "--node", path.join(dir, nodes), "--out", out, "--key", path.join(dir, "key")], { AIIM_RELEASE_KEY: key.fingerprint });
let server: http.Server, url = "", at = site;
/** Windows 的安裝腳本會改使用者的 PATH，中途被關掉就留在那裡：自己的電腦上不跑 */
const touchesPath = win && process.env.AIIM_TEST_PATH !== "1" && "會改到你的 PATH，要設 AIIM_TEST_PATH=1 才跑";
const wasPath = win && !touchesPath ? lookUserPath(process.env) : "";
/** 寫進 shell 指令裡 */
const sq = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`;

before(async () => {
  node(["scripts/build.mjs", dir], { AIIM_RELEASE_KEY: key.fingerprint });
  fs.writeFileSync(path.join(dir, "key"), key.raw, { mode: 0o600 });
  const official = path.join(dir, "dist", `v${VERSION}`), cpu = process.arch, plat = `${win ? "win" : process.platform}-${cpu}${process.platform === "linux" && !("glibcVersionRuntime" in (process.report.getReport() as { header: object }).header) ? "-musl" : ""}`, lines = [`version ${VERSION}`];
  for (const c of ["x64", "arm64"]) {
    fs.mkdirSync(path.join(official, `win-${c}`), { recursive: true });
    fs.copyFileSync(process.execPath, path.join(official, `win-${c}`, "node.exe"));
    lines.push(`${sha(path.join(official, `win-${c}`, "node.exe"))}  win-${c}/node.exe`);
  }
  /** 官方那一包：裡面的 node 做什麼，由 script 決定 */
  const pack = (v: string, script: string): string => {
    const name = `node-v${v}-${plat}`, tree = path.join(dir, name), to = path.join(dir, "dist", `v${v}`);
    fs.mkdirSync(path.join(tree, "bin"), { recursive: true });
    fs.mkdirSync(to, { recursive: true });
    fs.writeFileSync(path.join(tree, "bin", "node"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(tree, "LICENSE"), "x");
    execFileSync("tar", ["-czf", path.join(to, `${name}.tar.gz`), "-C", dir, name]);
    return `${sha(path.join(to, `${name}.tar.gz`))}  ${name}.tar.gz`;
  };
  if (!win) {
    lines.push(pack(VERSION, `exec ${sq(process.execPath)} "$@"`));
    fs.writeFileSync(path.join(dir, "node-atomic.txt"), `version 9.9.8\n${pack("9.9.8", 'echo "node: error while loading shared libraries: libatomic.so.1: cannot open shared object file: No such file or directory" >&2; exit 127')}\n`);
    fs.writeFileSync(path.join(dir, "node-old.txt"), `version 9.9.7\n${pack("9.9.7", 'echo "version GLIBC_2.28 not found" >&2; exit 1')}\n`);
  }
  fs.writeFileSync(path.join(dir, "node.txt"), `${lines.join("\n")}\n`);
  release("1.2.3", site);
  server = http.createServer((q, s) => {
    asked.push(q.url!);
    s.setHeader("content-type", "text/plain; charset=utf-8");
    fs.createReadStream(q.url!.startsWith("/dist/") ? path.join(dir, q.url!) : path.join(at, q.url!)).on("error", () => { s.statusCode = 404; s.end(); }).pipe(s);
  });
  await new Promise<void>((r) => { server.listen(0, "127.0.0.1", r); });
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.close();
  try {
    if (win && !touchesPath) takeOffUserPath(path.basename(dir), wasPath, process.env); // 安裝腳本把這次的暫存資料夾寫進真的使用者 PATH
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

/** 同一個網站，只有程式那個檔被換過 */
function tampered(): string {
  const bad = fs.mkdtempSync(path.join(dir, "bad-"));
  fs.cpSync(site, bad, { recursive: true });
  fs.appendFileSync(path.join(bad, "aiim-1.2.3.mjs"), "//");
  return bad;
}

/** 系統自己裝了 Node 的話（/usr/bin/node），前面放一個跑不起來的擋住：當成這台沒有 */
const noNode = ((): string => {
  if (!fs.existsSync("/usr/bin/node") && !fs.existsSync("/bin/node")) return "/usr/bin:/bin";
  const broken = path.join(dir, "no-node");
  fs.mkdirSync(broken);
  fs.writeFileSync(path.join(broken, "node"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  return `${broken}:/usr/bin:/bin`;
})();
/** 全新的使用者，家目錄的名字有空白、引號、中文。LANG 跟真的終端機一樣設：macOS 的 sh 在 UTF-8 底下，會把 $X 後面緊接的中文當成變數名字的一部分 */
const person = (more: Record<string, string> = {}): Record<string, string> => {
  const home = fs.mkdtempSync(path.join(dir, "O'Brien 王 "));
  return { HOME: home, LANG: "en_US.UTF-8", PATH: noNode, AIIM_SITE: url, AIIM_NODE_SITE: `${url}/dist`, AIIM_DATA_DIR: path.join(home, "data"), ...more };
};
const paste = (env: Record<string, string>, args = ""): Promise<Ran> => run("/bin/sh", ["-c", `curl -fsSL ${url}/i.sh | sh -s -- ${args}`], env);
const installed = (env: Record<string, string>): string => path.join(env.HOME!, ".local/bin/aiim");

test("打包：從哪個資料夾打包都一模一樣，裡面沒有這台的路徑", () => {
  const again = path.join(dir, "again");
  execFileSync(process.execPath, [path.join(root, "scripts/build.mjs"), again], { cwd: os.tmpdir(), env: { ...process.env, AIIM_RELEASE_KEY: key.fingerprint }, stdio: "ignore" });
  for (const f of ["aiim.mjs", "handoff.js"]) assert.equal(sha(path.join(again, f)), sha(path.join(dir, f)), f);
  const there = fs.mkdtempSync(path.join(dir, "there-"));
  execFileSync(process.execPath, [path.join(root, "scripts/build.mjs"), "out"], { cwd: there, env: { ...process.env, AIIM_RELEASE_KEY: key.fingerprint }, stdio: "ignore" }); // 相對的：從打指令的那個資料夾算
  assert.equal(sha(path.join(there, "out", "aiim.mjs")), sha(path.join(dir, "aiim.mjs")));
  assert.ok(!fs.existsSync(path.join(root, "out")));
  assert.ok(!fs.readFileSync(path.join(dir, "aiim.mjs"), "utf8").includes(os.homedir()));
});

test("發行：同一版重做一模一樣（有時間的只有 aiim.json）；別的版本的檔不混在一起", () => {
  const files = ["i.sh", "i.ps1", "i.cmd", "aiim-1.2.3.mjs"], sums = (): string[] => files.map((f) => sha(path.join(site, f))), was = sums();
  release("1.2.3", site);
  assert.deepEqual([sums(), fs.readdirSync(site).sort()], [was, [...files, "aiim.json"].sort()]);
  assert.throws(() => release("1.2.4", site), /status|failed/i);
  assert.deepEqual(sums(), was);
  for (const f of ["i.sh.part", "aiim.json.part"]) fs.writeFileSync(path.join(site, f), "寫到一半"); // 上次磁碟滿了
  release("1.2.3", site);
  assert.deepEqual([sums(), fs.readdirSync(site).sort()], [was, [...files, "aiim.json"].sort()]);
});

test("i.sh：變數後面緊接中文的要寫成 ${X}：macOS 的 sh 會把中文當成名字的一部分，整支停掉", () => {
  assert.deepEqual(fs.readFileSync(path.join(root, "deliver/i.sh"), "utf8").match(/\$[A-Za-z_]\w*[^\x00-\x7f]/g), null);
});

test("i.sh：沒有 Node 就抓官方的；第二次不用再抓；裝好的指令跑得起來", { skip: win }, async () => {
  const env = person(), first = await paste(env);
  assert.equal(first.code, 0, first.out);
  assert.match(first.out, /這台沒有夠新的 Node[\s\S]*aiim 1\.2\.3 裝好了[\s\S]*還找不到 aiim 這個指令[\s\S]*~\/\.local\/bin\/aiim join/);
  assert.deepEqual(await run(installed(env), ["--version"], env), { code: 0, out: "1.2.3\n" });
  asked.length = 0;
  const again = await paste({ ...env, PATH: `${path.dirname(installed(env))}:${env.PATH}` });
  assert.doesNotMatch(again.out, /還找不到|抓/);
  assert.deepEqual(asked, ["/i.sh"], "已經有的不再抓");
  assert.deepEqual(fs.readdirSync(path.join(env.AIIM_DATA_DIR!, "agent")).sort(), ["aiim.mjs", `node-v${VERSION}`]);
});

test("i.sh：有夠新的 Node 就用它；太舊、少了加密的不用", { skip: win }, async () => {
  const good = person(), bins = path.join(good.HOME!, "bin");
  fs.mkdirSync(bins);
  fs.symlinkSync(process.execPath, path.join(bins, "node"));
  asked.length = 0;
  assert.equal((await paste({ ...good, PATH: `${bins}:${good.PATH}` })).code, 0);
  assert.deepEqual(asked, ["/i.sh", "/aiim-1.2.3.mjs"]);
  assert.ok(fs.readFileSync(installed(good), "utf8").includes(sq(fs.realpathSync(process.execPath))), "記真正的路徑，不是捷徑");
  const old = person(), stale = path.join(old.HOME!, "bin");
  fs.mkdirSync(stale);
  fs.writeFileSync(path.join(stale, "node"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  assert.match((await paste({ ...old, PATH: `${stale}:${old.PATH}` })).out, /這台沒有夠新的 Node/);
  fs.writeFileSync(path.join(stale, "node"), "#!/bin/sh\necho 'managed Node not found'\nexit 1\n", { mode: 0o755 }); // 版本管理工具的空殼
  assert.match((await paste({ ...person(), PATH: `${stale}:${old.PATH}` })).out, /這台沒有夠新的 Node/);
});

test("i.sh：資料夾寫 ~ 開頭的，換一個地方也叫得動；指令放不進去就說沒裝好", { skip: win }, async () => {
  const env: Record<string, string> = { ...person(), AIIM_DATA_DIR: "~/我的 資料" }, r = await paste(env);
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.existsSync(path.join(env.HOME!, "我的 資料", "agent", "aiim.mjs")));
  assert.deepEqual(await run(installed(env), ["--version"], env, "/"), { code: 0, out: "1.2.3\n" });
  const stuck = person(), bin = path.join(stuck.HOME!, ".local/bin");
  fs.mkdirSync(path.join(bin, "aiim"), { recursive: true });
  fs.writeFileSync(path.join(bin, "aiim", "x"), "");
  fs.chmodSync(bin, 0o500);
  const no = await paste(stuck);
  fs.chmodSync(bin, 0o700);
  assert.notEqual(no.code, 0);
  assert.doesNotMatch(no.out, /裝好了/);
  const folder = person(); // 有一個同名的資料夾：mv 會把指令放進去，還說成功
  fs.mkdirSync(path.join(folder.HOME!, ".local/bin/aiim"), { recursive: true });
  const same = await paste(folder);
  assert.deepEqual([same.code, /放不進 .*同名的資料夾/.test(same.out), same.out.includes("裝好了")], [1, true, false], same.out);
});

test("i.sh：抓下來的 Node 跑不起來：少了 libatomic（精簡的 Debian、Ubuntu）說得出裝什麼，別的原因照它自己說的印", { skip: win }, async (t) => {
  t.after(() => { at = site; });
  for (const [nodes, why] of [["node-atomic.txt", /少了 Node 要用的[\s\S]*apt install libatomic1.*apk add libatomic/], ["node-old.txt", /跑不起來[\s\S]*GLIBC_2\.28 not found/]] as const) {
    at = path.join(dir, nodes.replace(".txt", "-site"));
    release("1.2.3", at, nodes);
    const env = person(), r = await paste(env);
    assert.deepEqual([r.code, why.test(r.out), fs.existsSync(installed(env))], [1, true, false], r.out);
  }
});

/** PATH 前面放一個假的工具 */
const shim = (tool: string, script: string): string => {
  const d = fs.mkdtempSync(path.join(dir, "shim-"));
  fs.writeFileSync(path.join(d, tool), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return d;
};
test("i.sh：磁碟滿了說得出是磁碟，不說檢查網路；抓到一半的不留在滿了的磁碟上", { skip: win }, async () => {
  const real = execFileSync("/bin/sh", ["-c", "command -v curl"], { encoding: "utf8" }).trim(), half = 'for a; do last=$a; done; case "$last" in *.tar.gz) ;; *) exec ' + sq(real) + ' "$@" ;; esac; while [ $# -gt 1 ]; do [ "$1" = -o ] && echo half > "$2"; shift; done; exit ';
  for (const [bins, why] of [[shim("curl", `${half}23`), /寫不進.*磁碟滿了/], [shim("curl", `${half}28`), /下載失敗.*檢查網路/], [shim("tar", "exit 1"), /解不開.*磁碟滿了/]] as const) {
    const env = person(), r = await paste({ ...env, PATH: `${bins}:${env.PATH}` });
    assert.deepEqual([r.code, why.test(r.out), fs.readdirSync(path.join(env.AIIM_DATA_DIR!, "agent"))], [1, true, []], r.out);
  }
});
test("i.sh：兩個視窗一起貼，兩個都裝得好，不留下別的檔", { skip: win }, async () => {
  const env = person(), both = await Promise.all([paste(env), paste(env)]);
  assert.deepEqual([both.map((r) => r.code), fs.readdirSync(path.join(env.AIIM_DATA_DIR!, "agent")).sort(), fs.readdirSync(path.dirname(installed(env)))], [[0, 0], ["aiim.mjs", `node-v${VERSION}`], ["aiim"]], both.map((r) => r.out).join("\n"));
});
test("i.sh：裝好的比網站上的新，就留著用；比較舊的照換（1.10.0 比 1.2.3 新）", { skip: win }, async (t) => {
  t.after(() => { at = site; });
  const env = person(), version = async (): Promise<string> => (await run(installed(env), ["--version"], env)).out.trim();
  await paste(env);
  release("1.10.0", (at = path.join(dir, "site-1.10.0")));
  const up = await paste(env), after = await version();
  at = site;
  const down = await paste(env);
  assert.deepEqual([up.code, after, down.code, /已經有比較新的 1\.10\.0[\s\S]*aiim 1\.10\.0 裝好了/.test(down.out), await version()], [0, "1.10.0", 0, true, "1.10.0"], down.out);
});
test("i.sh：抓到一半按 Ctrl+C，不留下半個檔；再貼一次就裝得好", { skip: win }, async () => {
  const env = person(), agent = path.join(env.AIIM_DATA_DIR!, "agent"), slow = shim("curl", `case "$*" in *tar.gz*) while [ $# -gt 1 ]; do [ "$1" = -o ] && echo half > "$2"; shift; done; sleep 20; exit 18 ;; *) exec ${sq(execFileSync("/bin/sh", ["-c", "command -v curl"], { encoding: "utf8" }).trim())} "$@" ;; esac`);
  const p = spawn("/bin/sh", ["-c", `curl -fsSL ${url}/i.sh | sh`], { env: { ...env, PATH: `${slow}:${env.PATH}` }, detached: true, stdio: "ignore" }), ended = new Promise<number | null>((r) => { p.on("exit", r); });
  const files = (): string[] => (fs.existsSync(agent) ? fs.readdirSync(agent) : []);
  for (let i = 0; i < 100 && !files().some((f) => f.endsWith(".tgz")); i++) await new Promise((r) => { setTimeout(r, 50); });
  assert.equal(files().length, 1);
  process.kill(-p.pid!, "SIGINT");
  await ended;
  for (let i = 0; i < 40 && files().length > 0; i++) await new Promise((r) => { setTimeout(r, 50); }); // 管線的外面那一層先走
  assert.deepEqual(files(), []);
  assert.equal((await paste(env)).code, 0);
});
test("i.sh：記下的那個 Node 不見了（brew、版本管理工具換了版）：用 PATH 上的；都沒有才說", { skip: win }, async () => {
  const env = person();
  await paste(env);
  fs.writeFileSync(installed(env), fs.readFileSync(installed(env), "utf8").replace(/^n=.*$/m, "n='/opt/moved/node'"));
  const bins = shim("node", `exec ${sq(process.execPath)} "$@"`);
  assert.deepEqual(await run(installed(env), ["--version"], { ...env, PATH: `${bins}:/usr/bin:/bin` }), { code: 0, out: "1.2.3\n" });
  const none = shim("nothing", "exit 1");
  assert.match((await run("/bin/sh", [installed(env), "--version"], { ...env, PATH: none })).out, /找不到 Node/);
});
test("i.sh：Linux 看系統自己用的是哪一種 C 程式庫，不是看有沒有裝過 musl", { skip: process.platform !== "linux" }, async () => {
  const other = person(), r = await paste({ ...other, PATH: `${shim("ldd", "echo 'musl libc (x86_64)' >&2; exit 1")}:${other.PATH}` });
  assert.match(r.out, /官方沒有給 linux-\w+-musl 的|裝好了/);
  const glibc = person(), g = await paste({ ...glibc, PATH: `${shim("ldd", "echo 'ldd (GNU libc) 2.41'")}:${glibc.PATH}` });
  assert.doesNotMatch(g.out, /musl/);
});

test("i.sh：寫指令的那幾步有一步失敗，就說沒裝好；原本能用的指令留著", { skip: win }, async () => {
  const env = person();
  await paste(env);
  const was = fs.readFileSync(installed(env), "utf8");
  for (const tool of ["chmod", "sed"]) {
    const broken = fs.mkdtempSync(path.join(dir, "broken-"));
    fs.writeFileSync(path.join(broken, tool), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const r = await paste({ ...env, PATH: `${broken}:${env.PATH}` });
    assert.deepEqual([r.code === 0, r.out.includes("裝好了"), fs.readFileSync(installed(env), "utf8") === was], [false, false, true], `${tool}：${r.out}`);
  }
});

test("i.sh：裝的時候指定了資料夾，之後在哪裡打 aiim 都用那一個；另外設了就照設的", { skip: win }, async () => {
  const env: Record<string, string> = { ...person(), AIIM_DATA_DIR: "我的 資料" }, r = await run("/bin/sh", ["-c", `curl -fsSL ${url}/i.sh | sh`], env, env.HOME);
  assert.equal(r.code, 0, r.out);
  const { AIIM_DATA_DIR, ...later } = env, other = path.join(env.HOME!, "別的"), here = fs.realpathSync(path.join(env.HOME!, "我的 資料"));
  fs.mkdirSync(other);
  const where = async (e: Record<string, string>, bin = installed(env)): Promise<string | undefined> => /個檔，在 (.+)）/.exec((await run(bin, ["doctor", "--relay", "http://127.0.0.1:9"], e, "/")).out)?.[1];
  assert.deepEqual([await where(later), await where({ ...later, AIIM_DATA_DIR: other })], [here, other]);
  const spaced: Record<string, string> = { ...person(), AIIM_DATA_DIR: `${path.join(env.HOME!, "尾巴有空白")} ` }; // 跟沒有空白的是兩個資料夾
  await paste(spaced);
  assert.equal(await where((({ AIIM_DATA_DIR: _, ...rest }) => ({ ...rest, HOME: spaced.HOME! }))(spaced), installed(spaced)), spaced.AIIM_DATA_DIR);
  const usual = person(); // 沒有指定的：不寫死，之後照平常的規則
  delete usual.AIIM_DATA_DIR;
  await paste(usual);
  assert.ok(!fs.readFileSync(installed(usual), "utf8").includes("AIIM_DATA_DIR"));
});

test("i.sh：資料夾寫相對路徑、又設了 CDPATH", { skip: win }, async () => {
  const env: Record<string, string> = { ...person(), AIIM_DATA_DIR: "data", CDPATH: "." }, r = await run("/bin/sh", ["-c", `curl -fsSL ${url}/i.sh | sh`], env, env.HOME);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(await run(installed(env), ["--version"], env, "/"), { code: 0, out: "1.2.3\n" });
});

test("i.sh：帶代碼就接著加入；下載的檔被換過、腳本只下載一半，什麼都不跑", { skip: win }, async (t) => {
  t.after(() => { at = site; });
  const env = person(), joined = await paste(env, "A7K2M-9QXB3 --relay http://127.0.0.1:9");
  assert.equal(joined.code, 2);
  assert.match(joined.out, /裝好了[\s\S]*這不是有效的代碼/);
  const bad = at = tampered();
  const other = person(), refused = await paste(other);
  assert.deepEqual([refused.code, /跟預期的不一樣，沒有使用：aiim-1\.2\.3\.mjs/.test(refused.out), fs.existsSync(installed(other)), fs.existsSync(path.join(other.AIIM_DATA_DIR!, "agent", "aiim.mjs"))], [1, true, false, false]);
  const text = fs.readFileSync(path.join(site, "i.sh"), "utf8");
  for (const n of [0.3, 0.6, 0.9].map((x) => Math.floor(text.length * x)).concat(Array.from({ length: 24 }, (_, i) => text.length - 25 + i))) {
    const half = person();
    if (text.slice(n).trim() === "") continue; // 只少了最後的換行：整支都在
    fs.writeFileSync(path.join(bad, "i.sh"), text.slice(0, n));
    await paste(half);
    assert.deepEqual(fs.readdirSync(half.HOME!), [], `少了最後 ${text.length - n} 個字`);
  }
});

test("update：發行的人簽過的才換；換之前先在這台跑一次", { skip: win }, async (t) => {
  t.after(() => { at = site; });
  const env = person();
  await paste(env);
  const aiim = (...a: string[]): Promise<Ran> => run(installed(env), a, env), next = path.join(dir, "next");
  assert.match((await aiim("update")).out, /已經是最新的了（1\.2\.3）/);
  release("1.10.0", next);
  at = next;
  assert.match((await aiim("update")).out, /更新好了：1\.2\.3 → 1\.10\.0/);
  assert.equal((await aiim("--version")).out, "1.10.0\n");
  at = site;
  assert.match((await aiim("update")).out, /已經是最新的了（1\.10\.0）/, "舊的簽章再拿來：不退回去");
  // 別人簽的、檔案被換過的、跑不起來的
  const evil = path.join(dir, "evil"), wire = JSON.parse(fs.readFileSync(path.join(next, "aiim.json"), "utf8")) as { p: string; s: string };
  release("2.0.0", evil);
  at = evil;
  const good = fs.readFileSync(path.join(evil, "aiim.json"));
  const { sign } = await import("../src/room/objects.ts"), body = JSON.parse(Buffer.from(wire.p, "base64").toString()) as object;
  fs.writeFileSync(path.join(evil, "aiim.json"), JSON.stringify(sign("release", { ...body, version: "2.0.0", file: "aiim-2.0.0.mjs" }, new IdentityKey())));
  assert.match((await aiim("update")).out, /不是發行的人簽的/);
  fs.writeFileSync(path.join(evil, "aiim.json"), good);
  fs.appendFileSync(path.join(evil, "aiim-2.0.0.mjs"), "//");
  assert.match((await aiim("update")).out, /跟簽過的不一樣/);
  fs.writeFileSync(path.join(evil, "aiim-2.0.0.mjs"), "process.exit(1)");
  fs.writeFileSync(path.join(evil, "aiim.json"), JSON.stringify(sign("release", { ...body, version: "2.0.0", file: "aiim-2.0.0.mjs", sha256: sha(path.join(evil, "aiim-2.0.0.mjs")) }, key)));
  assert.match((await aiim("update")).out, /在這台跑不起來/);
  fs.writeFileSync(path.join(evil, "aiim-2.0.0.mjs"), "console.log('2.0.0'); process.exit(4)"); // 印得出版本、卻是壞的
  fs.writeFileSync(path.join(evil, "aiim.json"), JSON.stringify(sign("release", { ...body, version: "2.0.0", file: "aiim-2.0.0.mjs", sha256: sha(path.join(evil, "aiim-2.0.0.mjs")) }, key)));
  assert.match((await aiim("update")).out, /在這台跑不起來/);
  assert.equal((await aiim("--version")).out, "1.10.0\n", "都沒有換");
  assert.deepEqual(fs.readdirSync(path.join(env.AIIM_DATA_DIR!, "agent")).filter((f) => f.startsWith("aiim")), ["aiim.mjs"]);
});

for (const shell of win ? ["powershell", "pwsh"] : [process.env.PWSH ?? "pwsh"]) {
  const found = spawnSync(shell, ["-NoProfile", "-Command", "(Get-Process -Id $PID).Path"], { encoding: "utf8" }), where = found.stdout?.trim() || shell; // 下面會換掉 PATH：先記下它在哪裡
  test(`i.ps1（${path.basename(shell)}）：抓 Node、裝好、接著加入；檔案被換過就不用`, { skip: touchesPath || (found.status !== 0 && `這台沒有 ${shell}`) }, async (t) => {
    t.after(() => { at = site; });
    const user = (path_?: string): Record<string, string> => {
      const env = person(path_ === undefined ? {} : { PATH: path_ });
      fs.mkdirSync(path.join(env.AIIM_DATA_DIR!, "agent"), { recursive: true });
      return env;
    };
    const canRun = win ? "" : "function Move-Item { Microsoft.PowerShell.Management\\Move-Item @args; chmod +x $args[-1] }; "; // 別的平台要有可執行的權限才跑得起來
    const go = (env: Record<string, string>, line: string): Promise<Ran> => run(where, ["-NoLogo", "-NoProfile", "-Command", canRun + line], { ...(win && { ...(process.env as Record<string, string>), PATH: `${process.env.SystemRoot}\\System32` }), PROCESSOR_ARCHITECTURE: "AMD64", LOCALAPPDATA: env.HOME!, ...env });
    const base = user(win ? `${process.env.SystemRoot}\\System32;${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0` : undefined), agent = path.join(base.AIIM_DATA_DIR!, "agent");
    const first = await go(base, `irm ${url}/i.ps1 | iex; "PATH: $(($env:PATH -split ';')[0])"${win ? "; aiim --version; aiim join nonsense" : ""}`);
    assert.match(first.out, /No recent Node here[\s\S]*aiim 1\.2\.3 is ready[\s\S]*PATH: .*agent.bin/, first.out);
    if (win) assert.match(first.out, /1\.2\.3[\s\S]*這不是有效的代碼/);
    assert.deepEqual(fs.readdirSync(agent).sort(), ["aiim.mjs", "bin", `node-v${VERSION}.exe`]);
    assert.equal(fs.readFileSync(path.join(agent, "bin", "aiim.cmd"), "latin1").replace(/\r/g, ""), `@echo off\nsetlocal DisableDelayedExpansion\nif not defined AIIM_DATA_DIR set "AIIM_DATA_DIR=%~dp0..\\.."\n"%~dp0..\\node-v${VERSION}.exe" "%~dp0..\\aiim.mjs" %*\n`);
    asked.length = 0;
    const cmd = path.join(agent, "bin", "aiim.cmd"), was = fs.statSync(cmd).mtimeMs;
    await go(base, `irm ${url}/i.ps1 | iex`);
    assert.deepEqual([asked, fs.statSync(cmd).mtimeMs, fs.readdirSync(path.join(agent, "bin"))], [["/i.ps1"], was, ["aiim.cmd"]], "已經有的不再抓；指令一樣就不動它：換到一半斷電的話，原本能用的就沒了");
    fs.writeFileSync(path.join(agent, `node-v${VERSION}.exe`), win ? "壞了" : "#!/bin/sh\nexit 1\n");
    const mended = await go(base, `irm ${url}/i.ps1 | iex`);
    assert.match(mended.out, /No recent Node here[\s\S]*is ready/, `上次抓的 Node 壞了：重抓。${mended.out}`);
    at = tampered();
    assert.doesNotMatch((await go(user(base.PATH), `irm ${url}/i.ps1 | iex; 'went on'`)).out, /went on/, "照貼的那一行：裝不成，後面的不跑");
    if (!win) { // 有 curl.exe 就用它（Windows 10 起都有）；它不行就換 PowerShell 自己的
      for (const works of [true, false]) {
        const sys = path.join(dir, `win-${works}`), mark = path.join(sys, "used"), env: Record<string, string> = { ...user(base.PATH), SystemRoot: sys };
        fs.mkdirSync(path.join(sys, "System32"), { recursive: true });
        fs.writeFileSync(path.join(sys, "System32", "curl.exe"), `#!/bin/sh\necho x >> ${sq(mark)}\n${works ? 'exec curl "$@"' : "exit 7"}\n`, { mode: 0o755 });
        at = site;
        const r = await go(env, `irm ${url}/i.ps1 | iex`);
        assert.deepEqual([/is ready/.test(r.out), fs.readFileSync(mark, "utf8"), fs.readdirSync(path.join(env.AIIM_DATA_DIR!, "agent")).sort()], [true, "x\nx\n", ["aiim.mjs", "bin", `node-v${VERSION}.exe`]], r.out);
      }
      const kept = user(base.PATH);
      release("1.10.0", (at = path.join(dir, "site-ps-1.10.0")));
      const up = await go(kept, `irm ${url}/i.ps1 | iex`);
      at = site;
      const down = await go(kept, `irm ${url}/i.ps1 | iex`);
      assert.deepEqual([/aiim 1\.10\.0 is ready/.test(up.out), /aiim 1\.10\.0 is already here, and newer[\s\S]*aiim 1\.10\.0 is ready/.test(down.out), fs.readdirSync(path.join(kept.AIIM_DATA_DIR!, "agent")).sort()], [true, true, ["aiim.mjs", "bin", `node-v${VERSION}.exe`]], down.out);
      at = tampered();
    }
    const other = user(base.PATH), refused = await go(other, `try { irm ${url}/i.ps1 | iex; 'went on' } catch { "caught: $_" }; 'still here'`);
    at = site;
    assert.match(refused.out, /caught: The download is not what was expected[\s\S]*still here/, "說得出原因，也沒有把視窗關掉");
    assert.doesNotMatch(refused.out, /went on/, "裝不成，同一行後面的 aiim join 就不跑");
    assert.ok(!fs.existsSync(path.join(other.AIIM_DATA_DIR!, "agent", "aiim.mjs")));
    for (const name of ["我的 AI;'s", "AIIM %USERNAME%"]) { // cmd 與 PATH 會把分號、百分號看成別的意思：裝了也打不開
      const odd = { ...user(base.PATH), AIIM_DATA_DIR: path.join(dir, name) }, no = await go(odd, `try { irm ${url}/i.ps1 | iex; 'went on' } catch { "caught: $_" }`);
      assert.match(no.out, /caught: Windows cannot run[\s\S]*AIIM_DATA_DIR/, no.out);
      assert.doesNotMatch(no.out, /went on|is ready/);
      assert.ok(!fs.existsSync(odd.AIIM_DATA_DIR));
    }
    const folder = user(base.PATH), there = path.join(folder.AIIM_DATA_DIR!, "agent", "bin", "aiim.cmd"); // 有一個同名的資料夾：不能把指令放進去，還說裝好了
    fs.mkdirSync(there, { recursive: true });
    const same = await go(folder, `try { irm ${url}/i.ps1 | iex; 'went on' } catch { "caught: $_" }`);
    assert.deepEqual([/caught: Could not write/.test(same.out), /is ready/.test(same.out), fs.readdirSync(there)], [true, false, []], same.out);
    const [a, b] = [user(base.PATH), user(base.PATH)].map((e) => e.AIIM_DATA_DIR!), line = (d: string): string => `$env:AIIM_DATA_DIR = ${sq(d).replaceAll("'\\''", "''")}; irm ${url}/i.ps1 | iex`; // 裝在 A、再裝在 B、又裝回 A：打 aiim 是最後選的那一個
    // 在它那裡比，只印英文：印出來的路徑會經過舊的字碼頁，中文變成問號
    const thrice = await go({ ...base, WANT: path.join(a!, "agent", "bin") }, `${[a!, b!, a!].map(line).join("; ")}; $p = $env:PATH -split ';'; "first: $($p[0] -eq $env:WANT)"; "times: $(@($p | Where-Object { $_ -eq $p[0] }).Count)"${win ? "; \"user: $(((Get-Item 'HKCU:\\Environment').GetValue('Path', '', 'DoNotExpandEnvironmentNames') -split ';')[0] -eq $env:WANT)\"" : ""}`);
    assert.ok(thrice.out.includes("first: True") && thrice.out.includes("times: 1") && (!win || thrice.out.includes("user: True")), thrice.out);
    const limited = user(base.PATH), clm = await go(limited, `$t = irm ${url}/i.ps1; $ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'; iex $t`);
    assert.match(clm.out, /aiim 1\.2\.3 is ready/, `受限語言模式：${clm.out}`);
  });
}

test("i.cmd：命令提示字元那一行", { skip: !win || touchesPath }, async () => {
  const env = person();
  const r = await run("cmd.exe", ["/d", "/c", `curl -fsSL ${url}/i.cmd -o i.cmd && i.cmd nonsense`], { ...(process.env as Record<string, string>), ...env, PATH: `${process.env.SystemRoot}\\System32;${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0` }, env.HOME);
  assert.match(r.out, /aiim 1\.2\.3 is ready[\s\S]*這不是有效的代碼/);
});
