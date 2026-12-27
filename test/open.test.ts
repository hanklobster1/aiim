// `aiim join`、`aiim open` 走到一半出事的時候：重貼連結、同時貼兩次、排隊、被刪掉、關掉再開、額度。
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { KINDS, vendorOf } from "../src/agents/kinds.ts";
import { ask, findAgents, type Found } from "../src/agents/run.ts";
import type { Json } from "../src/bytes.ts";
import { Answerer, DAILY, PLAIN } from "../src/doors/answer.ts";
import { changed } from "../src/seat/frame.ts";
import { DeadLinks, RelayHTTP, redeem } from "../src/net/relay-http.ts";
import type { Invite } from "../src/net/invite.ts";
import { AgentSeat, type SeatConfig } from "../src/seat/agent-seat.ts";
import { parseSeat } from "../src/config.ts";
import { saveSeat } from "../src/setup/join.ts";
import { remember, savedSeats } from "../src/setup/seats.ts";
import type { SeatState } from "../src/state/seat-state.ts";
import { aiim } from "./cli.ts";
import { fakeAgent } from "./fake-agent.ts";
import { FakeRoom, WS } from "./fake-room.ts";

const win = process.platform === "win32", tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), "aiim-open-")), wait = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });

async function room(t: TestContext): Promise<{ r: FakeRoom; inv: Invite; root: string }> {
  const r = new FakeRoom(), secret = randomBytes(32);
  t.after(() => r.stop());
  r.secrets.set("C", secret);
  return { r, root: tmp(), inv: { ws: WS, seat: "C", token: "tok-C", relay: new URL(await r.start()), secret: secret.toString("base64url"), hostFP: r.host.fp, forAI: true, owner: "B", room: "讀書會" } };
}
const token = (root: string): string => fs.readFileSync(path.join(root, "agent-seats", `${WS}-C`, "token"), "utf8").trim();
/** 存好的那一席，照 aiim open 讀 */
const seat = (root: string): SeatConfig => parseSeat(["--room-config", path.join(root, "agent-seats", `${WS}-C`, "room.json")], { AIIM_DATA_DIR: root }, { value: [], bool: [] }, { ack: "manual", deliversForMe: true }, "0", () => {}).seat;
const works = (inv: Invite, t: string): Promise<boolean> => new RelayHTTP(inv.relay, WS, t, "t").checkToken().then(() => true, () => false);

// ── 加入 ──

test("同一條連結再貼一次：原本能用的憑證留著，伺服器剛好出錯也不會弄丟", async (t) => {
  const { r, inv, root } = await room(t);
  await saveSeat(inv, root, "t", "小明");
  const first = token(root);
  assert.ok(await works(inv, first));
  r.answers = [{ path: /\/token$/, status: 503, body: { error: "workspace_unavailable" } }];
  await saveSeat(inv, root, "t", "小華");
  assert.equal(token(root), first);
  r.answers = [{ path: /\/seat\/0+$/, status: 503, body: { error: "workspace_unavailable" } }]; // 問它還能不能用的那一次出錯
  await saveSeat(inv, root, "t", "小華");
  assert.equal(token(root), first);
  assert.equal((JSON.parse(fs.readFileSync(path.join(root, "agent-seats", `${WS}-C`, "room.json"), "utf8")) as Json).name, "小華");
});

test("兩個視窗同時貼同一行：一個進去、一個說得出原因，進去的那一個不會被清掉", async (t) => {
  const { inv, root } = await room(t), two = await Promise.allSettled([saveSeat(inv, root, "t", "一"), saveSeat(inv, root, "t", "二")]);
  assert.deepEqual(two.map((x) => x.status).sort(), ["fulfilled", "rejected"]);
  assert.match(String((two.find((x) => x.status === "rejected") as PromiseRejectedResult).reason), /另一個視窗/);
  assert.ok(await works(inv, token(root)));
});

test("伺服器說這一版太舊：說要更新，不說成代碼不對，也不說加入好了", async (t) => {
  const { r, inv, root } = await room(t), env = { ...(process.env as Record<string, string>), AIIM_DATA_DIR: root, PATH: "" }, old = { status: 426, body: { error: "client_too_old", min: "2" } };
  r.answers = [{ path: /\/claim$/, ...old }];
  const claimed = await aiim(["join", `A${"0".repeat(34)}`, "--relay", inv.relay.href], env);
  assert.match(`${claimed.code} ${claimed.out}`, /^2 .*太舊/);
  r.answers = [{ path: /\/token$/, ...old }];
  await assert.rejects(saveSeat(inv, root, "t", "小明"), /太舊[\s\S]*aiim open/, "代碼領過了，再貼一次沒有用：更新之後打開它就接著做");
  await works(inv, "x");
  assert.deepEqual([seat(root).links!.list.map((l) => l.token), seat(root).name], [["tok-C"], "小明"]);
});

test("換憑證的請求還在路上，又貼了一次同一條：照原本那一把再換，不然它到的時候，伺服器認的是電腦裡已經沒有的那一把", async (t) => {
  const { r, inv, root } = await room(t), gone = { path: /\/token$/, status: 503, body: { error: "workspace_unavailable" } };
  r.answers = [gone];
  assert.ok((await saveSeat(inv, root, "t", "小明")).pending);
  const first = token(root), file = path.join(root, "agent-seats", `${WS}-C`, "token"), was = fs.statSync(file).ino;
  r.answers = [{ path: /\/seat\/0+$/, status: 401, body: { error: "unauthorized" } }, gone];
  assert.ok((await saveSeat(inv, root, "t", "小明")).pending);
  assert.equal(token(root), first);
  assert.equal(fs.statSync(file).ino, was, "沒有動那個檔：搬開、重寫的中間當掉，伺服器可能已經收下的那一把就沒了");
  r.answers = [];
  assert.ok(!(await saveSeat(inv, root, "t", "小明")).pending);
  assert.ok(await works(inv, first));
});

test("主持人重新發過邀請，貼新的那一條時伺服器剛好沒有回應：兩把都留著，打開的時候換好", async (t) => {
  const { r, inv, root } = await room(t);
  await saveSeat(inv, root, "t", "小明");
  const again = { ...inv, token: r.reissue("C") };
  r.answers = [{ path: /\/token$/, status: 503, body: { error: "workspace_unavailable" } }];
  assert.ok((await saveSeat(again, root, "t", "小明")).pending, "還沒好，不能說加入好了");
  const s = await AgentSeat.open(seat(root), () => {});
  t.after(() => s.stop());
  s.start();
  await r.until(() => s.core.e2eActive);
  assert.ok(await works(inv, token(root)));
  assert.equal(seat(root).links, undefined);
});

test("貼了一條不能用的邀請：原本那一席的每一個檔都跟之前一樣", async (t) => {
  const { r, inv, root } = await room(t), dir = path.join(root, "agent-seats", `${WS}-C`), all = (): string => fs.readdirSync(dir).filter((f) => f !== "lock").sort().map((f) => `${f}\n${fs.readFileSync(path.join(dir, f), "utf8")}`).join("\n");
  await saveSeat(inv, root, "t", "小明");
  r.reissue("C"); // 手上那一把也作廢了
  const was = all();
  await assert.rejects(saveSeat({ ...inv, token: "another" }, root, "t", "小華"), /用過了/);
  assert.equal(all(), was);
});

/** 存好的那一席打開，進得了房 */
async function getsIn(t: TestContext, r: FakeRoom, root: string): Promise<void> {
  const s = await AgentSeat.open(seat(root), () => {});
  t.after(() => s.stop());
  s.start();
  await r.until(() => s.core.e2eActive, 5_000);
  s.stop();
}
test("換好了、回應卻丟了，過了 30 天房間結束：只有換成的那一把問得出「結束了」，問主持人的證明就拿它", async (t) => {
  const { r, inv } = await room(t), no = { status: 401, body: { error: "unauthorized" } };
  r.answers = [{ path: /\/token$/, ...no }, { path: /\/seat\/0+$/, status: 403, body: { error: "workspace_ended" } }, { path: /\/seat\/0+$/, ...no }];
  await assert.rejects(redeem(new RelayHTTP(inv.relay, WS, "original", "t"), [{ token: "invite", next: "mine" }]), (e) => e instanceof DeadLinks && e.why === "revoked:workspace_revoked" && e.token === "mine");
});

/** 主持人重新發一次邀請：憑證與密碼都是新的 */
const reissued = (r: FakeRoom, inv: Invite): Invite => {
  const secret = randomBytes(32);
  r.secrets.set("C", secret);
  return { ...inv, token: r.reissue("C"), secret: secret.toString("base64url") };
};
const DOWN = { status: 503, body: { error: "workspace_unavailable" } };

test("已經用新的邀請加入了，又貼到舊的那一條：照新的，密碼不會被換回去", async (t) => {
  const { r, inv, root } = await room(t);
  await saveSeat(inv, root, "t", "小明");
  await saveSeat(reissued(r, inv), root, "t", "小明");
  const j = await saveSeat(inv, root, "t", "小華");
  assert.deepEqual([j.pending, seat(root).name], [false, "小華"]);
  await getsIn(t, r, root);
});

test("新的邀請還沒換完（伺服器沒回應），這時貼到更舊的那一條：不會把還有用的那一條蓋掉", async (t) => {
  const { r, inv, root } = await room(t), now = reissued(r, inv);
  r.answers = [{ path: /\/token$/, ...DOWN }];
  assert.ok((await saveSeat(now, root, "t", "小明")).pending);
  r.answers = Array.from({ length: 4 }, () => ({ path: /\/(token|seat\/0+)$/, ...DOWN }));
  assert.ok((await saveSeat(inv, root, "t", "小明")).pending);
  r.answers = [];
  assert.equal((await saveSeat(inv, root, "t", "小明")).pending, false, "再貼一次舊的，把新的那一條換完");
  await getsIn(t, r, root);
});

