// 規格第 16 章的測試向量（bench/vectors.ts 產生）：Swift 做的、這個程式做的各一份，兩份都要驗得過。Swift 那邊也驗同樣兩份：Tests/AIIMTests/RoomVectors2026_12_26Tests.swift
import assert from "node:assert/strict";
import { createCipheriv, createHash, createHmac, hkdfSync } from "node:crypto";
import fs from "node:fs";
import { test } from "node:test";
import { parseStrict } from "../src/crypto/strict-json.ts";
import * as s1 from "../src/crypto/suite1.ts";
import * as handoff from "../src/net/handoff.ts";
import { parseInvite } from "../src/net/invite.ts";
import { decodeBody, type Body } from "../src/room/body.ts";
import { RoomKeys, type Adoption, type Opening } from "../src/room/keys.ts";
import * as o from "../src/room/objects.ts";
import { safetyCode } from "../src/seat/safety-code.ts";
import { setOwn } from "./parity.ts";

type Row = Record<string, any>;
const hx = (s: string): Buffer => Buffer.from(s, "hex"), hex = (b: Uint8Array | undefined): string | undefined => b && Buffer.from(b).toString("hex");
/** GitHub 上公開的那一份放在旁邊；整個 app 的 repo 放在 Tests，Swift 也用它 */
const dir = new URL(fs.existsSync(new URL("vectors", import.meta.url)) ? "vectors/" : "../../../Tests/vectors/", import.meta.url);

