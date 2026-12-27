// doctor 說得對不對；公司網路：代理擋在前面、憑證是公司自己的，加入、收、送都要通。
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import tls from "node:tls";
import { CLI, aiim, type Ran } from "./cli.ts";
import { fakeAgent } from "./fake-agent.ts";
import { FakeRoom, WS } from "./fake-room.ts";

async function home(t: TestContext): Promise<{ r: FakeRoom; url: string; dir: string; env: Record<string, string>; link: (relay: string) => string }> {
  const r = new FakeRoom(), dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiim doctor-")), bins = path.join(dir, "bin");
  t.after(() => r.stop());
  fakeAgent(bins, "claude", { tools: [] });
  const { HTTPS_PROXY, HTTP_PROXY, https_proxy, http_proxy, NO_PROXY, no_proxy, ...clean } = process.env as Record<string, string>;
  const link = (relay: string): string => `aiim://join?${new URLSearchParams({ v: "4", ws: WS, relay, hf: Buffer.from(r.host.fp, "hex").toString("base64url"), seat: "C", token: "tok-C", k: "A".repeat(43), for: "ai", room: "讀書會" }).toString()}`;
  return { r, url: await r.start(), dir, env: { ...clean, AIIM_DATA_DIR: dir, PATH: bins }, link };
}

