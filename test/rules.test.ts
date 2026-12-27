import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { start } from "../src/agents/run.ts";
import { parseSeat } from "../src/config.ts";
import { UNSURE, WHAT_TO_DO, whatToDo } from "../src/doors/mcp-text.ts";
import * as handoff from "../src/net/handoff.ts";
import { isOldLink, parseInvite, readParams, relayURL } from "../src/net/invite.ts";
import { terminalReason } from "../src/room/connection.ts";
import { backoff } from "../src/room/session.ts";
import type { SeatMessage } from "../src/seat/core.ts";
import { pieces, turnFrame } from "../src/seat/frame.ts";
import { nameMap, parseMentions } from "../src/seat/mentions.ts";
import { InsecureFile, isWindows, readPrivate, writePrivate } from "../src/state/files.ts";
import { acquireSeatLock } from "../src/state/lock.ts";
import { dataDir } from "../src/state/paths.ts";
import { SeatStore } from "../src/state/seat-state.ts";

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), "aiim-test-"));
const WS = "0b5e2a5c-1111-4222-8333-444455556666", quiet = (): void => {}, fixture = (name: string): unknown => JSON.parse(fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
const K = Buffer.alloc(32, 1).toString("base64url"), K2 = Buffer.alloc(32, 2).toString("base64url"), HF = Buffer.alloc(32, 0xab).toString("base64url");

test("提及：跟 App、Python 外掛共用的 29 條", () => {
  const rows = fixture("mentions.json") as { text: string; members: string[]; names: Record<string, string>; expect: string[] }[];
  assert.equal(rows.length, 29);
  for (const r of rows) assert.deepEqual(parseMentions(r.text, r.members, new Map(Object.entries(r.names))), r.expect, r.text);
  assert.deepEqual([...nameMap(new Map([["A", "Gemini"], ["B", "Gemini"], ["C", "D"], ["D", "小明"], ["E", "走了的人"]]), ["A", "B", "C", "D"])], [["小明", "D"]]);
});

test("貼一大段、問題在最後：要回的那一則整則都在；放不下的時候舊的先縮短，不是整則不見", () => {
  const log = "2026-12-27 15:00:00 GET /v1/items 200 12ms\n".repeat(600).slice(0, 23_960), ask = `${log}\n@C 請問一共有幾筆？`;
  const frame = (...texts: string[]): string[] => {
    const all = texts.map((text, i) => ({ seq: i + 1, seat: "A", ai: false, ts: 1_798_300_000_000, text, mentions: [], owner: false }) as unknown as SeatMessage);
    return turnFrame({ seat: "C", ws: WS, streak: 0, budget: 30 }, all, {}).user.split("<msg ").slice(1);
  };
  const cut = (m: string): boolean => m.includes("truncated="), whole = (m: string | undefined): boolean => m !== undefined && m.includes("請問一共有幾筆？</msg>") && !cut(m);
  assert.ok(whole(frame(ask)[0]));
  const two = frame(log.slice(0, 20_000), ask), four = frame("一", log, log, ask), many = frame(...Array.from({ length: 9 }, () => log), ask);
  assert.deepEqual([two.length, two.some(cut), whole(two[1])], [2, false, true]);
  assert.deepEqual([four.map(cut), whole(four[3])], [[false, true, true, false], true]);
  assert.ok(many.length >= 2 && many.length <= 4 && many.join("").length < 50_000 && whole(many.at(-1)), String(many.map((m) => m.length)));
  const table = frame("@C 請把 apple 翻成中文", `@C 一共有幾列？\n${'"A","B","C"\n'.repeat(1_900)}`); // 引號跳脫之後，後面那一題自己就塞滿了
  assert.ok(table.length === 2 && table[0]!.includes("apple") && table[1]!.length > 48_000, String(table.map((m) => m.length)));
  // 兩題都貼表格：前面那一題跳脫之後自己就超過 8,000 字。還在等回答的只縮短，不丟；別的話先讓位
  const rows = (n: number): string => `@C 一共有幾列？\n${'"A","B","C"\n'.repeat(n)}`, open = (asked: number[], ...texts: string[]): string[] => {
    const all = texts.map((text, i) => ({ seq: i + 1, seat: "A", ai: false, ts: 1_798_300_000_000, text, mentions: [], owner: false, trigger: true }) as unknown as SeatMessage);
    return turnFrame({ seat: "C", ws: WS, streak: 0, budget: 30 }, all, { asked: (seq) => asked.includes(seq) }).user.split("<msg ").slice(1);
  };
  const end = open([2, 3], log.slice(0, 8_000), `${'"A","B","C"\n'.repeat(200)}@C 請把 apple 翻成中文`, rows(820)); // 別的讓開就放得下：寫在最後的問題不能被切掉
  assert.ok(end.length === 2 && end[0]!.includes("apple") && !cut(end[0]!), String(end.map((m) => m.length)));
  const got = (what: string, n: number): string => `@C ${what}\n${"GET /v1/items OK 200\n".repeat(n)}`, three = open([1, 2, 3], `${'"A","B","C"\n'.repeat(200)}@C 請把 apple 翻成中文`, got("找出錯誤", 1_050), got("整理下面的紀錄", 900)); // 縮最長的那一題就放得下：短的不動
  assert.ok(three.length === 3 && three[0]!.includes("apple") && cut(three[1]!) && three[1]!.includes("找出錯誤"), String(three.map((m) => m.length)));
  const eight = open([1, 2, 3, 4, 5, 6, 7, 8], ...Array.from({ length: 6 }, (_, i) => `@C 第 ${i + 1} 題`), rows(200), rows(1_200)), all = Array.from({ length: 20 }, (_, i) => i + 1), dozen = open(all, ...all.slice(1).map(() => log), "@C 最後一題");
  assert.ok(eight.length === 8 && eight[0]!.includes("第 1 題</msg>"), String(eight.length));
  assert.ok(dozen.length === 20 && dozen.join("").length < 100_000 && dozen.every((m) => m.includes("GET /v1/items") || m.includes("最後一題")), `${dozen.length} ${dozen.join("").length}`);
  const both = open([1, 2], rows(200), rows(1_200)), busy = open([6, 7, 9], ...Array.from({ length: 5 }, () => log), "@C 第一題", rows(200), log, rows(1_200));
  assert.deepEqual([both.length, both[0]!.includes("一共有幾列？"), cut(both[0]!), both[0]!.length < 8_300, open([], rows(200), rows(1_200)).length], [2, true, true, true, 1], String(both.map((m) => m.length)));
  assert.ok(busy.some((m) => m.includes("第一題</msg>")) && busy.some((m) => m.startsWith('seq="7"')) && !busy.some((m) => m.startsWith('seq="1"')) && !cut(busy.at(-1)!), String(busy.map((m) => m.slice(0, 7))));
  assert.deepEqual([pieces("字".repeat(9_000)).map((p) => p.length), pieces("短"), pieces("字".repeat(8_000)).length, pieces(rows(200)).join("").length < 2_419], [[5_993, 1_998], ["短"], 1, true]);
  const orders = pieces(`訂單編號,狀態,數量\n${Array.from({ length: 900 }, (_, i) => `${i + 1},"OK",10`).join("\n")}`).flatMap((p) => p.split("\n")).slice(1).map((r) => r.split(",")); // 切在整行：訂單 810 不會剩下 10
  assert.ok(orders.length > 300 && new Set(orders.map((r) => r[0])).size === orders.length && orders.every((r) => r[2] === "10") && orders.at(-1)![0] === "900", String(orders.length));
  const wide = pieces(`@C 這一行很長\n${"x".repeat(20_000)}\n最後一行`); // 一行就很長的照樣留著，標出來是半行
  assert.ok(wide[0]!.length > 5_900 && wide[0]!.endsWith("x…") && wide[1]!.startsWith("…x") && wide[1]!.endsWith("\n最後一行") && wide[1]!.length > 1_900, String(wide.map((p) => p.length)));
  const csv = open([1, 2, 3], `@C 請解釋第一份表的欄名\n${'"SKU0001","blue","10"\n'.repeat(300)}`, `${'"SKU0001","east","10"\n'.repeat(650)}@C 請把第二份表的欄名翻成日文`, "@C 兩份請分開回答"); // 要縮的那一題，問題寫在最後面
  assert.ok(csv.length === 3 && csv[0]!.includes("請解釋第一份表的欄名") && csv[1]!.includes("\n<cut/>\n") && csv[1]!.includes("@C 請把第二份表的欄名翻成日文</msg>"), String(csv.map((m) => m.length)));
});

test("ComSpec 是空的（有人清掉了）：.cmd 檔照樣用 cmd.exe 起", async () => {
  const was = process.env.ComSpec;
  process.env.ComSpec = " ";
  try {
    const p = start("codex.cmd", { args: [] }, {}, "pipe");
    assert.equal(p.spawnfile, "cmd.exe");
    await new Promise((r) => { p.on("error", r).on("close", r); });
  } finally {
    if (was === undefined) delete process.env.ComSpec;
    else process.env.ComSpec = was;
  }
});

test("邀請連結：附了給 AI 的席位就用那一席；格式有一處不對就不收", () => {
  const q = `v=4&ws=${WS.toUpperCase()}&seat=B&token=t%2Bk%2F1&relay=${encodeURIComponent("https://relay.example/team")}&k=${K}&hf=${HF}&room=${encodeURIComponent("討\u202e論")}`, page = "https://aiim.merkledigital.co/join";
  const human = parseInvite(`來聊：${page}?openExternalBrowser=1#${q} （三天內有效）`)!;
  assert.deepEqual({ ...human, relay: human.relay.href }, { ws: WS, seat: "B", token: "t+k/1", relay: "https://relay.example/team", secret: K, hostFP: "ab".repeat(32), forAI: false, owner: undefined, room: "討論", inviter: undefined });
  const ai = parseInvite(`${page}#${q}&ai=C&ait=t2&aik=${K2}`)!;
  assert.deepEqual([ai.seat, ai.token, ai.secret, ai.forAI, ai.owner], ["C", "t2", K2, true, "B"]);
  assert.equal(parseInvite(`aiim://join?${q}`)?.seat, "B");
  const bad = {
    "邀請頁不是官方的": `https://evil.example/join#${q}`, "主持人席": `${page}#${q.replace("seat=B", "seat=A")}`, "給 AI 的是主持人席": `${page}#${q}&ai=A&ait=t2&aik=${K2}`, "給 AI 的少一欄": `${page}#${q}&ai=C&ait=t2`, "給 AI 的那把密碼壞了": `${page}#${q}&ai=C&ait=t2&aik=x`, "說主持人席是給 AI 的": `${page}#${q.replace("seat=B", "seat=A")}&for=ai&ai=C&ait=t2&aik=${K2}`, "兩席同一把密碼": `${page}#${q}&ai=C&ait=t2&aik=${K}`,
    "重複": `${page}#${q}&seat=B`, "房號": `${page}#${q.replace(/ws=[^&]*/, "ws=../../x")}`, "沒有密碼": `${page}#${q.replace(/&k=[^&]*/, "")}`, "舊格式的指紋": `${page}#${q.replace(/hf=[^&]*/, `hf=${"ab".repeat(16)}`)}`, "不是本機的 http": `${page}#${q.replace("https%3A", "http%3A")}`,
  };
  for (const [why, link] of Object.entries(bad)) assert.equal(parseInvite(link), null, why);
  for (const x of ["v", "k", "hf", "token", "relay"]) assert.equal(parseInvite(`${page}#${q.replace(new RegExp(`(^|&)${x}=[^&]*`), "$1")}&ai=C&ait=t2&aik=${K2}`), null, `給 AI 的那一席齊全，真人那一席少了 ${x}`);
  for (const x of ["ftp://x", "https://u:p@x", "https://x?q=1", "http://192.0.2.1", "x"]) assert.equal(relayURL(x), null, x);
  assert.ok(isOldLink(`https://relay.example/join#ws=${WS}&seat=B&token=t&relay=x`));
  assert.ok(!isOldLink(`${page}#${q}`) && !isOldLink("https://example.com"));
});

test("一次性代碼：已知答案、打錯字、換掉內容", async () => {
  const { random, id, cases } = fixture("handoff.json") as { random: string; id: string; cases: { link: handoff.Params; params: handoff.Params; r: string; d: string; code: string }[] };
  for (const { link, params, r, d, code } of cases) {
    assert.deepEqual(handoff.forAgent(link), params);
    assert.equal(JSON.stringify(handoff.forAgent(link)), JSON.stringify(params), "鍵的順序也一樣");
    assert.deepEqual(await handoff.seal(params, Buffer.from(random, "hex")), { r, d });
    assert.equal(handoff.formatCode(id, r), code);
    assert.deepEqual(handoff.readCode(` ${code.toLowerCase().replaceAll("-", " ")}\n`), { id, r });
    assert.deepEqual(await handoff.open(d, r), params);
    assert.equal(await handoff.open(d, r.replace(/.$/, "Z")), null);
    assert.equal(await handoff.open(`${d.slice(0, 40)}\n${d.slice(40)}`, r), null, "base64 只收一種寫法");
    assert.equal(await handoff.open(`${d.slice(0, 60)}${d[60] === "A" ? "B" : "A"}${d.slice(61)}`, r), null);
  }
  const inv = readParams(cases[0]!.params)!;
  assert.deepEqual([inv.seat, inv.owner, inv.forAI, inv.room, inv.inviter], ["C", "B", true, "讀書會", "阿翔"]);
  for (const owner of ["C", "x"]) assert.equal(readParams({ ...cases[0]!.params, owner })!.owner, undefined, `owner=${owner}：只拿來寫名片，寫錯就當沒寫，照樣進得去`);
  const fresh = await handoff.seal(cases[0]!.params), again = await handoff.seal(cases[0]!.params);
  assert.ok(fresh.r !== again.r && fresh.d !== again.d);
  assert.deepEqual(handoff.readCode("A7K2M-9QXB3-AHRZ6-DMV29-GQY5C-KT18F-PX4BL"), handoff.readCode("A7K2M-9QXB3-AHRZ6-DMV29-GQY5C-KT18F-PX4B1"), "L 抄成 1");
  for (const x of ["", "A7K2M-9QXB3", `B${cases[0]!.code.slice(1)}`, `${cases[0]!.code}0`, cases[0]!.code.replace("K", "U")]) assert.equal(handoff.readCode(x), null, x);
});

test("升級被擋：只有伺服器自己標的才算終局", () => {
  const h = (o: Record<string, string>) => (n: string) => o[n];
  assert.equal(terminalReason(403, h({ "x-aiim-ended": "revoked:member_removed" })), "revoked:member_removed");
  assert.equal(terminalReason(403, h({ "x-aiim-ended": "revoked:<b>" })), "revoked:workspace_revoked");
  assert.equal(terminalReason(401, h({ "x-aiim-token": "Superseded" })), "token_superseded");
  assert.equal(terminalReason(401, h({ "x-aiim-token": "used" })), "link_used");
  assert.equal(terminalReason(426, h({ "x-aiim-min-client": "2" })), "client_too_old");
  assert.equal(terminalReason(404, h({ "x-aiim-ended": "workspace_not_found" })), "workspace_not_found");
  for (const s of [401, 403, 404, 426, 500, 503]) assert.equal(terminalReason(s, h({})), undefined);
});

test("退避：2、4、8、16、30 秒，加減四分之一", () => {
  assert.deepEqual([1, 2, 3, 4, 5, 9].map((n) => backoff(n, 0.5)), [2, 4, 8, 16, 30, 30]);
  assert.deepEqual([backoff(1, 0), backoff(1, 1), backoff(9, 1)], [1.5, 2.5, 30]);
});

test("機密檔：0600、原子寫入，別人讀得到的不採用", { skip: isWindows }, () => {
  const f = path.join(tmp(), "a", "token");
  writePrivate(f, "x");
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(f)).mode & 0o777, 0o700);
  assert.equal(readPrivate(f)?.toString(), "x");
  fs.chmodSync(f, 0o644);
  assert.throws(() => readPrivate(f), InsecureFile);
  fs.symlinkSync(f, `${f}.link`);
  assert.throws(() => readPrivate(`${f}.link`), InsecureFile);
  assert.equal(readPrivate(`${f}.none`), null);
});