for (const file of ["protocol-v4.json", "protocol-v4-node.json"]) test(`規格的測試向量：${file}`, async () => {
  const v = JSON.parse(fs.readFileSync(new URL(file, dir), "utf8")) as Record<string, Row[]> & { ws: string; identities: Record<string, Row> }, ws = v.ws, fpOf = (who: string): string => v.identities[who]!.fp;
  const named = (list: Row[], name: string): Row => { const x = list.find((e) => e.name === name); assert.ok(x, `沒有 ${name}`); return x; };
  /** 每一條都照 read 判。got：ok、no、update */
  const each = (what: string, got: (e: Row) => string): void => {
    const label = (e: Row): string => e.name ?? e.why ?? e.json ?? e.hex ?? e.b64 ?? e.link;
    assert.ok(v[what]!.length > 0, `${what} 是空的`);
    assert.deepEqual(v[what]!.map((e) => [label(e), got(e)]), v[what]!.map((e) => [label(e), e.read]), what);
  };
  const good = (what: string): Row[] => v[what]!.filter((e) => e.read === "ok");
  const gcm = (key: Buffer, nonce: Buffer, aad: Buffer, plain: Buffer): Buffer => { const c = createCipheriv("aes-256-gcm", key, nonce).setAAD(aad); return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]); };

  for (const [who, p] of Object.entries(v.identities)) assert.deepEqual([new s1.IdentityKey(hx(p.private)).fingerprint, safetyCode(p.fp).replaceAll("\ufe0f", "").split(/ +/)], [p.fp, p.safety_code], who);
  each("strict_json", (e) => (parseStrict(e.hex === undefined ? Buffer.from(e.json) : hx(e.hex)) === undefined ? "no" : "ok"));
  each("base64", (e) => (s1.strictB64(e.b64) ? "ok" : "no"));

  // ── 簽過的物件 ──
  const wire = (list: Row[], e: Row): o.Wire => {
    const base = e.like === undefined ? {} : named(list, e.like), s = (e.s ?? base.s) as string;
    return { p: e.p ?? base.p, s: e.ecdsa === undefined ? s : Buffer.concat([Buffer.from(s, "base64").subarray(0, 4627), hx(e.ecdsa)]).toString("base64") };
  };
  const verdict = (x: unknown): string => (x === "invalid" || x === undefined ? "no" : x === "newer" ? "update" : "ok");
  const record = (e: Row): o.SeatRecord => o.readRecord(wire(v.seats!, e), ws) as o.SeatRecord, commit = (e: Row): o.Commit => o.readCommit(wire(v.commits!, e), ws) as o.Commit;
  each("seats", (e) => verdict(record(e)));
  each("commits", (e) => verdict(commit(e)));
  each("revocations", (e) => (o.readRevoke(wire(v.revocations!, e)) === e.fp ? "ok" : "no"));
  for (const e of v.seats!.filter((x) => x.name)) {
    const r = record(e), join = e.k && s1.joinProof(hx(e.k), ws, r.seat, r.signer).toString("base64");
    assert.deepEqual([r.id, r.signer, hex(r.kem), hex(r.messageKey), (JSON.parse(Buffer.from(e.p, "base64").toString()) as Row).join], [e.h, fpOf(e.by), hex(new s1.KemKey(hx(e.kem_private)).publicKey), hex(new s1.MessageKey(hx(e.msg_private)).publicKey), join], e.name);
  }
  for (const e of v.commits!.filter((x) => x.name)) {
    const c = commit(e);
    assert.deepEqual([c.id, c.signer, c.kid], [e.h, fpOf(e.by), e.group_key ? s1.kid(ws, c.epoch, hx(e.group_key)) : ""], e.name);
  }

  // ── 信封 ──
  const kemOf = (name: string): s1.KemKey => new s1.KemKey(hx(named(v.seats!, name).kem_private));
  const opened = (e: Row): Map<number, Buffer> | undefined => o.openBox(e.x, record(named(v.seats!, e.to)).seat, kemOf(e.to), commit(named(v.commits!, e.commit)));
  each("boxes", (e) => (opened(e) ? "ok" : "no"));
  for (const e of good("boxes")) { // random 不驗：Node 沒有指定封裝亂數的介面，Swift 那邊有驗
    const c = commit(named(v.commits!, e.commit)), kem = kemOf(e.to), box = Buffer.from(e.x, "base64"), shared = kem.decapsulate(box.subarray(0, s1.KEM_LENGTH))!;
    assert.equal(hex(s1.boxInfo(ws, c.epoch, record(named(v.seats!, e.to)).seat, kem.publicKey, hx(c.id))), e.info, e.name);
    assert.deepEqual([shared, ...s1.hpkeKeys(shared, hx(e.info)), kem.open(box, hx(e.info))].map(hex), [e.shared_secret, e.key, e.base_nonce, e.plain], e.name);
    const kids = new Map(v.commits!.filter((x) => /^\d$/.test(x.name)).map((x) => [commit(x).epoch, commit(x).kid]));
    assert.deepEqual(Object.fromEntries([...opened(e)!].filter(([n, k]) => s1.kid(ws, n, k) === kids.get(n)).map(([n, k]) => [n, hex(k)])), e.keys, e.name);
  }

  // ── 訊息 ──
  const placeOf = (e: Row): o.Place => { const c = named(v.commits!, e.commit), read = commit(c); return o.place(ws, read.epoch, e.from, hx(read.id), hx(c.group_key)); };
  const open = (e: Row): o.Message | undefined => {
    const env = o.readEnvelope(e.payload), m = env && env.epoch === placeOf(e).epoch ? o.openMessage(env.box, placeOf(e)) : undefined, r = record(named(v.seats!, e.record));
    return m && m.record === r.id && r.seat === e.from && s1.verifyMessage(r.messageKey, m.signed, m.signature) ? m : undefined;
  };
  each("messages", (e) => (open(e) ? "ok" : "no"));
  for (const e of good("messages")) {
    const at = placeOf(e), m = open(e)!, box = o.readEnvelope(e.payload)!.box, keys = Buffer.from(hkdfSync("sha384", hx(e.sender_key), hx(e.salt), Buffer.concat([s1.tag("msg-key"), hx(e.header)]), 64));
    assert.deepEqual([m.mid, m.body.toString(), m.n, m.at, m.prev], [e.mid, e.M, e.n, e.ts, e.prev], e.name);
    assert.deepEqual([at.header, at.sender, m.signed, m.signature, s1.openInner(box, at.sender, at.header), box.subarray(0, 32), keys.subarray(0, 32), keys.subarray(32), box.subarray(32, 64)].map(hex), [e.header, e.sender_key, e.signed, e.sig, e.inner, e.salt, e.key, e.commitment, e.commitment], e.name);
    assert.equal(hex(s1.sealInner(hx(e.inner), at.sender, at.header, hx(e.random))), hex(box), `${e.name}：照同樣的亂數再封一次`);
  }
  for (const [n, inner] of [[75, 256], [76, 256], [77, 384]]) assert.deepEqual([Buffer.byteLength(named(v.messages!, `M ${n}`).M), named(v.messages!, `M ${n}`).inner.length / 2], [n, inner]);
  each("envelopes", (e) => (o.readEnvelope(e.payload) ? "ok" : "no"));
  each("bodies", (e) => { const b = decodeBody(Buffer.from(e.M)); return b === "newer" ? "update" : b ? "ok" : "no"; });
  assert.ok(v.bodies!.some((e) => e.agreed));
  for (const e of good("bodies")) assert.deepEqual((decodeBody(Buffer.from(e.M)) as Body).aiFor?.map((g) => g.seat), e.agreed, e.why);
  each("webhooks", (e) => (`sha256=${createHmac("sha256", e.secret).update(`${e.timestamp}.${e.body}`).digest("hex")}` === e.signature ? "ok" : "no"));

  // ── 邀請、附件、一次性代碼 ──
  each("links", (e) => (parseInvite(e.link) ? "ok" : "no"));
  // 這個程式是給 AI 用的：連結附了給 AI 的席位就用那一席。真人的那一席，把 AI 的三個拿掉再讀一次
  for (const e of good("links")) for (const [link, want] of [[e.link, e.agent ?? e], [e.link.replace(/&(ai|ait|aik)=[^&]*/g, ""), e]] as const) {
    const i = parseInvite(link)!;
    assert.deepEqual([i.ws, i.seat, i.token, i.relay.href.replace(/\/$/, ""), hex(Buffer.from(i.secret, "base64url")), i.hostFP], [e.ws, want.seat, want.token, e.relay, want.k, e.fp]);
  }
  for (const e of v.tokens!) assert.equal(createHash("sha256").update(e.token).digest("hex"), e.h);
  each("files", (e) => { const b = decodeBody(Buffer.from(JSON.stringify({ text: "", att: e.att }))); return b && b !== "newer" && b.att ? "ok" : "no"; }); // 這個程式不收發附件，只看得懂寫法；加密照規格另外算
  for (const e of v.files!) assert.deepEqual([hex(gcm(Buffer.from(e.att.key, "base64"), Buffer.alloc(12), s1.tag("file"), hx(e.file))), hex(s1.hash32(hx(e.uploaded))), hx(e.file).length], [e.uploaded, e.att.hash, e.att.size]);
  assert.ok(v.tokens!.length > 0 && good("handoffs").length > 0 && good("handoffs").length === v.handoffs!.length);
  for (const e of v.handoffs!) {
    const key = Buffer.from(hkdfSync("sha384", e.r, "AIIM-v4/handoff", "", 32)); // 平常用 WebCrypto，拿不到鑰匙本身
    assert.deepEqual([await handoff.open(e.d, e.r), handoff.formatCode(e.id, e.r), handoff.readCode(e.code), hex(key), Buffer.concat([hx(e.nonce), gcm(key, hx(e.nonce), Buffer.alloc(0), Buffer.from(e.content))]).toString("base64")], [JSON.parse(e.content), e.code, { id: e.id, r: e.r }, e.key, e.d]);
  }

  // ── 一席從頭到尾 ──
  const said = (x: Adoption | Opening): string => (x.is === "adopted" || x.is === "known" || x.is === "ended" || x.is === "message" ? "ok" : x.is.startsWith("wait") ? "hold" : "no");
  assert.ok(v.stories!.length === 5 && v.stories!.some((x) => x.steps.some((s: Row) => s.now)));
  for (const story of v.stories!) {
    const own = named(v.seats!, story.own), revoked = new Set<string>(), k = new RoomKeys(ws, story.seat, { revoked: (fp) => revoked.has(fp) });
    k.joined(fpOf(story.hf), undefined);
    setOwn(k, { wire: wire(v.seats!, own), kem: hx(own.kem_private).toString("base64"), message: hx(own.msg_private).toString("base64") }, record(own).at);
    let received = 0;
    for (const [i, step] of (story.steps as Row[]).entries()) {
      const at = `${story.name}，第 ${i + 1} 步：${step.why ?? JSON.stringify(step)}`;
      if (step.fetched) assert.ok(k.learn(record(named(v.seats!, step.fetched))), at);
      else if (step.revoked) revoked.add(o.readRevoke(wire(v.revocations!, named(v.revocations!, step.revoked)))!);
      else if (step.commit) {
        const c = commit(named(v.commits!, step.commit)), a = k.adopt(c, step.seq, received, step.x ? { [own.h]: named(v.boxes!, step.x).x } : {}, c.at);
        assert.deepEqual([said(a), a.is === "ended", a.is === "adopted" && a.gap, k.epoch], [step.read, step.ends ?? false, step.gap ?? false, step.now ?? k.epoch], at);
      } else {
        const x = k.open(named(v.messages!, step.message).payload, step.seq, step.from);
        assert.deepEqual([said(x), x.is === "message" && x.gap], [step.read, step.gap ?? false], at);
        received = Math.max(received, step.seq);
      }
    }
  }
});
