// 協定 v4 第 1 號套件（第 2、6、7 章）：封群鑰、身分簽章、訊息簽章、訊息加密。
//
// 只用 node:crypto，不帶別的加密程式庫：ML-KEM、ML-DSA 是 OpenSSL 3.5 的，raw 格式的鑰匙要 Node 24.15 以上。
import * as c from "node:crypto";

export const SUITE = 1;
type Bytes = Uint8Array;

// ── 位元組（第 1 章）──
const cat = (...parts: (Bytes | string)[]): Buffer => Buffer.concat(parts.map((p) => (typeof p === "string" ? Buffer.from(p) : p)));
export const u16 = (n: number): Buffer => Buffer.of(n >> 8, n & 255);
export const u32 = (n: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
export const u64 = (n: number): Buffer => cat(u32(Math.floor(n / 2 ** 32)), u32(n >>> 0));
export const lp16 = (x: Bytes | string): Buffer => cat(u16(Buffer.byteLength(x)), x);
export const tag = (use: string): Buffer => lp16(`AIIM-v4/${use}`);
export const hash = (...parts: Bytes[]): Buffer => c.createHash("sha384").update(cat(...parts)).digest();
export const hash32 = (...parts: Bytes[]): Buffer => hash(...parts).subarray(0, 32);
const hmac = (key: Bytes, ...parts: (Bytes | string)[]): Buffer => c.createHmac("sha384", key).update(cat(...parts)).digest();
const hkdf = (key: Bytes, salt: Bytes | string, info: Bytes, n: number): Buffer => Buffer.from(c.hkdfSync("sha384", key, salt, info, n));

/** 只收一種寫法：標準字母表、該有的 = 都有、尾端多出來的位元是 0 */
export function strictB64(s: unknown, length?: number): Buffer | undefined {
  if (typeof s !== "string") return undefined;
  const b = Buffer.from(s, "base64");
  return b.toString("base64") === s && (length === undefined || b.length === length) ? b : undefined;
}

// ── AES-256-GCM：輸出是 密文 ‖ 驗證碼(16) ──
function gcmSeal(key: Bytes, nonce: Bytes, aad: Bytes, plain: Bytes): Buffer {
  const e = c.createCipheriv("aes-256-gcm", key, nonce).setAAD(aad);
  return cat(e.update(plain), e.final(), e.getAuthTag());
}
function gcmOpen(key: Bytes, nonce: Bytes, aad: Bytes, box: Bytes): Buffer | undefined {
  if (box.length < 16) return undefined;
  const d = c.createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: 16 }).setAAD(aad).setAuthTag(box.subarray(-16));
  try {
    return cat(d.update(box.subarray(0, -16)), d.final());
  } catch {
    return undefined;
  }
}
const ZERO_NONCE = Buffer.alloc(12);

// ── P-384 ──
const ORDER = BigInt("0xffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973");
const EC = { asymmetricKeyType: "ec", namedCurve: "P-384" } as const;
const ecPrivate = (scalar: Bytes): c.KeyObject => c.createPrivateKey({ key: Buffer.from(scalar), format: "raw-private", ...EC });
/** 97 bytes 的未壓縮點，而且在曲線上；不是就丟錯 */
function ecPublic(point: Bytes): c.KeyObject {
  if (point.length !== 97 || point[0] !== 4) throw new RangeError("P-384 公鑰");
  return c.createPublicKey({ key: Buffer.from(point), format: "raw-public", ...EC });
}
const rawPublic = (key: c.KeyObject): Buffer => (key.type === "public" ? key : c.createPublicKey(key)).export({ format: "raw-public" });
const scalarOf = (key: c.KeyObject): Buffer => key.export({ format: "raw-private" });
const attempt = <T>(f: () => T): T | undefined => {
  try {
    return f();
  } catch {
    return undefined; // 不是合格的鑰匙
  }
};

/** 別人的席位資料裡的訊息公鑰合不合格 */
export const isMessageKey = (point: Bytes): boolean => attempt(() => ecPublic(point)) !== undefined;

// ── 封群鑰：HPKE base 模式，MLKEM1024-P384（0x0051）、HKDF-SHA384、AES-256-GCM ──
const PQ_LENGTH = 1568;
export const KEM_LENGTH = PQ_LENGTH + 97;
const HPKE = cat("HPKE-v1", "HPKE", u16(0x51), u16(2), u16(2));
const kemPublic = (key: Bytes): c.KeyObject => c.createPublicKey({ key: Buffer.from(key), format: "raw-public", asymmetricKeyType: "ml-kem-1024" });
export const isKemKey = (k: Bytes): boolean => k.length === KEM_LENGTH && attempt(() => [kemPublic(k.subarray(0, PQ_LENGTH)), ecPublic(k.subarray(PQ_LENGTH))]) !== undefined;