test("加入的途中任何一步當掉、磁碟滿了：原本的或新的，總有一份是完整的，打開就接著做", { skip: win }, async (t) => {
  const { r, inv, root } = await room(t), real = { renameSync: fs.renameSync, writeFileSync: fs.writeFileSync, rmSync: fs.rmSync };
  t.after(() => void Object.assign(fs, real));
  await saveSeat(inv, root, "t", "小明");
  let now = inv, steps = 0;
  for (let at = 1; ; at++) { // 第 at 次動到檔案的時候當掉，之後什麼都沒做
    now = reissued(r, now);
    let n = 0;
    const dies = <A extends unknown[], R>(f: (...a: A) => R) => (...a: A): R => { if (++n >= at) throw new Error("當掉了"); return f(...a); };
    Object.assign(fs, { renameSync: dies(real.renameSync), writeFileSync: dies(real.writeFileSync), rmSync: dies(real.rmSync) });
    const done = await saveSeat(now, root, "t", "小明").then(() => true, () => false);
    Object.assign(fs, real);
    const cfg = seat(root); // 設定檔在、讀得懂
    assert.ok(cfg.token);
    if (done && n < at) break;
    steps = at;
    if (!done) await saveSeat(now, root, "t", "小明"); // 再貼一次，或打開
    await getsIn(t, r, root);
  }
  assert.ok(steps >= 2, `當掉過 ${steps} 次`);
});

test("換憑證其實成了、回應沒有等到，過了 30 天才再貼、再打開：伺服器只說不認得那條連結，手上那一把還是有用的", async (t) => {
  for (const paste of [true, false]) {
    const { r, inv, root } = await room(t);
    let lost = (): void => {};
    r.answers = [{ path: /\/token$/, ...DOWN, after: new Promise((done) => { lost = done; }) }];
    const joining = saveSeat(inv, root, "t", "小明");
    await wait(200);
    const next = token(root);
    await new RelayHTTP(inv.relay, WS, "tok-C", "t").replaceToken(next); // 伺服器收下了
    lost();
    assert.ok((await joining).pending);
    r.forget();
    if (paste) assert.equal((await saveSeat(inv, root, "t", "小明")).pending, false);
    await getsIn(t, r, root);
    assert.equal(token(root), next);
  }
});

test("打開的時候接著換憑證：檔案寫不進去也照樣進房，不會整個當掉；停掉之後才回來的，不再動檔案", { skip: win }, async (t) => {
  const { r, inv, root } = await room(t), dir = path.join(root, "agent-seats", `${WS}-C`), all = (): string => fs.readdirSync(dir).filter((f) => /^(room|token|link)/.test(f)).sort().map((f) => (fs.statSync(path.join(dir, f)).isFile() ? fs.readFileSync(path.join(dir, f), "utf8") : f)).join("\n");
  await saveSeat(inv, root, "t", "小明");
  const now = reissued(r, inv);
  r.answers = Array.from({ length: 4 }, () => ({ path: /\/(token|seat\/0+)$/, ...DOWN }));
  assert.ok((await saveSeat(now, root, "t", "小明")).pending);
  let back = (): void => {};
  r.answers = [{ path: /\/token$/, status: 400, body: { error: "bad_token_hash" }, after: new Promise((done) => { back = done; }) }];
  const was = all(), slow = await AgentSeat.open(seat(root), () => {});
  slow.start();
  await wait(300);
  slow.stop();
  back();
  await wait(300);
  assert.equal(all(), was);

  r.answers = [];
  const blocks = ["room.json", "token"].map((f) => path.join(dir, `${f}.tmp-${process.pid}`));
  for (const b of blocks) fs.mkdirSync(b);
  await getsIn(t, r, root);
  for (const b of blocks) fs.rmdirSync(b);
  await getsIn(t, r, root);
});

test("換好了、這台的鑰匙檔卻存不下新的密碼：先不算，清出空間之後照新的進房", { skip: win }, async (t) => {
  const { r, inv, root } = await room(t), block = path.join(root, "roomkeys", `${WS}.C.room.tmp-${process.pid}`);
  await saveSeat(inv, root, "t", "小明");
  (await AgentSeat.open(seat(root), () => {})).stop(); // 記下了第一條邀請的密碼，還沒連上過
  const now = reissued(r, inv);
  r.answers = Array.from({ length: 2 }, () => ({ path: /\/(token|seat\/0+)$/, ...DOWN }));
  assert.ok((await saveSeat(now, root, "t", "小明")).pending);
  const codes: string[] = [], s = await AgentSeat.open(seat(root), (e) => { if (e.t === "error") codes.push(e.code); });
  t.after(() => s.stop());
  fs.mkdirSync(block);
  s.start();
  await r.until(() => codes.includes("key_file_unwritable"));
  fs.rmdirSync(block);
  await r.until(() => s.core.e2eActive, 20_000);
  assert.equal(seat(root).links, undefined);
});

test("等他登入的時候，另一個視窗換過邀請：記下用哪個 AI 程式，不能把換到一半的蓋掉", async (t) => {
  const { r, inv, root } = await room(t);
  await saveSeat(inv, root, "t", "小明");
  const [early] = savedSeats(root);
  r.answers = Array.from({ length: 2 }, () => ({ path: /\/(token|seat\/0+)$/, ...DOWN }));
  assert.ok((await saveSeat(reissued(r, inv), root, "t", "小明")).pending);
  remember(early!, "codex");
  assert.deepEqual([seat(root).links?.list.length, savedSeats(root)[0]!.agent], [1, "codex"]);
  await getsIn(t, r, root);
});

test("Mac 開過的席位（設定檔沒寫什麼時候加入）重新加入、還沒換好：打得開、看得到", async (t) => {
  const { r, inv, root } = await room(t), dir = path.join(root, "agent-seats", `${WS}-C`), file = path.join(dir, "room.json");
  await saveSeat(inv, root, "t", "小明");
  const { joinedAt: _, ...mac } = JSON.parse(fs.readFileSync(file, "utf8")) as Json;
  fs.writeFileSync(file, JSON.stringify(mac), { mode: 0o600 });
  const none = savedSeats(root).length;
  r.answers = Array.from({ length: 2 }, () => ({ path: /\/(token|seat\/0+)$/, ...DOWN }));
  assert.ok((await saveSeat(reissued(r, inv), root, "t", "小明")).pending);
  assert.deepEqual([none, savedSeats(root).map((s) => s.seat)], [0, ["C"]]);
  await getsIn(t, r, root);
  // 貼的是一條早就換掉的：原本那一把照用。進得去，之後也還找得到
  fs.writeFileSync(file, JSON.stringify(mac), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, "token"), `${r.reissue("C")}\n`, { mode: 0o600 });
  r.answers = [{ path: /\/token$/, ...DOWN }];
  assert.ok((await saveSeat({ ...inv, token: "long-ago" }, root, "t", "小明")).pending);
  await getsIn(t, r, root);
  assert.deepEqual([seat(root).links, savedSeats(root).map((s) => s.seat)], [undefined, ["C"]]);
});

test("不給設定檔、只給房號與席位：憑證拿的是席位目錄那一份，還沒換好的邀請也要一起換", async (t) => {
  const { r, inv, root } = await room(t);
  r.answers = [{ path: /\/token$/, ...DOWN }];
  assert.ok((await saveSeat(inv, root, "t", "小明")).pending);
  const args = [WS, "C", "--relay", inv.relay.href, "--expect-host-fp", r.host.fp], read = (more: string[], env: Json = {}): SeatConfig => parseSeat([...args, ...more], { AIIM_DATA_DIR: root, ...env } as NodeJS.ProcessEnv, { value: [], bool: [] }, { ack: "manual", deliversForMe: true }, "0", () => {}).seat;
  assert.deepEqual(read(["--token-file", path.join(root, "agent-seats", `${WS}-C`, "token")]).links?.list.length, 1, "明白指著同一個檔，也是一樣");
  const named = path.join(root, "project.json");
  fs.copyFileSync(path.join(root, "agent-seats", `${WS}-C`, "room.json"), named), fs.renameSync(path.join(root, "agent-seats", `${WS}-C`, "room.json"), path.join(root, "away.json"));
  assert.deepEqual(read(["--room-config", named]).links?.list.length, 1, "自己取名字的設定檔：看它寫的");
  fs.renameSync(path.join(root, "away.json"), path.join(root, "agent-seats", `${WS}-C`, "room.json"));
  const { links: _, ...plugin } = JSON.parse(fs.readFileSync(named, "utf8")) as Json;
  fs.writeFileSync(named, JSON.stringify(plugin), { mode: 0o600 });
  assert.deepEqual(read(["--room-config", named]).links?.list.length, 1, "外掛自己的設定檔沒有寫：看席位目錄那一份");
  assert.deepEqual([read([]).links?.list.map((l) => l.token), read([], { AIIM_WS_TOKEN: "x" }).links, parseSeat([WS, "C", "x", "--relay", inv.relay.href], { AIIM_DATA_DIR: root }, { value: [], bool: [] }, { ack: "manual", deliversForMe: true }, "0", () => {}).seat.links], [["tok-C"], undefined, undefined]);
  const s = await AgentSeat.open(read([]), () => {});
  t.after(() => s.stop());
  s.start();
  await r.until(() => s.core.e2eActive);
});