test("資料夾：環境變數優先，其他照平台習慣", () => {
  assert.equal(dataDir({ AIIM_DATA_DIR: path.resolve("/x/y") }), path.resolve("/x/y"));
  assert.match(dataDir({}, "darwin"), /Application Support.AIIM$/);
  assert.match(dataDir({ LOCALAPPDATA: "L" }, "win32"), /^L.AIIM$/);
  assert.match(dataDir({ XDG_DATA_HOME: "/d" }, "linux"), /^.d.aiim$/);
});

test("一席只准一個程序", async () => {
  const dir = tmp(), first = await acquireSeatLock(dir);
  assert.ok(first);
  assert.equal(await acquireSeatLock(dir), null);
  first.release();
  const again = await acquireSeatLock(dir);
  assert.ok(again);
  again.release();
});

test("席位私鑰：弄丟了不默默換一把", () => {
  const s = new SeatStore(tmp()), { state } = s.load(), key = s.identity(state);
  s.save({ ...state, seatIdentity: true });
  assert.equal(s.identity(state).fingerprint, key.fingerprint);
  assert.equal(fs.statSync(s.file("identity.v4")).size, 80);
  fs.rmSync(s.file("identity.v4"));
  assert.throws(() => s.identity(s.load().state), /私鑰遺失/);
  fs.writeFileSync(s.file("state.json"), "{壞的");
  assert.ok(s.load().warning);
});