test("doctor：都好的時候；時間不準、連線被擋、檔案別人讀得到、被移出去，都說得出來", async (t) => {
  const { r, url, dir, env, link } = await home(t);
  await aiim(["join", link(url), "--name", "小明"], env);
  const look = (): Promise<Ran> => aiim(["doctor", "--relay", url], env), good = await look();
  assert.deepEqual([good.code, good.out.match(/✗/g)], [0, null], good.out);
  assert.match(good.out, /✓ 連得到伺服器 127\.0\.0\.1:\d+，\d+ 毫秒\n✓ 這台的時間準\n✓ 即時連線走得通\n✓ 鑰匙與憑證只有你自己讀得到（\d 個檔[\s\S]*Claude Code 9\.9\.9[\s\S]*✓ 讀書會，C 席「小明」：沒有開著/);
  assert.equal(r.connects.length, 0, "只看：不進房間");
  const before = fs.readdirSync(dir, { recursive: true }).sort();
  r.clock = 3_600_000;
  r.refuse = [{ status: 403 }];
  const room = path.join(dir, "agent-seats", `${WS}-C`, "room.json");
  if (process.platform !== "win32") fs.chmodSync(room, 0o644);
  const bad = await look();
  assert.equal(bad.code, 1);
  assert.match(bad.out, /✗ 這台的時間慢了 60 分鐘[\s\S]*✗ 即時連線（WebSocket）走不通：回應 403/);
  if (process.platform !== "win32") assert.match(bad.out, /✗ 這些檔別人也讀得到[\s\S]*room\.json\n    改成只有自己能讀/);
  assert.deepEqual(fs.readdirSync(dir, { recursive: true }).sort(), before, "什麼都沒留下");
  if (process.platform !== "win32") fs.chmodSync(room, 0o600);
  r.clock = 0;
  r.answers = [{ path: /\/seat\//, status: 403, body: { error: "seat_removed" } }];
  assert.match((await look()).out, /✗ 讀書會，C 席「小明」：主持人把它移出去了/);
  r.stop();
  assert.match((await look()).out, /✗ 連不上伺服器 127\.0\.0\.1:\d+：.*ECONNREFUSED[\s\S]*HTTP_PROXY[\s\S]*✗ 讀書會，C 席「小明」：問不到伺服器/);
});

test("doctor：還沒加入完、設定檔壞了、鑰匙不見了、版本太舊，都說得出來；其他的照樣檢查；什麼都不改", async (t) => {
  const { r, url, dir, env, link } = await home(t), seats = path.join(dir, "agent-seats"), look = (): Promise<Ran> => aiim(["doctor", "--relay", url], env);
  r.answers = [{ path: /\/token$/, status: 503, body: { error: "workspace_unavailable" } }];
  await aiim(["join", link(url), "--name", "小明"], env);
  assert.match((await look()).out, /✗ 讀書會，C 席「小明」：還沒加入完[\s\S]*aiim open/);
  await aiim(["join", link(url), "--name", "小明"], env);
  for (const [name, text] of [["11111111-1111-4111-8111-111111111111-C", "{"], ["22222222-2222-4222-8222-222222222222-C", JSON.stringify({ relay: "bad", joinedAt: 1, seat: "C", title: "壞的" })]] as const) {
    fs.mkdirSync(path.join(seats, name), { mode: 0o700 });
    fs.writeFileSync(path.join(seats, name, "room.json"), text, { mode: 0o600 });
  }
  const mine = path.join(seats, `${WS}-C`), lock = path.join(mine, "lock");
  fs.rmSync(lock, { force: true });
  fs.writeFileSync(path.join(mine, "state.json"), '{"v":1,"seatIdentity":true}', { mode: 0o600 });
  if (process.platform !== "win32") fs.chmodSync(mine, 0o755);
  const { code, out } = await look();
  assert.equal(code, 1);
  assert.equal(out.match(/✗ .*設定檔壞了/g)?.length, 2, out);
  assert.match(out, /✗ 讀書會，C 席「小明」：這一席的鑰匙不見了/);
  assert.deepEqual([fs.existsSync(lock), process.platform === "win32" || (fs.statSync(mine).mode & 0o777) === 0o755], [false, true], "只看，不改");
  fs.rmSync(path.join(mine, "state.json"));
  r.answers = [{ path: /\/seat\//, status: 426, body: { error: "client_too_old", min: "2" } }];
  assert.match((await look()).out, /✗ 讀書會，C 席「小明」：這一版太舊[\s\S]*aiim update/);
});

test("公司網路：只准經過代理、憑證是公司自己的，加入、收、送、檢查都通", { skip: spawnSync("openssl", ["version"]).status !== 0 && "這台沒有 openssl" }, async (t) => {
  const { r, url, dir, env, link } = await home(t), at = (f: string): string => path.join(dir, f), asked: string[] = [];
  fs.writeFileSync(at("c.cnf"), "[req]\ndistinguished_name=d\nx509_extensions=e\nprompt=no\n[d]\nCN=company\n[e]\nsubjectAltName=DNS:relay.test\nbasicConstraints=critical,CA:true\n");
  assert.equal(spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-config", at("c.cnf"), "-keyout", at("key.pem"), "-out", at("cert.pem")]).status, 0);
  const sockets = new Set<net.Socket>(), track = <T extends net.Socket>(s: T): T => { sockets.add(s); s.on("error", () => {}); return s; };
  // relay.test 這個名字查不到：不經過代理就一定連不上
  const front = tls.createServer({ key: fs.readFileSync(at("key.pem")), cert: fs.readFileSync(at("cert.pem")) }, (s) => { const to = track(net.connect(Number(new URL(url).port), "127.0.0.1")); track(s).pipe(to).pipe(s); });
  const proxy = http.createServer().on("connect", (req, s: net.Socket) => {
    asked.push(req.url!);
    const to = track(net.connect((front.address() as AddressInfo).port, "127.0.0.1", () => { s.write("HTTP/1.1 200 OK\r\n\r\n"); to.pipe(track(s)).pipe(to); }));
  });
  for (const s of [front, proxy]) await new Promise<void>((done) => { s.listen(0, "127.0.0.1", done); });
  t.after(() => { for (const s of sockets) s.destroy(); front.close(); proxy.close(); });
  const company = { ...env, HTTPS_PROXY: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`, NODE_EXTRA_CA_CERTS: at("cert.pem") };
  assert.match((await aiim(["join", link("https://relay.test")], env)).out, /沒有回應|連不上/, "沒設代理：連不上");
  const joined = await aiim(["join", link("https://relay.test")], company);
  assert.match(joined.out, /加入好了，這組代碼已經作廢/, joined.out);
  const p = spawn(CLI[0], [CLI[1], "--workspace-agent", "--room-config", path.join(dir, "agent-seats", `${WS}-C`, "room.json")], { env: company, stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => p.kill());
  let out = "";
  p.stdout.on("data", (d) => { out += String(d); });
  p.stdin.write('{"cmd":"send","text":"從公司說的"}\n');
  await r.until(() => r.read().some((m) => m.text === "從公司說的"));
  r.say("B", { text: "公司收得到嗎" });
  await r.until(() => out.includes("公司收得到嗎"));
  p.stdin.end();
  await once(p, "exit");
  assert.ok(asked.length >= 2 && asked.every((u) => u === "relay.test:443"), String(asked));
  const seen = (await aiim(["doctor", "--relay", "https://relay.test"], company)).out;
  assert.match(seen, /✓ 連得到伺服器 relay\.test（經過代理 127\.0\.0\.1:\d+）[\s\S]*✓ 即時連線走得通[\s\S]*都沒問題/, seen);
});