test("兩條邀請都還沒換好、房間結束了：拿伺服器說「房間結束了」的那一把去問主持人的證明", async (t) => {
  const { r, inv, root } = await room(t), old = { ...inv, token: "long-ago" };
  r.answers = Array.from({ length: 4 }, () => ({ path: /\/(token|seat\/0+)$/, ...DOWN }));
  for (const one of [inv, old]) assert.ok((await saveSeat(one, root, "t", "小明")).pending);
  r.end("host_ended", true);
  r.answers = [];
  const done: string[] = [], s = await AgentSeat.open(seat(root), (e) => { if (e.t === "done") done.push(e.reason); });
  t.after(() => s.stop());
  s.start();
  await r.until(() => done.length > 0);
  assert.deepEqual(done, ["revoked:host_ended"]);
});

test("領代碼的時候伺服器說太多人、剛好出錯：請他等一下，不說成網路不通", async (t) => {
  const { r, inv, root } = await room(t), claim = (): ReturnType<typeof aiim> => aiim(["join", `A${"0".repeat(34)}`, "--relay", inv.relay.href], { ...(process.env as Record<string, string>), AIIM_DATA_DIR: root, PATH: "" });
  for (const [status, body, why] of [[429, { error: "rate_limited" }, /過幾分鐘再/], [503, { error: "workspace_unavailable" }, /過幾分鐘再/], [503, "<html>登入 Wi-Fi</html>", /檢查網路/]] as const) {
    r.answers = [{ path: /\/claim$/, status, body }];
    const { code, out } = await claim();
    assert.deepEqual([code, why.test(out), /rate_limited|unavailable/.test(out)], [2, true, false], out);
  }
});

test("加入之前說得出要連的是哪一台伺服器", async (t) => {
  const { r, inv, root } = await room(t), link = `aiim://join?${new URLSearchParams({ v: "4", ws: WS, relay: inv.relay.href, hf: Buffer.from(r.host.fp, "hex").toString("base64url"), seat: "C", token: "tok-C", k: inv.secret }).toString()}`;
  assert.ok((await aiim(["join", link], { ...(process.env as Record<string, string>), AIIM_DATA_DIR: root, PATH: "" })).out.includes(inv.relay.host));
});

test("這一席已經被移掉、房間結束了：說是這樣，不說成連結被別人用過", async (t) => {
  const { r, inv, root } = await room(t);
  for (const [status, error, why] of [[403, "seat_removed", /已經被主持人移掉/], [403, "workspace_ended", /這間房已經結束/], [401, "seat_token_used", /用過了/], [403, "seat_suspended", /停權/], [401, "seat_replaced", /最新的那一條/]] as const) {
    r.answers = [{ path: /\/token$/, status, body: { error } }];
    await assert.rejects(saveSeat(inv, root, "t", "小明"), why);
  }
});

// ── 回話 ──

interface Open { r: FakeRoom; seat: AgentSeat; door: Answerer; lines: string[]; bins: string; answered: string; stop: () => void }
/** 一席開著、有人 @ 就叫假的 AI 程式 */
async function open(t: TestContext, r: FakeRoom, inv: Invite, root: string, agent: Parameters<typeof fakeAgent>[2] = { tools: [] }, more: Partial<SeatConfig> = {}): Promise<Open> {
  const bins = path.join(root, "bin"), lines: string[] = [], work = path.join(root, "work");
  fakeAgent(bins, "claude", agent);
  fs.mkdirSync(work, { recursive: true });
  const [found] = await findAgents({ ...process.env, PATH: bins }, "claude");
  let door: Answerer | undefined;
  const seat = await AgentSeat.open({
    ws: WS, seat: "C", token: "tok-C", relay: inv.relay, card: { kind: "agent", vendor: "claude-code" }, name: "小明", ownerSeat: "B", expectHostFP: r.host.fp, invite: Buffer.from(inv.secret, "base64url"), mode: "mentions", maxRepliesPerMinute: 0, maxTriggerAge: 600,
    root, stateDir: path.join(root, "seat"), ack: "manual", answers: true, deliversForMe: true, readyTimeout: 10_000, version: "0", log: () => {}, ...more,
  }, (e) => door?.onEvent(e));
  door = new Answerer(seat, found!, { dir: path.join(root, "ai"), work, home: root }, { ...process.env, PATH: bins }, (l) => lines.push(l));
  const stop = (): void => { door!.close(); seat.stop(); };
  t.after(stop);
  seat.start();
  return { r, seat, door, lines, bins, answered: path.join(bins, "answered"), stop };
}
const said = (r: FakeRoom): (string | undefined)[] => r.read().filter((m) => m.from === "C" && !m.sys).map((m) => m.text as string);

test("關掉再開：已經回過的那一則不會再回一次，也不會再叫一次 AI", async (t) => {
  const { r, inv, root } = await room(t), one = await open(t, r, inv, root);
  await r.until(() => one.seat.core.e2eActive);
  r.person("B");
  await wait(500); // 有新的人來，它會再報一次名字：等它報完
  r.mute = true; // 回覆送到了，回音掉了
  r.say("B", { text: "@小明 幾點" });
  await r.until(() => said(r).length === 1);
  one.stop();
  r.mute = false;
  fs.rmSync(one.answered);
  const again = await open(t, r, inv, root);
  await r.until(() => again.lines.some((l) => l.includes("進來了")));
  await wait(1_000);
  assert.deepEqual([said(r).length, fs.existsSync(again.answered)], [1, false]);
});

test("結束的原因都用聽得懂的話說，不印內部的代碼", async (t) => {
  const { r, inv, root } = await room(t), o = await open(t, r, inv, root), last = (reason: string): string => (o.door.onEvent({ t: "done", reason }), o.lines.at(-1)!);
  for (const reason of ["member_removed", "revoked:member_removed"]) assert.match(last(reason), /移出.*請他再給一條邀請/);
  const codes: number[] = [];
  o.door.onEnd = (c) => { codes.push(c); };
  for (const reason of ["revoked:host_ended", "revoked:host_ended_unconfirmed", "workspace_not_found", "revoked:workspace_expired", "revoked:host_account_deleted", "revoked:host_suspended"]) last(reason);
  for (const reason of ["revoked:member_removed", "suspended", "auth_rejected", "identity_replaced", "link_used", "token_superseded", "client_too_old"]) last(reason);
  assert.deepEqual(codes, [0, 0, 0, 0, 0, 0, 3, 3, 3, 3, 3, 3, 4], "這一席不能用了的，不能讓自動化當成正常結束；房間結束的是正常");
  assert.match(last("revoked:host_ended_unconfirmed"), /伺服器說.*確認不了/);
  for (const reason of ["suspended", "revoked:suspended", "revoked:workspace_revoked", "revoked:host_ended_unconfirmed", "workspace_not_found", "relay_too_old", "revoked:之後才有的"]) assert.doesNotMatch(last(reason), /revoked|suspended|_/);
});

const APP = new URL("../../../Sources/AIIMCore/MemberChatStatus.swift", import.meta.url);
test("出事的時候，視窗裡的說法跟 App 同一份，不寫第幾則、哪一席", async (t) => {
  const { r, inv, root } = await room(t), o = await open(t, r, inv, root), app = fs.existsSync(APP) && fs.readFileSync(APP, "utf8"); // 只有這個資料夾的時候沒有 App 可以比
  for (const [code, text] of Object.entries(PLAIN)) {
    o.door.onEvent({ t: "error", code, message: "第 3 則（席位 B）沒有採用" });
    assert.ok(o.lines.at(-1)!.endsWith(`注意：${text}`), code);
    if (app) assert.ok(app.includes(`"${code}"`) && app.includes(`return "${text}"`), code);
  }
});

test("正在想的時候，問的人把那一則刪了：不貼", async (t) => {
  const { r, inv, root } = await room(t), hold = path.join(root, "go"), s = await open(t, r, inv, root, { tools: [], hold });
  await r.until(() => s.seat.core.e2eActive);
  const seq = r.say("B", { text: "@小明 我的密碼是什麼" }), mid = r.read().find((m) => m.seq === seq)!.mid;
  await wait(500);
  r.say("B", { op: "delete", target: mid });
  await wait(200);
  fs.writeFileSync(hold, "");
  await r.until(() => s.lines.some((l) => l.includes("刪掉")));
  assert.deepEqual(said(r), []);
});

test("正在想的時候，問的人把那一則改了：照新的回，舊的那一份不貼；之後房裡聊很多也記得", async (t) => {
  const { r, inv, root } = await room(t), hold = path.join(root, "go"), s = await open(t, r, inv, root, { tools: [], hold });
  await r.until(() => s.seat.core.e2eActive);
  const mid = (seq: number): string => r.read().find((m) => m.seq === seq)!.mid, one = r.say("B", { text: "@小明 明天上午可以嗎" }), two = r.say("B", { text: "@小明 刪掉的這一題" });
  await wait(500);
  r.say("B", { op: "edit", target: mid(one), text: "@小明 明天下午可以嗎" });
  r.say("B", { op: "delete", target: mid(two) });
  for (let i = 0; i < 310; i++) r.say("A", { text: `閒聊 ${i}` });
  await r.until(() => s.seat.core.log.at(-1)?.text === "閒聊 309");
  fs.writeFileSync(hold, "");
  await r.until(() => said(r).length > 0);
  await wait(300);
  assert.deepEqual(said(r), ["聽到：明天下午可以嗎"]);
});