test("命令列：打錯的旗標、主持人席、格式不對的指紋與密碼都拒絕", () => {
  const go = (...a: string[]) => () => parseSeat([WS, "C", "-", "--relay", "https://r", ...a], { AIIM_WS_TOKEN: "t", AIIM_DATA_DIR: tmp() }, { value: [], bool: [] }, { ack: "auto", deliversForMe: false }, "0", quiet).seat;
  assert.throws(go("--relya", "x"), /不認得/);
  assert.throws(go("--expect-host-fp", "ab".repeat(16)), /舊版的格式/);
  assert.throws(go("--expect-host-fp", "x"), /64/);
  assert.throws(go("--invite-key", "x"), /43/);
  assert.throws(go("--max-trigger-age", "0"), /整數/);
  assert.throws(go("--room-config", "/none"), /讀不了/);
  const ok = go("--on-device", "--kind", "human", "--invite-key", K, "--expect-host-fp", "ab".repeat(32))();
  assert.deepEqual([ok.card.offDevice, ok.invite, ok.expectHostFP], [false, Buffer.alloc(32, 1), "ab".repeat(32)]);
  const bare = (...a: string[]) => () => parseSeat(a, { AIIM_WS_TOKEN: "t" }, { value: [], bool: [] }, { ack: "auto", deliversForMe: false }, "0", quiet);
  assert.throws(bare(WS, "A", "-", "--relay", "https://r"), /主持人席/);
  assert.throws(bare(WS, "C", "-"), /伺服器網址/);
  assert.throws(bare(WS, "c", "-", "--relay", "https://r"), /大寫/);
  assert.throws(bare("../x", "C", "-", "--relay", "https://r"), /房間的編號/);
  assert.equal(parseSeat([WS.toUpperCase(), "C", "-", "--relay", "https://r"], { AIIM_WS_TOKEN: "t", AIIM_DATA_DIR: tmp() }, { value: [], bool: [] }, { ack: "auto", deliversForMe: false }, "0", quiet).seat.ws, WS, "房號一律小寫：協定只認這一種");
});

