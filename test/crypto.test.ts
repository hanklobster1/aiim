// 第 1 號套件與嚴格的 JSON。官方答案（NIST ACVP、HPKE-PQ 與混合封裝草案的附錄、RFC 10073）用 App 那一份：fixtures/pq-known-answers.json。
import assert from "node:assert/strict";
import * as c from "node:crypto";
import fs from "node:fs";
import { test } from "node:test";
import { parseStrict } from "../src/crypto/strict-json.ts";
import * as s1 from "../src/crypto/suite1.ts";
import { safetyCode } from "../src/seat/safety-code.ts";

type Row = Record<string, string> & { testPassed?: boolean };
const official = JSON.parse(fs.readFileSync(new URL("./fixtures/pq-known-answers.json", import.meta.url), "utf8")) as Record<string, Row[]> & { hybrid: Row; hpke: { base: Row }; composite: Row };
const hx = (s: string | undefined): Buffer => Buffer.from(s ?? "", "hex"), text = (s: string): Uint8Array => Buffer.from(s);

test("嚴格的 JSON：每一種語言讀起來不一樣的寫法，整份不收", () => {
  const good = (s: string): unknown => JSON.parse(JSON.stringify(parseStrict(text(s)) ?? "壞"));
  assert.deepEqual(good(' {"t":"seat","v":4,"list":[1,2],"on":true,"none":null,"in":{"a":"\\uD83D\\uDE00\\/é"}} \n'), { t: "seat", v: 4, list: [1, 2], on: true, none: null, in: { a: "😀/é" } });
  assert.equal(parseStrict(text("[".repeat(16) + "]".repeat(16))) !== undefined, true);
  const bad = ['{"a":1,"a":2}', '{"a":1,"\\u0061":2}', '{"é":1}', '{"":1}', `{"${"k".repeat(65)}":1}`, '{"n":1.0}', '{"n":1e2}', '{"n":-0}', '{"n":01}', '{"n":9007199254740992}', '{"s":"\\ud800"}', '{"s":"\\udc00\\ud800"}', '{"s":"a\nb"}',
    "\ufeff{}", "", "{}x", "{}{}", '{"a"}', '{"a":1,}', "[1,]", "[1 2]", "{a:1}", "tru", "\u00a0{}", "[".repeat(17) + "]".repeat(17), "[".repeat(200_000)];
  assert.deepEqual(bad.filter((s) => parseStrict(text(s)) !== undefined), []);
  assert.deepEqual([[0xff], [0xed, 0xa0, 0x80], [0xc0, 0xaf]].filter((b) => parseStrict(Buffer.concat([text('"'), Buffer.from(b), text('"')])) !== undefined), []);
  assert.deepEqual(Object.keys(parseStrict(text('{"__proto__":1}')) as object), ["__proto__"]); // 一般的鍵，不會改到原型
});

test("Node 內建的 ML-KEM-1024、ML-DSA-87 跟 NIST 的答案一樣", () => {
  const seeded = (seed: Buffer, type: "ml-kem-1024" | "ml-dsa-87"): Buffer => c.createPublicKey(c.createPrivateKey({ key: seed, format: "raw-seed", asymmetricKeyType: type })).export({ format: "raw-public" });
  for (const r of official.mlkemKeyGen!) assert.ok(seeded(Buffer.concat([hx(r.d), hx(r.z)]), "ml-kem-1024").equals(hx(r.ek)));
  for (const r of official.mldsaKeyGen!) assert.ok(seeded(hx(r.seed), "ml-dsa-87").equals(hx(r.pk)));
  for (const r of official.mlkemDecaps!) { // 含密文被改過的：回一把沒有用的假秘密，不報錯
    const key = c.createPrivateKey({ key: Buffer.concat([hx("30820c78020100300b060960864801650304040304820c6404820c60"), hx(r.dk)]), format: "der", type: "pkcs8" });
    assert.ok(c.decapsulate(key, hx(r.c)).equals(hx(r.k)));
  }
  for (const r of official.mldsaVerify!) {
    const key = c.createPublicKey({ key: hx(r.pk), format: "raw-public", asymmetricKeyType: "ml-dsa-87" });
    assert.equal(c.verify(null, hx(r.message), { key, context: hx(r.context) }, hx(r.signature)), r.testPassed);
  }
});