test("別把身分坐同一席送來的刪除：不算作者刪的，照樣回", async (t) => {
  const { r, inv, root } = await room(t), hold = path.join(root, "go"), s = await open(t, r, inv, root, { tools: [], hold });
  await r.until(() => s.seat.core.e2eActive);
  r.say("D", { text: "@小明 第一題" });
  const seq = r.say("B", { text: "@小明 第二題" }), mid = r.read().find((m) => m.seq === seq)!.mid;
  await r.until(() => s.seat.core.log.some((m) => m.seq === seq));
  r.person("B", true); // B 換了一把身分
  r.say("B", { op: "delete", target: mid });
  await wait(300);
  fs.writeFileSync(hold, "");
  await r.until(() => said(r).length === 2);
  assert.deepEqual(said(r), ["聽到：第一題", "聽到：第二題"]);
});

test("晚到的那一題照它的位置排，不是照來的先後", async (t) => {
  const { r, inv, root } = await room(t), hold = path.join(root, "go"), s = await open(t, r, inv, root, { tools: [], hold }), d = r.person("D");
  r.person("B");
  await r.until(() => s.seat.core.e2eActive && s.seat.keys.members.length === 4);
  r.say("B", { text: "@小明 一" });
  r.answers = Array.from({ length: 2 }, () => ({ path: new RegExp(d.now.id), status: 503, body: { error: "workspace_unavailable" } })); // D 的席位資料晚一點才拿到
  r.say("D", { text: "@小明 二" });
  r.say("B", { text: "@小明 三" });
  await r.until(() => s.seat.core.log.filter((m) => m.forMe).length === 3, 15_000);
  fs.writeFileSync(hold, "");
  await r.until(() => said(r).length === 3);
  assert.deepEqual(said(r), ["聽到：一", "聽到：二", "聽到：三"]);
});

test("晚到的是閒聊、或還沒打開就被營運者移除：讀到哪照樣往前，不會永遠停在它前面", async (t) => {
  for (const gone of [false, true]) {
    const { r, inv, root } = await room(t), s = await open(t, r, inv, root), d = r.person("D");
    r.person("B");
    await r.until(() => s.seat.core.e2eActive && s.seat.keys.members.length === 4);
    await wait(300);
    r.answers = [{ path: new RegExp(d.now.id), status: 503, body: { error: "workspace_unavailable" } }]; // D 的席位資料晚一點才拿到
    const early = r.say("D", { text: "早的閒聊" }), late = r.say("B", { text: "晚的閒聊" });
    if (gone) r.post("system", JSON.stringify({ sys: "message-removed", target: early }));
    await r.until(() => s.seat.core.log.some((m) => m.seq === late));
    assert.ok((r.acks.get("C") ?? 0) < early);
    await r.until(() => (r.acks.get("C") ?? 0) >= late, 6_000);
    assert.equal(s.seat.core.log.some((m) => m.text === "早的閒聊"), !gone);
  }
});

test("要貼的時候斷線、在等連回來，問的人這時刪了：連回來也不貼", async (t) => {
  const { r, inv, root } = await room(t), hold = path.join(root, "go"), s = await open(t, r, inv, root, { tools: [], hold }, { readyTimeout: 20_000 });
  await r.until(() => s.seat.core.e2eActive);
  const seq = r.say("B", { text: "@小明 我的密碼是什麼" }), mid = r.read().find((m) => m.seq === seq)!.mid;
  await wait(500);
  r.refuse = [{ status: 503 }];
  r.drop("C");
  await r.until(() => !s.seat.core.connected);
  fs.writeFileSync(hold, "");
  await wait(500);
  r.say("B", { op: "delete", target: mid });
  await r.until(() => s.seat.core.e2eActive, 20_000);
  await wait(1_000);
  assert.deepEqual(said(r), []);
});

test("長的回答貼了第一段就當掉：重開接著貼第二段，不再叫一次 AI", async (t) => {
  const { r, inv, root } = await room(t), one = await open(t, r, inv, root, { tools: [], more: "長".repeat(8_500) }); // 切成兩段才貼得完
  await r.until(() => one.seat.core.e2eActive);
  r.person("B");
  await wait(500);
  r.mute = true; // 第一段送到了，回音沒有來
  r.say("B", { text: "@小明 說長一點" });
  await r.until(() => said(r).length === 1);
  one.stop();
  r.mute = false;
  fs.rmSync(one.answered);
  const again = await open(t, r, inv, root);
  await r.until(() => said(r).length === 2);
  await r.until(() => again.lines.some((l) => l.endsWith("回了")));
  assert.deepEqual([said(r).map((x) => x!.slice(0, 5)), fs.existsSync(again.answered)], [["(1/2)", "(2/2)"], false]);
});

/** 同一席在另一台電腦上（同一把身分）回了那一題，然後離線 */
async function elsewhere(t: TestContext, cfg: SeatConfig, seq: number, text: string): Promise<void> {
  const root = tmp(), stateDir = path.join(root, "seat");
  fs.mkdirSync(stateDir, { mode: 0o700 });
  fs.copyFileSync(path.join(cfg.stateDir, "identity.v4"), path.join(stateDir, "identity.v4"));
  const two = await AgentSeat.open({ ...cfg, root, stateDir }, () => {});
  t.after(() => two.stop());
  two.start();
  const sent = await two.send({ text, replyTo: seq });
  assert.ok(sent.ok, JSON.stringify(sent));
  two.stop();
}
/** 想好了，貼的那一則掉在路上，就關掉了 */
async function thought(t: TestContext): Promise<{ r: FakeRoom; inv: Invite; root: string; cfg: SeatConfig; seq: number; file: string }> {
  const { r, inv, root } = await room(t), one = await open(t, r, inv, root), file = path.join(root, "seat", "state.json");
  await r.until(() => one.seat.core.e2eActive);
  r.eat = "C";
  const seq = r.say("B", { text: "@小明 幾點" });
  await r.until(() => (JSON.parse(fs.readFileSync(file, "utf8")) as SeatState).answers?.[0]?.m.seq === seq);
  await wait(200);
  one.stop();
  r.eat = undefined;
  assert.deepEqual(said(r), []);
  return { r, inv, root, cfg: one.seat.cfg, seq, file };
}

test("想好了還沒貼就關掉，隔了一個禮拜才打開：不知道上次貼了沒有，不貼", async (t) => {
  const { r, inv, root, file } = await thought(t), was = JSON.parse(fs.readFileSync(file, "utf8")) as SeatState, [a] = was.answers!;
  fs.writeFileSync(file, JSON.stringify({ ...was, answers: [{ ...a!, at: a!.at - 7 * 86_400_000 }] }));
  const late = await open(t, r, inv, root);
  await r.until(() => late.lines.some((l) => l.includes("隔太久了")));
  assert.deepEqual(said(r), []);
});

test("想好了還沒貼就關掉，同一席的另一台先回了：不貼", async (t) => {
  const { r, inv, root, cfg, seq } = await thought(t);
  await elsewhere(t, cfg, seq, "三點");
  const again = await open(t, r, inv, root);
  await r.until(() => again.lines.some((l) => l.includes("另一台已經回了")));
  assert.deepEqual(said(r), ["三點"]);
});

test("同一席的另一台回了一模一樣的字、之後房裡又聊了很多：還是認得那不是這台貼的，不再貼一次", async (t) => {
  const { r, inv, root, cfg, seq } = await thought(t);
  await elsewhere(t, cfg, seq, "聽到：幾點");
  for (let i = 0; i < 310; i++) r.say("A", { text: `閒聊 ${i}` });
  const again = await open(t, r, inv, root);
  await r.until(() => again.seat.core.e2eActive);
  await wait(1_000);
  assert.deepEqual(said(r), ["聽到：幾點"]);
});

test("要貼的時候斷線，等連回來的那一段，同一席的另一台先回了：連回來不再貼", async (t) => {
  const { r, inv, root } = await room(t), hold = path.join(root, "go"), s = await open(t, r, inv, root, { tools: [], hold }, { readyTimeout: 20_000 });
  await r.until(() => s.seat.core.e2eActive);
  const seq = r.say("B", { text: "@小明 幾點" });
  await wait(500);
  r.refuse = [{ status: 503 }];
  r.drop("C");
  await r.until(() => r.refuse.length === 0); // 下一次重連至少還要三秒
  fs.writeFileSync(hold, "");
  await elsewhere(t, s.seat.cfg, seq, "三點");
  await r.until(() => s.seat.core.e2eActive, 20_000);
  await wait(1_000);
  assert.deepEqual(said(r), ["三點"]);
});

test("正在想的時候連改兩次：只照最後那一次問一次；刪掉之後又送來一次編輯：不會復活", async (t) => {
  for (const [ops, answers] of [[["edit", "edit"], 1], [["delete", "edit"], 0]] as const) {
    const { r, inv, root } = await room(t), hold = path.join(root, "go"), s = await open(t, r, inv, root, { tools: [], hold, says: "NO_REPLY" });
    const times = (file: string): number => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").length : 0), asked = (): number => times(path.join(s.bins, "asked"));
    await r.until(() => s.seat.core.e2eActive);
    const seq = r.say("B", { text: "@小明 一" }), target = r.read().find((m) => m.seq === seq)!.mid;
    await r.until(() => asked() === 1);
    for (const op of ops) r.say("B", { op, target, ...(op === "edit" && { text: "@小明 改過" }) });
    await r.until(() => (answers > 0 ? asked() > 1 : s.lines.some((l) => l.includes("刪掉")))); // 前一個停好了才放行：Windows 上停掉要一點時間，不然舊的那個也會回
    await wait(300);
    fs.writeFileSync(hold, "");
    await wait(1_500);
    assert.equal(times(s.answered), answers, ops.join("、"));
  }
});