test("房間設定檔：App 寫的那一種讀得懂；命令列另外指定主人席，設定檔裡的主人指紋就不算", () => {
  const dir = tmp(), file = path.join(dir, "room.json"), token = path.join(dir, "token"), fp = "cd".repeat(32);
  writePrivate(token, "tok\n");
  writePrivate(file, JSON.stringify({ v: 1, workspaceId: WS, seat: "C", relay: "https://r.example", tokenFile: token, stateDir: dir, expectHostFP: "ab".repeat(32), inviteKey: K, ownerSeat: "B", expectOwnerFP: fp, knownPeople: ["A", "x"], joinedAfter: 12, title: "房", name: "小明", trigger: "auto", card: { kind: "model", vendor: "xai" }, 沒看過的: 1 }));
  const read = (...a: string[]) => parseSeat(["--room-config", file, ...a], {}, { value: [], bool: [] }, { ack: "auto", deliversForMe: false }, "0", quiet).seat, s = read();
  assert.deepEqual([s.token, s.expectHostFP, s.invite?.length, s.ownerSeat, s.expectOwnerFP, s.knownPeople, s.joinedAfter, s.roomTitle, s.name, s.mode, s.card.kind], ["tok", "ab".repeat(32), 32, "B", fp, ["A"], 12, "房", "小明", "auto", "model"]);
  assert.equal(read("--owner-seat", "D").expectOwnerFP, undefined);
});