test("MLKEM1024-P384、HPKE、組合簽章對草案與 RFC 的例子", () => {
  const { hybrid: h, composite: k } = official, { base } = official.hpke, b64 = (s: string): Buffer => Buffer.from(s, "base64");
  const key = new s1.KemKey(hx(h.seed));
  assert.ok(key.publicKey.equals(hx(h.encapsulation_key)));
  assert.ok(key.decapsulate(hx(h.ciphertext))!.equals(hx(h.shared_secret)));
  const off = hx(h.ciphertext);
  off[1600]! ^= 1;
  assert.equal(key.decapsulate(off), undefined, "密文裡那個 P-384 點不在曲線上");
  const shared = new s1.KemKey(hx(base.skRm)).decapsulate(hx(base.enc))!;
  assert.deepEqual(s1.hpkeKeys(shared, hx(base.info)).map((b) => b.toString("hex")), [base.key, base.base_nonce]);
  for (const r of official.mlkemKeyCheck!) assert.equal(s1.isKemKey(Buffer.concat([hx(r.ek), key.publicKey.subarray(1568)])), r.testPassed, "不合格的 ML-KEM 公鑰認得出來");
  const pk = b64(k.pk!), m = b64(k.m!), ctx = b64(k.ctx!).toString("latin1"), sig = b64(k.s!);
  assert.ok(s1.verifyIdentity(pk, m, "", sig) && s1.verifyIdentity(pk, m, ctx, b64(k.sWithContext!)));
  assert.ok(!s1.verifyIdentity(pk, m, ctx, sig), "換個用途就驗不過");
  for (const at of [10, sig.length - 1]) { const half = Buffer.from(sig); half[at]! ^= 1; assert.ok(!s1.verifyIdentity(pk, m, "", half), "兩半都要對"); }
  const mk = new s1.MessageKey(), order = BigInt("0xffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973");
  for (let i = 0; i < 40; i++) {
    const s = mk.sign(Buffer.of(i)), high = Buffer.from((order - BigInt(`0x${s.toString("hex", 48)}`)).toString(16).padStart(96, "0"), "hex");
    assert.ok(s1.verifyMessage(mk.publicKey, Buffer.of(i), s) && !s1.verifyMessage(mk.publicKey, Buffer.of(i), Buffer.concat([s.subarray(0, 48), high])), "s 只收低半");
  }
});

test("安全碼：跟規格的表一樣", () => {
  const table = "1F436 1F431 1F42D 1F430 1F98A 1F43B 1F43C 1F428 1F42F 1F981 1F42E 1F437 1F438 1F435 1F414 1F427 1F986 1F985 1F989 1F987 1F43A 1F417 1F434 1F984 1F41D 1F41B 1F98B 1F422 1F419 1F991 1F980 1F421 1F34E 1F34A 1F34B 1F349 1F347 1F353 1F351 1F95D 1F345 1F951 1F33D 1F955 1F344 1F330 1F35E 1F9C0 2615 1F375 1F37A 26BD 1F3C0 1F3B8 1F3B9 1F3A8 1F697 2708 1F680 2693 1F511 1F4A1 1F4CE 23F0";
  const spec = table.split(" ").map((h) => String.fromCodePoint(parseInt(h, 16))), bare = (s: string): string => s.replace(/[\ufe0f ]/g, "");
  spec.forEach((want, i) => assert.ok(bare(safetyCode((BigInt(i) << 122n).toString(16).padStart(32, "0") + "0".repeat(32))).startsWith(want), String(i)));
  const fp = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, "0")).join(""), index = [0, 0, 4, 2, 0, 48, 16, 5, 1, 32, 28, 8, 2, 16, 40, 11, 3, 0, 52, 14, 3, 48];
  assert.equal(bare(safetyCode(fp)), index.map((i) => spec[i]).join(""));
});