const extract = (salt: Bytes, label: string, ikm: Bytes): Buffer => hmac(salt, HPKE, label, ikm);
const expand = (prk: Bytes, label: string, info: Bytes, n: number): Buffer => hmac(prk, u16(n), HPKE, label, info, Buffer.of(1)).subarray(0, n);
export function hpkeKeys(shared: Bytes, info: Bytes): [key: Buffer, nonce: Buffer] {
  const none = Buffer.alloc(0), context = cat(Buffer.of(0), extract(none, "psk_id_hash", none), extract(none, "info_hash", info)), secret = extract(shared, "secret", none);
  return [expand(secret, "key", context, 32), expand(secret, "base_nonce", context, 12)];
}
const combine = (pq: Bytes, ec: Bytes, ecCipher: Bytes, ecKey: Bytes): Buffer => c.createHash("sha3-256").update(cat(pq, ec, ecCipher, ecKey, "MLKEM1024-P384")).digest();

/** 開信封的私鑰。只存 32 bytes 的種子 */
export class KemKey {
  readonly seed: Bytes;
  readonly publicKey: Buffer;
  readonly #pq: c.KeyObject;
  readonly #ec: c.KeyObject;
  constructor(seed: Bytes = c.randomBytes(32)) {
    if (seed.length !== 32) throw new RangeError("KEM 種子");
    this.seed = seed;
    const x = c.createHash("shake256", { outputLength: 112 }).update(seed).digest();
    this.#pq = c.createPrivateKey({ key: x.subarray(0, 64), format: "raw-seed", asymmetricKeyType: "ml-kem-1024" });
    this.#ec = ecPrivate(x.subarray(64)); // 不在 1…階數−1 之間（機率 2^-190）就丟錯，草案也是這樣
    this.publicKey = cat(rawPublic(this.#pq), rawPublic(this.#ec));
  }
  /** 點不在曲線上、長度不對＝沒有 */
  decapsulate(enc: Bytes): Buffer | undefined {
    const ec = enc.subarray(PQ_LENGTH);
    return attempt(() => combine(c.decapsulate(this.#pq, enc.subarray(0, PQ_LENGTH)), c.diffieHellman({ privateKey: this.#ec, publicKey: ecPublic(ec) }), ec, this.publicKey.subarray(PQ_LENGTH)));
  }
  /** box＝enc ‖ 密文，aad 空 */
  open(box: Bytes, info: Bytes): Buffer | undefined {
    const shared = this.decapsulate(box.subarray(0, KEM_LENGTH));
    return shared && gcmOpen(...hpkeKeys(shared, info), Buffer.alloc(0), box.subarray(KEM_LENGTH));
  }
}
/** 成員用不到，測試裡的假主持人才會封 */
export function kemSeal(to: Bytes, info: Bytes, plain: Bytes): Buffer {
  const pq = c.encapsulate(kemPublic(to.subarray(0, PQ_LENGTH))), ecKey = to.subarray(PQ_LENGTH), mine = c.generateKeyPairSync("ec", { namedCurve: "P-384" }), ec = rawPublic(mine.publicKey);
  const shared = combine(pq.sharedKey, c.diffieHellman({ privateKey: mine.privateKey, publicKey: ecPublic(ecKey) }), ec, ecKey);
  return cat(pq.ciphertext, ec, gcmSeal(...hpkeKeys(shared, info), Buffer.alloc(0), plain));
}

// ── 身分：組合簽章 ML-DSA-87＋ECDSA-P384（RFC 10073），兩個都要驗過 ──
const DSA_KEY = 2592, DSA_SIGNATURE = 4627;
const LABEL = Buffer.from("COMPSIG-MLDSA87-ECDSA-P384-SHA512");
const represent = (message: Bytes, context: string): Buffer =>
  cat("CompositeAlgorithmSignatures2025", LABEL, Buffer.of(context.length), context, c.createHash("sha512").update(message).digest());
export const fingerprint = (identity: Bytes): string => hash32(tag("fp"), u16(1), identity).toString("hex");

export class IdentityKey {
  /** ML-DSA 種子(32) ‖ P-384 私鑰(48) */
  readonly raw: Bytes;
  readonly publicKey: Buffer;
  readonly fingerprint: string;
  readonly #pq: c.KeyObject;
  readonly #ec: c.KeyObject;
  constructor(raw: Bytes = cat(c.randomBytes(32), new MessageKey().raw)) {
    if (raw.length !== 80) throw new RangeError("身分私鑰");
    this.raw = raw;
    this.#pq = c.createPrivateKey({ key: Buffer.from(raw.subarray(0, 32)), format: "raw-seed", asymmetricKeyType: "ml-dsa-87" });
    this.#ec = ecPrivate(raw.subarray(32));
    this.publicKey = cat(rawPublic(this.#pq), rawPublic(this.#ec));
    this.fingerprint = fingerprint(this.publicKey);
  }
  sign(message: Bytes, context: string): Buffer {
    const m = represent(message, context);
    return cat(c.sign(null, m, { key: this.#pq, context: LABEL }), c.sign("sha384", m, { key: this.#ec, dsaEncoding: "der" }));
  }
}
export function verifyIdentity(identity: Bytes, message: Bytes, context: string, signature: Bytes): boolean {
  if (identity.length !== DSA_KEY + 97 || signature.length <= DSA_SIGNATURE || signature.length > DSA_SIGNATURE + 104) return false;
  const m = represent(message, context);
  return (
    attempt(
      () =>
        c.verify(null, m, { key: c.createPublicKey({ key: Buffer.from(identity.subarray(0, DSA_KEY)), format: "raw-public", asymmetricKeyType: "ml-dsa-87" }), context: LABEL }, signature.subarray(0, DSA_SIGNATURE)) &&
        c.verify("sha384", m, { key: ecPublic(identity.subarray(DSA_KEY)), dsaEncoding: "der" }, signature.subarray(DSA_SIGNATURE)),
    ) ?? false
  );
}

// ── 每則訊息的簽章：ECDSA-P384，r ‖ s，s 只用低半 ──
const sOf = (signature: Bytes): bigint => BigInt(`0x${Buffer.from(signature.subarray(48)).toString("hex")}`);
export class MessageKey {
  readonly raw: Buffer;
  readonly publicKey: Buffer;
  readonly #key: c.KeyObject;
  constructor(raw?: Bytes) {
    this.#key = raw ? ecPrivate(raw) : c.generateKeyPairSync("ec", { namedCurve: "P-384" }).privateKey;
    this.raw = scalarOf(this.#key);
    this.publicKey = rawPublic(this.#key);
  }
  sign(data: Bytes): Buffer {
    const sig = c.sign("sha384", data, { key: this.#key, dsaEncoding: "ieee-p1363" }), s = sOf(sig);
    return s <= ORDER / 2n ? sig : cat(sig.subarray(0, 48), Buffer.from((ORDER - s).toString(16).padStart(96, "0"), "hex"));
  }
}
export function verifyMessage(key: Bytes, data: Bytes, signature: Bytes): boolean {
  if (signature.length !== 96 || sOf(signature) > ORDER / 2n) return false;
  return attempt(() => c.verify("sha384", data, { key: ecPublic(key), dsaEncoding: "ieee-p1363" }, signature)) ?? false;
}

// ── 群鑰、信封、訊息 ──
export const kid = (room: string, epoch: number, key: Bytes): string => hash32(tag("kid"), lp16(room), u64(epoch), key).toString("hex");
export const boxInfo = (room: string, epoch: number, seat: string, kem: Bytes, commit: Bytes): Buffer => cat(tag("box"), u16(SUITE), lp16(room), u64(epoch), lp16(seat), hash32(kem), commit);
export const header = (room: string, epoch: number, seat: string, commit: Bytes): Buffer => cat(u16(SUITE), lp16(room), u64(epoch), lp16(seat), commit);
export const senderKey = (key: Bytes, header: Bytes): Buffer => hkdf(key, "AIIM-v4/sender-key", header, 32);
/** 拿到邀請連結的人才算得出來：把自己的身分綁到這間房的這一席 */
export const joinProof = (secret: Bytes, room: string, seat: string, fp: string): Buffer => hmac(secret, tag("join"), lp16(room), lp16(seat), lp16(Buffer.from(fp, "hex"))).subarray(0, 32);

const messageKeys = (sender: Bytes, salt: Bytes, head: Bytes): Buffer => hkdf(sender, salt, cat(tag("msg-key"), head), 64);
/** 鹽(32) ‖ 承諾(32) ‖ 密文 */
export function sealInner(inner: Bytes, sender: Bytes, head: Bytes, random: Bytes = c.randomBytes(32)): Buffer {
  const salt = hmac(sender, tag("msg-salt"), random, hash(inner)).subarray(0, 32), k = messageKeys(sender, salt, head);
  return cat(salt, k.subarray(32), gcmSeal(k.subarray(0, 32), ZERO_NONCE, cat(head, salt), inner));
}
export function openInner(box: Bytes, sender: Bytes, head: Bytes): Buffer | undefined {
  if (box.length < 80) return undefined;
  const salt = box.subarray(0, 32), k = messageKeys(sender, salt, head);
  return c.timingSafeEqual(k.subarray(32), box.subarray(32, 64)) ? gcmOpen(k.subarray(0, 32), ZERO_NONCE, cat(head, salt), box.subarray(64)) : undefined;
}

/** 這個 Node 做不做得到：24.15 以前、整個 25 版沒有這幾種鑰匙格式，有的 Linux 套件庫的 Node 少了演算法。安裝腳本的 usable 是同一件事 */
export function supported(): boolean {
  try {
    return [new IdentityKey(), new KemKey(), new MessageKey()].length > 0;
  } catch {
    return false;
  }
}