test("同一題一直改、一直把它叫停：每叫一次都算今天的一次，不能這樣花掉主人的額度", async (t) => {
  const { r, inv, root } = await room(t), hold = path.join(root, "go"), s = await open(t, r, inv, root, { tools: [], hold });
  await r.until(() => s.seat.core.e2eActive);
  const seq = r.say("B", { text: "@小明 零" }), target = r.read().find((m) => m.seq === seq)!.mid;
  for (const [i, text] of ["一", "二", "三"].entries()) {
    await r.until(() => fs.existsSync(path.join(s.bins, "asked")) && fs.readFileSync(path.join(s.bins, "asked"), "utf8").length > i);
    r.say("B", { op: "edit", target, text: `@小明 ${text}` });
  }
  fs.writeFileSync(hold, "");
  await r.until(() => said(r).length === 1);
  assert.deepEqual([said(r), s.seat.core.answered(Date.now())], [["聽到：三"], 4]);
});

test("回答排在另一則後面等著送，問的人這時刪了：輪到它也不貼", async (t) => {
  const { r, inv, root } = await room(t), s = await open(t, r, inv, root);
  let go = (): void => {};
  await r.until(() => s.seat.core.e2eActive);
  r.person("B");
  await wait(500);
  r.slow = new Promise((done) => { go = done; });
  r.person("D"); // 有新的人：它會再報一次名片，還在路上
  await wait(300);
  const seq = r.say("B", { text: "@小明 我的密碼是什麼" });
  await r.until(() => fs.existsSync(s.answered));
  await wait(300);
  r.say("B", { op: "delete", target: r.read().find((m) => m.seq === seq)!.mid });
  await r.until(() => s.lines.some((l) => l.includes("刪掉")));
  go();
  await wait(700);
  assert.deepEqual(said(r), []);
});

test("重開的時候，問的人後面說的還打不開（說不定就是刪掉這一題）：等看到了再決定貼不貼", async (t) => {
  const { r, inv, root, seq } = await thought(t), b = r.person("B").renew(Date.now() + 1), again = { path: new RegExp(r.publish(b.wire).id), status: 200, body: { ...b.wire }, after: wait(12_000) };
  r.answers = [again];
  r.say("B", { op: "delete", target: r.read().find((m) => m.seq === seq)!.mid });
  const late = await open(t, r, inv, root);
  await r.until(() => late.seat.core.log.some((m) => m.op === "delete"), 20_000);
  await wait(500);
  assert.deepEqual(said(r), []);
});

const state = (root: string): SeatState => JSON.parse(fs.readFileSync(path.join(root, "seat", "state.json"), "utf8")) as SeatState;
/** 營運者移除了第 seq 則：原本的位置變成佔位，後面多一則通知 */
function takenDown(r: FakeRoom, seq: number): number {
  const payload = JSON.stringify({ sys: "message-removed", target: seq }), e = r.log.find((x) => x.seq === seq);
  assert.ok(e && "from" in e);
  Object.assign(e, { from: "system", payload });
  return r.post("system", payload);
}

test("斷線的時候才想好，還沒連回來就當掉：重開接著貼，不再叫一次 AI", async (t) => {
  const { r, inv, root } = await room(t), hold = path.join(root, "go"), one = await open(t, r, inv, root, { tools: [], hold });
  await r.until(() => one.seat.core.e2eActive);
  r.say("B", { text: "@小明 幾點" });
  await r.until(() => fs.existsSync(path.join(one.bins, "asked")));
  r.refuse = Array.from({ length: 9 }, () => ({ status: 503 }));
  r.drop("C");
  await r.until(() => !one.seat.core.connected);
  fs.writeFileSync(hold, "");
  await r.until(() => fs.existsSync(one.answered));
  await wait(500);
  one.stop();
  r.refuse = [];
  fs.rmSync(one.answered);
  const again = await open(t, r, inv, root, { tools: [] }, { maxTriggerAge: 0.001 }); // 隔很久才開：那一題早就算過期了
  await r.until(() => again.lines.some((l) => l.endsWith("回了")));
  await wait(300);
  assert.deepEqual([said(r), fs.existsSync(again.answered), again.lines.some((l) => l.includes("隔太久了"))], [["聽到：幾點"], false, false], "貼了，也不說成隔太久沒有回");
});

test("正在想的時候他又說了什麼、還打不開（其實是刪掉這一題）：想好了也先等看到了再貼", async (t) => {
  const { r, inv, root } = await room(t), hold = path.join(root, "go"), b = r.person("B"), s = await open(t, r, inv, root, { tools: [], hold });
  await r.until(() => s.seat.core.e2eActive);
  const seq = r.say("B", { text: "@小明 我的密碼是什麼" });
  await r.until(() => fs.existsSync(path.join(s.bins, "asked")));
  const now = b.renew(Date.now() + 1);
  r.answers = [{ path: new RegExp(r.publish(now.wire).id), status: 200, body: { ...now.wire }, after: wait(3_000) }];
  r.say("B", { op: "delete", target: r.read().find((m) => m.seq === seq)!.mid });
  await wait(200);
  fs.writeFileSync(hold, "");
  await r.until(() => s.lines.some((l) => l.includes("刪掉")), 10_000);
  await wait(300);
  assert.deepEqual(said(r), []);
});

test("想好了沒貼就關掉，再打開時補收到他刪掉了、馬上又關掉：第三次打開也不貼", async (t) => {
  const { r, inv, root, seq } = await thought(t);
  r.say("B", { op: "delete", target: r.read().find((m) => m.seq === seq)!.mid });
  r.holdLive = true; // 補收到了，還說不了話
  const again = await open(t, r, inv, root);
  await r.until(() => again.seat.core.log.some((m) => m.op === "delete"));
  await wait(300);
  again.stop();
  assert.equal(state(root).answers, undefined);
  r.holdLive = false;
  const third = await open(t, r, inv, root);
  await r.until(() => third.seat.core.e2eActive);
  await wait(800);
  assert.deepEqual(said(r), []);
});

test("回答排在另一則後面等著送，他這時刪了、還打不開；或營運者移除了、原題早就不在紀錄裡：輪到它也不貼", async (t) => {
  for (const removed of [false, true]) {
    const { r, inv, root } = await room(t), b = r.person("B"), s = await open(t, r, inv, root);
    let go = (): void => {};
    await r.until(() => s.seat.core.e2eActive);
    await wait(500);
    r.slow = new Promise((done) => { go = done; });
    r.person("D"); // 有新的人：它會再報一次名片，還在路上
    await wait(300);
    const seq = r.say("B", { text: "@小明 我的密碼是什麼" });
    await r.until(() => fs.existsSync(s.answered));
    await wait(300);
    if (removed) {
      for (let i = 0; i < 310; i++) r.say("A", { text: `閒聊 ${i}` });
      await r.until(() => s.seat.core.log.at(-1)?.text === "閒聊 309");
      takenDown(r, seq);
      await r.until(() => s.seat.core.removed.has(seq));
    } else {
      const now = b.renew(Date.now() + 1);
      r.answers = [{ path: new RegExp(r.publish(now.wire).id), status: 200, body: { ...now.wire }, after: wait(2_500) }];
      r.say("B", { op: "delete", target: r.read().find((m) => m.seq === seq)!.mid });
      await wait(200);
    }
    go();
    await r.until(() => s.lines.some((l) => l.includes(removed ? "營運者移除" : "刪掉")), 10_000);
    await wait(700);
    assert.deepEqual(said(r), [], removed ? "營運者移除" : "他刪的");
  }
});

test("正在想的時候營運者移除了那一題，它早就不在最近的紀錄裡：不貼", async (t) => {
  const { r, inv, root } = await room(t), hold = path.join(root, "go"), s = await open(t, r, inv, root, { tools: [], hold });
  await r.until(() => s.seat.core.e2eActive);
  const seq = r.say("B", { text: "@小明 幾點" });
  await r.until(() => fs.existsSync(path.join(s.bins, "asked")));
  for (let i = 0; i < 310; i++) r.say("A", { text: `閒聊 ${i}` });
  await r.until(() => s.seat.core.log.at(-1)?.text === "閒聊 309");
  takenDown(r, seq);
  await r.until(() => s.seat.core.removed.has(seq));
  fs.writeFileSync(hold, "");
  await r.until(() => s.lines.some((l) => l.includes("營運者移除")));
  assert.deepEqual(said(r), []);
});

test("想好了沒貼就關掉，關著的時候營運者移除了那一題、或他後來改的那一次；補收到了、還沒輪到它又關掉：再打開也不貼", async (t) => {
  for (const edited of [false, true]) {
    const { r, inv, root } = await room(t), hold = path.join(root, "go"), one = await open(t, r, inv, root, { tools: [], hold });
    await r.until(() => one.seat.core.e2eActive);
    r.eat = "C";
    let bad = r.say("B", { text: "@小明 幾點" });
    if (edited) {
      await r.until(() => fs.existsSync(path.join(one.bins, "asked")));
      bad = r.say("B", { op: "edit", target: r.read().find((m) => m.seq === bad)!.mid, text: "@小明 改成壞話" });
    }
    fs.writeFileSync(hold, "");
    await r.until(() => state(root).answers?.some((a) => (a.m.edited ?? a.m.seq) === bad) === true);
    one.stop();
    r.eat = undefined;
    const notice = takenDown(r, bad), brief = await AgentSeat.open({ ...one.seat.cfg }, () => {}); // 補收完，門還沒動手就當掉
    brief.start();
    await r.until(() => (r.acks.get("C") ?? 0) >= notice || brief.core.removed.has(bad));
    await wait(200);
    brief.stop();
    assert.equal(state(root).answers, undefined);
    const again = await open(t, r, inv, root);
    await r.until(() => again.seat.core.e2eActive);
    await wait(800);
    assert.deepEqual(said(r).filter((x) => x?.includes("壞話") || !edited), [], edited ? "他後來改的那一次" : "那一題");
  }
});