test("設定檔後來改了：讀得到新的主持人、主人；命令列另外指定主持人的就不看", () => {
  const dir = tmp(), file = path.join(dir, "room.json"), env = { AIIM_DATA_DIR: dir }, [one, two] = ["ab".repeat(32), "cd".repeat(32)];
  const write = (more: object): void => writePrivate(file, JSON.stringify({ workspaceId: WS, seat: "C", relay: "https://relay.example", ownerSeat: "B", ...more })), parse = (...a: string[]) => parseSeat([...a, "--room-config", file], { ...env, AIIM_WS_TOKEN: "t" }, { value: [], bool: [] }, { ack: "auto", deliversForMe: false }, "0", quiet).seat;
  write({ expectHostFP: one });
  const { reread } = parse();
  assert.deepEqual(reread!(), { host: one, owner: undefined });
  write({ expectHostFP: two, expectOwnerFP: one });
  assert.deepEqual(reread!(), { host: two, owner: one });
  write({ expectHostFP: "短", ownerSeat: "D", expectOwnerFP: one });
  assert.deepEqual(reread!(), { host: undefined, owner: undefined }, "主人席換了：那個指紋說的是別人");
  fs.writeFileSync(file, "寫到一半");
  assert.deepEqual(reread!(), {});
  write({ expectHostFP: one });
  assert.equal(parse("--expect-host-fp", two).reread, undefined);
});

const PROMPTS = new URL("../../../integrations/prompts/", import.meta.url), alone = !fs.existsSync(PROMPTS) && "只有這個資料夾、沒有整個 repo";
test("每個錯誤碼回給 AI 的那一句，跟 mcp-instructions.md 的表一樣：表裡的這裡都有，這裡的表裡也都有", { skip: alone }, () => {
  const table = [...fs.readFileSync(new URL("mcp-instructions.md", PROMPTS), "utf8").matchAll(/^\| `([a-z0-9_]+)` \| (不知道送到了沒有)?.*\| `([^`]+)` \|$/gm)].map(([, code, unsure, text]) => [unsure ?? code, text]);
  assert.deepEqual(Object.fromEntries(table), { ...WHAT_TO_DO, send_failed: whatToDo("沒有這種"), 不知道送到了沒有: UNSURE });
});
test("給 AI 看的字跟 integrations/prompts 的定稿一樣", { skip: alone }, async () => {
  const { render } = (await import(new URL("../scripts/gen-prompts.mjs", import.meta.url).href)) as { render: () => string };
  assert.equal(fs.readFileSync(new URL("../src/doors/prompts.ts", import.meta.url), "utf8"), render(), "改了定稿要重跑 npm run prompts");
});