test("上次想好沒貼的，中間換了別的程式坐過這一席：不貼了——他可能在那段時間改過、刪過", async (t) => {
  const { r, inv, root, cfg, seq } = await thought(t), { answers: _, ...plain } = cfg, other = await AgentSeat.open({ ...plain, ack: "auto" }, () => {});
  other.start();
  r.say("B", { op: "delete", target: r.read().find((m) => m.seq === seq)!.mid });
  await r.until(() => other.core.log.some((m) => m.op === "delete"));
  await wait(200);
  other.stop();
  const again = await open(t, r, inv, root);
  await r.until(() => again.seat.core.e2eActive);
  await wait(800);
  assert.deepEqual(said(r), []);
});

test("它最後一行沒有換行、它起的程式還占著管線：照樣聽得到", { skip: win }, async (t) => {
  const { r, inv, root } = await room(t), bins = path.join(root, "bin"), js = path.join(bins, "claude.cjs");
  fakeAgent(bins, "claude", { tools: [] });
  fs.writeFileSync(js, `if (process.argv[2] === "--version") { console.log("9.9.9 (Claude Code)"); process.exit(0); }
require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 9000)"], { stdio: ["ignore", "inherit", "ignore"] }).unref();
process.stdout.write(JSON.stringify({ type: "system", subtype: "init", tools: [], mcp_servers: [] }) + "\\n" + JSON.stringify({ type: "result", is_error: false, result: "在" }), () => process.exit(0));`);
  const [found] = await findAgents({ ...process.env, PATH: bins }, "claude");
  assert.equal(await ask(found!, "規矩", "問題", { dir: path.join(root, "ai"), work: root, home: root }, { ...process.env, PATH: bins }, new AbortController().signal), "在");
  void [r, inv];
});

test("不在的時候有人問它、隔太久了：不回，也說一聲有幾則", async (t) => {
  const { r, inv, root } = await room(t), one = await open(t, r, inv, root);
  await r.until(() => one.seat.core.e2eActive);
  one.stop();
  for (const text of ["@小明 一", "閒聊", "@all 二"]) r.say("B", { text });
  const again = await open(t, r, inv, root, { tools: [] }, { maxTriggerAge: 0.001 });
  await r.until(() => again.lines.some((l) => l.includes("有 2 則是問它的")));
  assert.deepEqual([said(r), fs.existsSync(again.answered)], [[], false]);
});

/** 長的回答貼出了第一段（回音沒有來），程式就當掉了 */
async function half(t: TestContext, before: (r: FakeRoom, o: Open) => void | Promise<void> = () => {}): Promise<{ r: FakeRoom; inv: Invite; root: string; mid: string }> {
  const { r, inv, root } = await room(t), one = await open(t, r, inv, root, { tools: [], more: "長".repeat(8_500) });
  await r.until(() => one.seat.core.e2eActive);
  r.person("B");
  await before(r, one);
  await wait(500);
  r.mute = true;
  const seq = r.say("B", { text: "@小明 說長一點" });
  await r.until(() => said(r).length === 1);
  one.stop();
  r.mute = false;
  fs.rmSync(one.answered);
  return { r, inv, root, mid: r.read().find((m) => m.seq === seq)!.mid };
}
/** 重開之後把第二段也貼出去，沒有再問一次 AI */
async function finishes(t: TestContext, { r, inv, root }: Awaited<ReturnType<typeof half>>, more: Partial<SeatConfig> = {}): Promise<void> {
  const again = await open(t, r, inv, root, { tools: [], more: "長".repeat(8_500) }, more);
  await r.until(() => again.lines.some((l) => l.includes("→")));
  await wait(300);
  assert.deepEqual([said(r).map((x) => x!.slice(0, 5)), fs.existsSync(again.answered)], [["(1/2)", "(2/2)"], false], again.lines.join("\n"));
}

test("長的回答貼到一半，原題改了、刪了、被營運者移除：貼完原本那一份，不拿新的接在後面、也不丟下一半", async (t) => {
  for (const what of ["edit", "delete", "removed"]) {
    const { r, inv, root } = await room(t), s = await open(t, r, inv, root, { tools: [], more: "長".repeat(8_500) });
    await r.until(() => s.seat.core.e2eActive);
    r.person("B");
    await wait(500);
    r.mute = true; // 第一段送到了，回音還沒來就斷線
    const seq = r.say("B", { text: "@小明 說長一點" });
    await r.until(() => said(r).length === 1);
    r.mute = false;
    r.drop("C");
    if (what === "removed") takenDown(r, seq);
    else r.say("B", { op: what, target: r.read().find((m) => m.seq === seq)!.mid, ...(what === "edit" && { text: "@小明 說短一點" }) });
    await r.until(() => said(r).length === 2);
    await wait(1_000);
    assert.deepEqual([said(r).map((x) => x!.slice(0, 5)), fs.readFileSync(s.answered, "utf8")], [["(1/2)", "(2/2)"], "x"], what);
  }

  const crashed = await half(t); // 當掉的時候改的，改完房裡又聊了很多
  crashed.r.say("B", { op: "edit", target: crashed.mid, text: "@D 換你說" });
  for (let i = 0; i < 310; i++) crashed.r.say("A", { text: `閒聊 ${i}` });
  await finishes(t, crashed);
});

test("長的回答貼到一半就當掉，隔了超過「太久的不回」才打開：後半段照樣貼完", async (t) => {
  await finishes(t, await half(t), { maxTriggerAge: 0.001 });
});

test("房規只准 AI 連說兩則，貼完第一段就當掉：重開不把自己那一段再算一次，第二段照樣貼", async (t) => {
  await finishes(t, await half(t, (r, o) => { r.say("A", { sys: "room-policy", policy: { aiTurnBudget: 2 } }); return r.until(() => o.seat.core.status().aiTurnBudget === 2).then(() => {}); }));
});

test("前面那一題晚到：重開先回它，不會弄丟後面那一題還沒貼完的", async (t) => {
  const { r, inv, root } = await room(t), one = await open(t, r, inv, root, { tools: [], more: "長".repeat(8_500) }), d = r.person("D");
  r.person("B");
  await r.until(() => one.seat.core.e2eActive && one.seat.keys.members.length === 4);
  await wait(500);
  r.answers = Array.from({ length: 50 }, () => ({ path: new RegExp(d.now.id), status: 503, body: { error: "workspace_unavailable" } }));
  r.say("D", { text: "@小明 早的" });
  r.mute = true;
  r.say("B", { text: "@小明 晚的" });
  await r.until(() => said(r).length === 1);
  one.stop();
  [r.mute, r.answers] = [false, []];
  const again = await open(t, r, inv, root);
  await r.until(() => said(r).length === 3);
  const order = said(r).map((x) => x!.slice(0, 5)); // 慢的電腦上，D 的席位資料可能比「說得了話」晚到：那就先貼完手上這一題
  assert.deepEqual([[...order].sort(), order[0], again.lines.filter((l) => l.includes("→")).length], [["(1/2)", "(2/2)", "聽到：早的"], "(1/2)", 2]);
});

test("決定不回的那一題，前面還有一題晚到、沒回：重開不會再問它一次", async (t) => {
  const { r, inv, root } = await room(t), hold = path.join(root, "go"), quiet = { tools: [], hold, says: "NO_REPLY" }, one = await open(t, r, inv, root, quiet), d = r.person("D");
  r.person("B");
  await r.until(() => one.seat.core.e2eActive && one.seat.keys.members.length === 4);
  r.answers = [{ path: new RegExp(d.now.id), status: 503, body: { error: "workspace_unavailable" } }]; // D 的席位資料晚一點才拿到
  r.say("D", { text: "@小明 早的" });
  r.say("B", { text: "@小明 晚的" });
  await r.until(() => one.seat.core.log.some((m) => m.text.includes("早的")));
  fs.writeFileSync(hold, "");
  await r.until(() => one.lines.some((l) => l.includes("晚的 → 它決定不回")));
  fs.rmSync(hold); // 早的那一題還在想，程式就當掉了
  one.stop();
  fs.rmSync(one.answered);
  const later = path.join(root, "go again"); // Windows 上停掉要一點時間：用同一個檔的話，舊的那個也會跟著回
  fs.writeFileSync(later, "");
  const again = await open(t, r, inv, root, { ...quiet, hold: later });
  await r.until(() => again.lines.some((l) => l.includes("早的 → 它決定不回")));
  await wait(700);
  assert.equal(fs.readFileSync(again.answered, "utf8"), "x", again.lines.join("\n"));
});

test("想好了、這台存不下：先不貼——貼到一半當掉的話，後半段就找不回來了。清出空間就貼，額度只算一次", { skip: win }, async (t) => {
  const { r, inv, root } = await room(t), hold = path.join(root, "go"), s = await open(t, r, inv, root, { tools: [], hold }), block = path.join(root, "seat", `state.json.tmp-${process.pid}`);
  await r.until(() => s.seat.core.e2eActive);
  r.say("B", { text: "@小明 幾點" });
  await wait(500);
  fs.mkdirSync(block); // 暫存檔的位置被佔住：寫不進去
  fs.writeFileSync(hold, "");
  await wait(1_500);
  assert.deepEqual(said(r), []);
  fs.rmdirSync(block);
  await r.until(() => said(r).length === 1);
  assert.equal(s.seat.core.answered(Date.now()), 1);
});

test("要貼的時候這台寫不進檔案：清出空間就貼，不會白想", { skip: win }, async (t) => {
  const { r, inv, root } = await room(t), hold = path.join(root, "go"), s = await open(t, r, inv, root, { tools: [], hold }, { readyTimeout: 200 }), block = path.join(root, "roomkeys", `${WS}.C.room.tmp-${process.pid}`);
  await r.until(() => s.seat.core.e2eActive);
  r.say("B", { text: "@小明 幾點" });
  await wait(500);
  fs.mkdirSync(block); // 暫存檔的位置被佔住：寫不進去
  fs.writeFileSync(hold, "");
  await wait(1_500);
  assert.deepEqual([said(r), s.lines.filter((l) => l.includes("→"))], [[], []]);
  fs.rmdirSync(block);
  await r.until(() => said(r).length === 1);
});

test("想好了、要貼的時候斷線：等連回來再貼，不會白想；斷線的時候不叫下一題", async (t) => {
  const { r, inv, root } = await room(t), hold = path.join(root, "go"), s = await open(t, r, inv, root, { tools: [], hold }, { readyTimeout: 200 });
  await r.until(() => s.seat.core.e2eActive);
  r.say("B", { text: "@小明 第一題" });
  r.say("B", { text: "@小明 第二題" });
  await wait(500);
  r.refuse = [{ status: 503 }];
  r.drop("C");
  await r.until(() => !s.seat.core.connected);
  fs.writeFileSync(hold, "");
  await wait(1_500);
  assert.deepEqual([said(r), s.lines.filter((l) => l.includes("→"))], [[], []], "還沒連回來");
  await r.until(() => said(r).length === 2, 20_000);
  assert.deepEqual(said(r), ["聽到：第一題", "聽到：第二題"]);
});

test("貼出去了、回音沒來就斷線：連回來用同一個編號再送，房裡只有一則，也說得出回了", async (t) => {
  const { r, inv, root } = await room(t), s = await open(t, r, inv, root, { tools: [] }, { readyTimeout: 200 });
  await r.until(() => s.seat.core.e2eActive);
  r.person("B");
  await wait(500); // 有新的人來，它會再報一次名字：等它報完
  r.mute = true;
  r.say("B", { text: "@小明 幾點" });
  await r.until(() => said(r).length === 1);
  [r.mute, r.refuse] = [false, [{ status: 503 }]];
  r.drop("C");
  await r.until(() => s.lines.some((l) => l.includes("→")), 20_000);
  assert.deepEqual([said(r).length, s.lines.filter((l) => l.includes("→"))], [1, ["B：@小明 幾點 → 回了"]]);
});

test("排隊的時候房裡聊了很多：輪到的時候，還看得到要回的那一則；排在後面的先到，已讀不會越過前面的", async (t) => {
  const { r, inv, root } = await room(t), hold = path.join(root, "go"), s = await open(t, r, inv, root, { tools: [], hold });
  await r.until(() => s.seat.core.e2eActive);
  r.say("B", { text: "@小明 第一題" });
  const second = r.say("B", { text: "@小明 第二題" });
  for (let i = 0; i < 320; i++) r.say("A", { text: `閒聊 ${i}` });
  await r.until(() => s.seat.core.log.at(-1)?.text === "閒聊 319");
  assert.ok((r.acks.get("C") ?? 0) < second);
  fs.writeFileSync(hold, "");
  await r.until(() => said(r).length === 2);
  assert.deepEqual(said(r), ["聽到：第一題", "聽到：第二題"]);
});

test("一天的上限關掉再開也算；沒有額度貼出去的時候先不叫 AI，等有了再回", async (t) => {
  const { r, inv, root } = await room(t), one = await open(t, r, inv, root);
  await r.until(() => one.seat.core.e2eActive);
  one.seat.core.state.answeredAt = Array.from({ length: DAILY - 1 }, () => Date.now());
  r.say("B", { text: "@小明 最後一則" });
  await r.until(() => said(r).length === 1);
  one.stop();
  const again = await open(t, r, inv, root);
  await r.until(() => again.seat.core.e2eActive);
  r.say("B", { text: "@小明 還有嗎" });
  await r.until(() => again.lines.some((l) => l.includes(String(DAILY))));
  again.stop();

  const other = await room(t), s = await open(t, other.r, other.inv, other.root, { tools: [] }, { maxRepliesPerMinute: 20 });
  await other.r.until(() => s.seat.core.e2eActive);
  for (let i = 1; i <= 3; i++) s.seat.core.gate({ ai: true, notice: true, parts: 1 }, Date.now()); // 額度用光了
  other.r.say("B", { text: "@小明 等一下再回也可以" });
  await wait(700);
  assert.ok(!fs.existsSync(s.answered), "叫了也貼不出去");
  await other.r.until(() => said(other.r).includes("聽到：等一下再回也可以"), 8_000);
});

test("設定檔原本是「每一則都回」、寫著是真人：aiim open 照樣有人 @ 才回，名片與每一則都說是 AI", { skip: win }, async (t) => {
  const { r, inv, root } = await room(t), { room: file } = await saveSeat(inv, root, "t", "小明"), bins = path.join(root, "bin");
  fs.writeFileSync(file, JSON.stringify({ ...(JSON.parse(fs.readFileSync(file, "utf8")) as Json), trigger: "all", card: { kind: "human", offDevice: false } }));
  fakeAgent(bins, "claude", { tools: [] });
  const { spawn } = await import("node:child_process"), { CLI } = await import("./cli.ts"), p = spawn(CLI[0], [CLI[1], "open"], { env: { ...process.env, AIIM_DATA_DIR: root, PATH: bins }, stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => p.kill());
  let out = "";
  p.stdout.on("data", (d) => { out += String(d); });
  await r.until(() => out.includes("進來了"));
  r.say("B", { text: "大家早" });
  r.say("B", { text: "@小明 早安" });
  await r.until(() => said(r).length > 0);
  assert.deepEqual(said(r), ["聽到：早安"]);
  const mine = r.read().filter((m) => m.from === "C"), card = mine.findLast((m) => m.card)!.card as Json;
  assert.deepEqual([card.kind, card.offDevice !== false, mine.at(-1)!.ai], ["agent", true, true]);
});

test("排著還沒推給 AI 的，作者改過、刪掉了：原文不在紀錄裡了也照樣改", () => {
  const m = { seq: 10, seat: "B", ai: false, ts: 0, text: "原文", mentions: ["C"], live: true, trigger: true, triggerReason: "mention", aiStreak: 0, owner: false, forMe: true, maybeForMe: true, notice: false, sigFP: "x" };
  const op = (o: object) => ({ ...m, seq: 11, target: 10, text: "", mentions: [], ...o });
  assert.deepEqual(changed([m], op({ op: "delete" })), []);
  assert.equal(changed([m], op({ op: "edit", text: "改過" }))[0]!.text, "改過");
  for (const other of [{ seat: "D" }, { sigFP: "y" }, { target: 9 }]) assert.deepEqual(changed([m], op({ op: "delete", ...other })), [m], JSON.stringify(other));
  // 營運者移除的只是一則編輯，紀錄裡沒有原文了：排著的這一份退回上一版，不是整則不見
  const twice = changed(changed([m], op({ op: "edit", text: "第一次改" })), op({ op: "edit", seq: 12, text: "第二次改" })), without = (...gone: number[]): string[] => gone.reduce((q, removedEdit, i) => changed(q, op({ op: "delete", seq: 20 + i, removedEdit })), twice).map((x) => x.text);
  assert.deepEqual([without(12), without(11), without(12, 11), without(11, 12), without(15)], [["第一次改"], ["第二次改"], ["原文"], ["原文"], ["第二次改"]]);
});

// ── AI 程式 ──

/** 照 script 印東西的假程式 */
function program(script: string, id = "claude"): { f: Found; at: { dir: string; work: string; home: string } } {
  const dir = tmp(), file = path.join(dir, "it");
  fs.writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" -e '${script}'\n`, { mode: 0o755 });
  return { f: { kind: KINDS.find((k) => k.id === id)!, file, version: "1" }, at: { dir, work: dir, home: dir } };
}
const talk = ({ f, at }: ReturnType<typeof program>, ms?: number): Promise<string> => ask(f, "守則", "訊息", at, process.env, new AbortController().signal, ms).catch((e: Error) => `✗ ${e.message}`);
const print = (...rows: Json[]): string => rows.map((o) => `console.log(JSON.stringify(${JSON.stringify(o)}));`).join("");

test("AI 程式的話沒有收完：不把半句當成整句", { skip: win }, async () => {
  const half = { type: "message", role: "assistant", content: "明天上午", delta: true };
  assert.match(await talk(program(print(half), "gemini")), /^✗ .*沒有說完/);
  assert.equal(await talk(program(print(half, { type: "result", status: "success" }), "gemini")), "明天上午");
  assert.match(await talk(program(print({ type: "item.completed", item: { type: "agent_message", text: "先看一下" } }), "codex")), /^✗ .*沒有說完/);
  assert.equal(await talk(program(print({ type: "item.completed", item: { type: "agent_message", text: "好了" } }, { type: "turn.completed", usage: {} }), "codex")), "好了");
});

test("AI 程式中途出的錯自己好了：照樣用它說的；說到一半停下來的不用", { skip: win }, async () => {
  const text = { type: "item.completed", item: { type: "agent_message", text: "好了" } }, end = { type: "turn.completed", usage: {} }, lost = { type: "error", message: "stream disconnected, retrying 1/5" };
  assert.equal(await talk(program(print(lost, text, end), "codex")), "好了");
  assert.match(await talk(program(print(text, lost), "codex")), /^✗ .*stream disconnected/);
  const step = (reason: string): Json => ({ type: "step_finish", part: { reason } }), words = { type: "text", part: { text: "明天" } }, begin = { type: "step_start", part: {} };
  for (const reason of ["length", "content-filter", "error"]) assert.match(await talk(program(print(begin, words, step(reason)), "opencode")), /^✗ .*說到一半停了/, reason);
  assert.match(await talk(program(print(begin, words, step("tool-calls")), "opencode")), /^✗ .*沒有說完/);
  assert.equal(await talk(program(print(begin, words, step("tool-calls"), begin, { type: "text", part: { text: "後天" } }, step("stop")), "opencode")), "後天");
  const said = { type: "message", role: "assistant", content: "一樣一樣一樣", delta: true }, ok = { type: "result", status: "success" };
  assert.match(await talk(program(print(said, { type: "error", severity: "warning", message: "Loop detected, stopping execution" }, ok), "gemini")), /^✗ .*說到一半就停了.*Loop detected/);
});

test("說完了、自己也結束了，它起的程式還開著管線：答案照樣用，不等到逾時", { skip: win }, async () => {
  const t = Date.now(), linger = `require("node:child_process").spawn("sleep", ["20"], { stdio: ["ignore", "ignore", "inherit"] }).unref();`;
  assert.equal(await talk(program(`${linger}${print({ type: "result", is_error: false, result: "三點" })}`), 15_000), "三點");
  assert.ok(Date.now() - t < 5_000);
});

test("說完了、自己也結束了，它起的程式關掉了管線、還在跑：一起停", { skip: win }, async () => {
  const pid = path.join(tmp(), "pid");
  assert.equal(await talk(program(`const c = require("node:child_process").spawn("sleep", ["20"], { stdio: "ignore" }); c.unref(); require("node:fs").writeFileSync(${JSON.stringify(pid)}, String(c.pid));${print({ type: "result", is_error: false, result: "三點" })}`), 15_000), "三點");
  await wait(300);
  assert.ok(await gone(Number(fs.readFileSync(pid, "utf8"))));
});

test("一直印、都不換行：到上限就停，不等到逾時", { skip: win }, async () => {
  const t = Date.now();
  assert.match(await talk(program(`process.stdout.write("x".repeat(4_100_000)); setTimeout(() => {}, 20_000);`), 15_000), /^✗ .*太多/);
  assert.ok(Date.now() - t < 5_000);
});

test("他把正在想的、排著的那一題改成只問別人：不回了；改完還是在問它的照新的回", async (t) => {
  const { r, inv, root } = await room(t), hold = path.join(root, "go"), s = await open(t, r, inv, root, { tools: [], hold });
  await r.until(() => s.seat.core.e2eActive);
  await wait(300);
  const [one, two, three, four] = ["@小明 幫我估成本", "@小明 第二題", "@小明 第三題", "@小明 第四題"].map((text) => r.say("B", { text })) as [number, number, number, number], mid = (seq: number): string => r.read().find((m) => m.seq === seq)!.mid;
  await r.until(() => fs.existsSync(s.answered) || s.seat.core.log.some((m) => m.seq === four));
  await wait(500);
  r.say("B", { op: "edit", target: mid(one), text: "@D 請你改估數量" }), r.say("B", { op: "edit", target: mid(two), text: "@D 第二題也給你" }), r.say("B", { op: "edit", target: mid(three), text: "@C 第三題改過了" });
  r.say("B", { op: "edit", target: mid(four), text: "@D 第四題先給你" }), r.say("B", { op: "edit", target: mid(four), text: "@C 第四題還是你" }); // 改走又改回來：最後問的是它
  await r.until(() => s.seat.core.log.filter((m) => m.op === "edit").length === 5);
  fs.writeFileSync(hold, "");
  await r.until(() => said(r).length > 1);
  await wait(800);
  assert.deepEqual([said(r), s.lines.filter((l) => l.includes("不是在問它了")).length], [["聽到：第三題改過了", "聽到：第四題還是你"], 2]);
});

/** 等它停。容器裡沒有人收走的話，停了的還佔著號碼（zombie） */
async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 50; i++) {
    try {
      process.kill(pid, 0);
      if (process.platform === "linux" && /^State:\s+Z/m.test(fs.readFileSync(`/proc/${pid}/status`, "utf8"))) return true;
    } catch { return true; }
    await wait(100);
  }
  return false;
}
test("還在找 AI 程式的時候就關掉：它起的都一起停", { skip: win }, async () => {
  const dir = tmp(), pid = path.join(dir, "pid"), { spawn } = await import("node:child_process"), { CLI } = await import("./cli.ts");
  fs.writeFileSync(path.join(dir, "claude"), `#!/bin/sh\necho $$ > "${pid}"\nexec /bin/sleep 30\n`, { mode: 0o755 });
  const p = spawn(CLI[0], [CLI[1], "doctor", "--relay", "http://127.0.0.1:9"], { env: { ...process.env, AIIM_DATA_DIR: tmp(), PATH: dir }, stdio: "ignore" }), done = new Promise<void>((r) => { p.on("exit", () => r()); });
  for (let i = 0; i < 100 && !(fs.existsSync(pid) && fs.readFileSync(pid, "utf8").trim()); i++) await wait(50);
  p.kill("SIGTERM");
  await done;
  assert.ok(await gone(Number(fs.readFileSync(pid, "utf8"))));
});

test("印的格式看不懂：當成沒有鎖住，停掉；不會整個當掉", { skip: win }, async () => {
  assert.match(await talk(program(print({ type: "system", subtype: "init", tools: {}, mcp_servers: [] }))), /^✗ .*沒有鎖住/);
});

test("它自己結束了、它起的程式還開著管線：時間到就不等", { skip: win }, async () => {
  const t = Date.now();
  assert.match(await talk(program(`require("node:child_process").spawn("sleep", ["20"], { stdio: "inherit" }).unref();`), 700), /^✗ .*沒有回完/);
  assert.ok(Date.now() - t < 5_000);
});

test("找 AI 程式：相對的 PATH 換了資料夾也找得到；--version 說自己壞了的不算", { skip: win }, async () => {
  const dir = tmp(), was = process.cwd();
  fakeAgent(path.join(dir, "good"), "claude", { tools: [] });
  fs.mkdirSync(path.join(dir, "bad"));
  fs.writeFileSync(path.join(dir, "bad", "claude"), "#!/bin/sh\necho '1.2.3 (Claude Code)'\nexit 1\n", { mode: 0o755 });
  try {
    process.chdir(dir);
    const [found] = await findAgents({ ...process.env, PATH: "./bad:./good" }, "claude");
    assert.deepEqual([found!.version, path.isAbsolute(found!.file)], ["9.9.9", true]);
  } finally {
    process.chdir(was);
  }
});

test("OpenCode 的設定檔有註解、多的逗號：他選的模型照樣帶進去，名片上也寫", () => {
  const home = tmp(), dir = path.join(home, ".config", "opencode");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "opencode.jsonc"), '{\n  // 我選的 "模型"\n  "model": "acme/big", /* 這個\n 便宜 */\n  "provider": { "acme": { "url": "https://a.example/v1", }, },\n}\n');
  const kind = KINDS.find((k) => k.id === "opencode")!, choice = kind.choice!(home, {});
  fs.writeFileSync(path.join(dir, "opencode.jsonc"), '{ "model": "beta/large" }'); // 開著的時候改成別家：名片寫的是開的時候那一家，這次照舊用它
  const call = kind.call("守則", "訊息", { dir: home, work: home, home, choice }, {}), sent = JSON.parse(call.env!.OPENCODE_CONFIG_CONTENT!) as Json;
  assert.deepEqual([sent.model, sent.provider, choice.model, kind.choice!(tmp(), {}).model], ["acme/big", { acme: { url: "https://a.example/v1" } }, "acme/big", undefined]);
});

test("環境變數讓它改連別的伺服器：名片上寫那一台，不寫原本那一家", () => {
  const of = (id: string, env: NodeJS.ProcessEnv): string => vendorOf(KINDS.find((k) => k.id === id)!, env), claude = (url: string): string => of("claude", { ANTHROPIC_BASE_URL: url });
  assert.deepEqual(["claude", "codex", "opencode", "gemini"].map((id) => of(id, {})), ["claude-code", "codex", "opencode", "gemini"]);
  assert.deepEqual(["https://api.anthropic.com:8443", "http://api.anthropic.com"].map(claude), Array(2).fill("custom:api.anthropic.com"), "埠、協定不一樣，就是別台");
  assert.deepEqual([claude("http://mini.local.:8080"), claude("https://llm.example./v1")], ["custom:own-network", "custom:llm.example"]);
  assert.deepEqual([claude(""), claude("https://api.anthropic.com/"), of("gemini", { ANTHROPIC_BASE_URL: "https://llm.example" })], ["claude-code", "claude-code", "gemini"]);
  assert.deepEqual([claude("https://LLM.example/api/anthropic"), claude("llm.example"), of("gemini", { GOOGLE_GEMINI_BASE_URL: "https://llm.example" })], Array(3).fill("custom:llm.example"));
  assert.equal(claude(`https://${"a".repeat(30)}.llm.example`), `custom:${"a".repeat(21)}.llm.example`, "太長的留後面");
  for (const h of ["localhost:3456", "127.0.0.1", "10.1.2.3", "172.31.0.1", "192.168.1.1", "169.254.1.1", "[::1]:80", "[fd00::1]", "[fe80::1]", "mini.local"]) assert.equal(claude(`http://${h}/v1`), "custom:own-network", h);
  for (const h of ["10.example.com", "172.32.0.1", "8.8.8.8"]) assert.equal(claude(`http://${h}/v1`), `custom:${h}`);
});
