#!/usr/bin/env python3
"""The receiving half of a member. Written from docs/protocol-v4.md alone, by an AI that was not shown any code of this repository; a review later found places where it did not do what the document says, and those were corrected.
It is not a client: it reads the test vectors and says where it disagrees with them. If you write a member in another language, this is a short way to see every step.

    pip install cryptography       (tested with 50.0, which has ML-KEM and ML-DSA)
    python3 examples/member.py     prints how many cases there were, and every one that came out differently

「收的那一半」。寫它的 AI 只拿到 docs/protocol-v4.md，沒看過這個 repo 的任何程式；後來審查找到幾個地方沒有照文件做，改過。它不是客戶端：讀兩份測試向量，說哪裡跟它們不一樣。
"""
import base64
import hashlib
import hmac
import json
import re
import sys
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import unquote, urlsplit

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, mldsa, mlkem
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature, encode_dss_signature
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

VECTORS = Path(__file__).resolve().parent.parent / 'test' / 'vectors'
DAY = 86_400_000
P384_N = 0xffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973

# ── 第 1 章 ──
u8 = lambda n: n.to_bytes(1, 'big')
u16 = lambda n: n.to_bytes(2, 'big')
u32 = lambda n: n.to_bytes(4, 'big')
u64 = lambda n: n.to_bytes(8, 'big')
lp16 = lambda x: u16(len(x)) + x
lp32 = lambda x: u32(len(x)) + x
tag = lambda s: lp16(b'AIIM-v4/' + s.encode())
H = lambda x: hashlib.sha384(x).digest()
H32 = lambda x: H(x)[:32]
HMAC = lambda k, m: hmac.new(k, m, hashlib.sha384).digest()


def HKDF(salt, ikm, info, n):
    prk = hmac.new(salt or bytes(48), ikm, hashlib.sha384).digest()
    out, t, i = b'', b'', 1
    while len(out) < n:
        t = hmac.new(prk, t + info + bytes([i]), hashlib.sha384).digest()
        out += t
        i += 1
    return out[:n]


class No(ValueError):   # 不收。Python 自己讀網址、讀 UTF-8 讀不懂的時候丟的也是 ValueError：接一種就好
    pass


class Update(Exception):
    pass


def b64(s, n=None):
    if not isinstance(s, str):
        raise No('b64 型別')
    try:
        b = base64.b64decode(s, validate=True)
    except Exception:
        raise No('b64')
    if base64.b64encode(b).decode() != s or (n is not None and len(b) != n):
        raise No('b64 寫法')
    return b


class Strict:
    """第 1 章的 JSON"""

    def __init__(self, raw):
        try:
            self.s = raw.decode('utf-8', 'strict')
        except UnicodeDecodeError:
            raise No('utf8')
        self.i = 0

    def sp(self):
        while self.i < len(self.s) and self.s[self.i] in ' \t\r\n':
            self.i += 1

    def take(self, c):
        if self.s.startswith(c, self.i):
            self.i += len(c)
            return True
        return False

    def load(self):
        self.sp()
        v = self.value(1)
        self.sp()
        if self.i != len(self.s):
            raise No('後面還有東西')
        return v

    def value(self, depth):
        c = self.s[self.i:self.i + 1]
        if c in ('{', '['):
            if depth > 16:
                raise No('太深')
            self.i += 1
            out, close = ({}, '}') if c == '{' else ([], ']')
            self.sp()
            if self.take(close):
                return out
            while True:
                self.sp()
                if c == '{':
                    k = self.string()
                    if not re.fullmatch(r'[A-Za-z0-9_-]{1,64}', k) or k in out:
                        raise No('鍵')
                    self.sp()
                    if not self.take(':'):
                        raise No(':')
                    self.sp()
                    out[k] = self.value(depth + 1)
                else:
                    out.append(self.value(depth + 1))
                self.sp()
                if self.take(close):
                    return out
                if not self.take(','):
                    raise No(',')
        if c == '"':
            return self.string()
        for w, v in (('true', True), ('false', False), ('null', None)):
            if self.take(w):
                return v
        m = re.compile(r'(?:0|[1-9][0-9]{0,15})(?![0-9])').match(self.s, self.i)   # 最大的是 16 位：更長的不用算（Python 太長的也不肯轉）
        if not m or int(m.group()) > 2 ** 53 - 1:
            raise No('數字')
        self.i = m.end()
        return int(m.group())

    def string(self):
        if not self.take('"'):
            raise No('字串')
        m = re.compile(r'[^"\\\x00-\x1f]*(?:\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})[^"\\\x00-\x1f]*)*"').match(self.s, self.i)
        if not m:
            raise No('字串')
        self.i = m.end()
        s = json.loads('"' + m.group())
        if any(0xd800 <= ord(ch) < 0xe000 for ch in s):
            raise No('代理字元')
        return s


strict = lambda raw: Strict(raw).load()


def obj(raw):
    v = strict(raw)
    if not isinstance(v, dict):
        raise No('不是物件')
    return v


is_int = lambda v: isinstance(v, int) and not isinstance(v, bool)
is_hash = lambda v: isinstance(v, str) and re.fullmatch(r'[0-9a-f]{64}', v) is not None
is_seat = lambda v: isinstance(v, str) and re.fullmatch(r'[A-Z]{1,8}', v) is not None
seat_order = lambda s: (len(s), s)


# ── 第 2 章 ──
def point(p):
    if len(p) != 97 or p[0] != 4:
        raise No('P-384 點')
    try:
        return ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP384R1(), p)
    except Exception:
        raise No('不在曲線上')


def scalar(b):
    return ec.derive_private_key(int.from_bytes(b, 'big'), ec.SECP384R1())


def pub(k):
    return k.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)


PREFIX, LABEL = b'CompositeAlgorithmSignatures2025', b'COMPSIG-MLDSA87-ECDSA-P384-SHA512'   # RFC 10073


def strict_der(d):
    try:
        r, s = decode_dss_signature(d)
    except Exception:
        raise No('DER')
    if encode_dss_signature(r, s) != d:
        raise No('DER 寫法')


def composite_ok(pk, msg, ctx, sig):
    if len(pk) != 2592 + 97 or not 4627 < len(sig) <= 4731:
        return False
    m = PREFIX + LABEL + u8(len(ctx)) + ctx + hashlib.sha512(msg).digest()
    try:
        strict_der(sig[4627:])
        point(pk[2592:]).verify(sig[4627:], m, ec.ECDSA(hashes.SHA384()))
        mldsa.MLDSA87PublicKey.from_public_bytes(pk[:2592]).verify(sig[:4627], m, LABEL)
        return True
    except Exception:
        return False


def low_s_ok(pubkey, msg, sig):
    r, s = int.from_bytes(sig[:48], 'big'), int.from_bytes(sig[48:], 'big')
    if len(sig) != 96 or s > P384_N // 2 or not r or not s:
        return False
    try:
        point(pubkey).verify(encode_dss_signature(r, s), msg, ec.ECDSA(hashes.SHA384()))
        return True
    except Exception:
        return False


def kem_ok(k):
    if len(k) != 1665:
        raise No('kem 長度')
    for i in range(0, 1536, 3):   # FIPS 203 的公鑰檢查
        a, b, c = k[i], k[i + 1], k[i + 2]
        if (a | (b & 15) << 8) >= 3329 or (b >> 4 | c << 4) >= 3329:
            raise No('ML-KEM 係數')
    point(k[1568:])


class Kem:
    """MLKEM1024-P384（draft-irtf-cfrg-concrete-hybrid-kems-04）"""

    def __init__(self, seed):
        x = hashlib.shake_256(seed).digest(112)
        self.pq = mlkem.MLKEM1024PrivateKey.from_seed_bytes(x[:64])
        self.ec = scalar(x[64:])
        self.pub = self.pq.public_key().public_bytes_raw() + pub(self.ec)

    def decap(self, enc):
        if len(enc) != 1665:
            raise No('enc')
        s1 = self.pq.decapsulate(enc[:1568])
        s2 = self.ec.exchange(ec.ECDH(), point(enc[1568:]))
        return hashlib.sha3_256(s1 + s2 + enc[1568:] + self.pub[1568:] + b'MLKEM1024-P384').digest()


SUITE_ID = b'HPKE' + u16(0x51) + u16(2) + u16(2)
lx = lambda salt, label, ikm: hmac.new(salt or bytes(48), b'HPKE-v1' + SUITE_ID + label + ikm, hashlib.sha384).digest()


def le(prk, label, info, n):
    return hmac.new(prk, u16(n) + b'HPKE-v1' + SUITE_ID + label + info + b'\x01', hashlib.sha384).digest()[:n]


def hpke_keys(ss, info):
    ctx = b'\0' + lx(b'', b'psk_id_hash', b'') + lx(b'', b'info_hash', info)
    secret = lx(ss, b'secret', b'')
    return le(secret, b'key', ctx, 32), le(secret, b'base_nonce', ctx, 12)


def gcm_open(k, nonce, aad, box):
    try:
        return AESGCM(k).decrypt(nonce, box, aad)
    except Exception:
        raise No('GCM')


# ── 第 3 章 ──
KNOWN = {'seat': 't v suite id crit ws seat kem msg ts suites join', 'commit': 't v suite id crit ws epoch prev ts seats kid end', 'revoke': 't v suite id crit ts'}


def signed(w, kind):
    p, s = b64(w.get('p')), b64(w.get('s'))
    if len(p) > 65536 or len(s) > 8192:
        raise No('長度')
    o = obj(p)
    if o.get('t') != kind or o.get('v') != 4 or not is_int(o.get('suite')):
        raise No('t v suite')
    if o['suite'] != 1:
        raise Update()
    who = b64(o.get('id'))
    if not composite_ok(who, p, b'AIIM-v4/' + kind.encode(), s):
        raise No('簽章')
    if 'crit' in o:
        c = o['crit']
        if not isinstance(c, list) or not all(isinstance(k, str) for k in c):
            raise No('crit')
        if any(k not in KNOWN[kind].split() for k in c):
            raise Update()
    return o, H32(p).hex(), fingerprint(who)


fingerprint = lambda pk: H32(tag('fp') + u16(1) + pk).hex()


def read_revoke(w):   # 第 10 章
    o, _, fp = signed(w, 'revoke')
    if not is_int(o.get('ts')):
        raise No('ts')
    return fp


def read_seat(w, ws):
    o, h, fp = signed(w, 'seat')
    if o.get('ws') != ws or not is_seat(o.get('seat')) or not is_int(o.get('ts')):
        raise No('欄位')
    kem, msg = b64(o.get('kem')), b64(o.get('msg'), 97)
    kem_ok(kem)
    point(msg)
    if not isinstance(o.get('suites'), list) or not all(is_int(x) and x <= 65535 for x in o['suites']):
        raise No('suites')
    if 'join' in o:   # 不是從邀請進來的（主持人）就沒有
        b64(o['join'], 32)
    return dict(h=h, fp=fp, seat=o['seat'], kem=kem, msg=msg, ts=o['ts'], join=o.get('join'))


def read_commit(w, ws):
    o, h, fp = signed(w, 'commit')
    e = o.get('epoch')
    if o.get('ws') != ws or not is_int(e) or not 1 <= e <= 2 ** 50 or not is_int(o.get('ts')) or not (o.get('prev') == '' or is_hash(o.get('prev'))):
        raise No('欄位')
    c = dict(h=h, by=fp, epoch=e, prev=o['prev'], ts=o['ts'], seats=[], kid=None, end=False)
    if 'end' in o:
        if o['end'] is not True or 'seats' in o or 'kid' in o:
            raise No('end')
        return dict(c, end=True)
    if not is_hash(o.get('kid')) or not isinstance(o.get('seats'), list) or len(o['seats']) > 256:
        raise No('kid seats')
    last = None
    for r in o['seats']:
        if not isinstance(r, dict) or not is_seat(r.get('s')) or not is_hash(r.get('id')) or not is_int(r.get('since')) or not 1 <= r['since'] <= e:
            raise No('row')
        if 'open' in r and not (is_int(r['open']) and 1 <= r['open'] < r['since']):
            raise No('open')
        if 'host' in r and not isinstance(r['host'], bool):
            raise No('host')
        host = r.get('host', False)
        if last:
            if last['s'] == r['s']:
                if not (last['id'] < r['id'] and last.get('host') and host):
                    raise No('一席好幾把')
            elif seat_order(last['s']) > seat_order(r['s']):
                raise No('順序')
        last = r
        c['seats'].append(r)
    if not any(r.get('host') for r in c['seats']):
        raise No('沒有 host')
    return dict(c, kid=o['kid'])


# ── 第 6.2 章 ──
def open_box(x, ws, seat, kem, c):
    b = b64(x)
    info = tag('box') + u16(1) + lp16(ws.encode()) + u64(c['epoch']) + lp16(seat.encode()) + H32(kem.pub) + bytes.fromhex(c['h'])
    if len(b) < 1665 + 16:
        raise No('短')
    k, n = hpke_keys(kem.decap(b[:1665]), info)
    p = gcm_open(k, n, b'', b[1665:])
    cnt = int.from_bytes(p[1:3], 'big')
    if p[0] != 0 or not 1 <= cnt <= 64 or len(p) != 3 + 40 * cnt:
        raise No('明文')
    out, last = {}, c['epoch'] + 1
    for i in range(cnt):
        e = int.from_bytes(p[3 + 40 * i:11 + 40 * i], 'big')
        if not 1 <= e < last or (i == 0 and e != c['epoch']):
            raise No('順序')
        out[e], last = p[11 + 40 * i:43 + 40 * i], e
    return out


kid = lambda ws, e, k: H32(tag('kid') + lp16(ws.encode()) + u64(e) + k).hex()


# ── 第 7 章 ──
def read_payload(s):
    o = obj(s.encode())
    if o.get('e2e') != 4 or not is_int(o.get('e')) or not 1 <= o['e'] <= 2 ** 50:
        raise No('外層')
    return o['e'], b64(o.get('b'))


def header(ws, c, seat):
    return u16(1) + lp16(ws.encode()) + u64(c['epoch']) + lp16(seat.encode()) + bytes.fromhex(c['h'])


def open_message(box, ws, c, seat, key):
    head = header(ws, c, seat)
    sk = HKDF(b'AIIM-v4/sender-key', key, head, 32)
    if len(box) < 80:
        raise No('短')
    salt, commitment = box[:32], box[32:64]
    out = HKDF(salt, sk, tag('msg-key') + head, 64)
    if out[32:] != commitment:
        raise No('承諾')
    inner = gcm_open(out[:32], bytes(12), head + salt, box[64:])
    if len(inner) < 180:
        raise No('內層')
    n = int.from_bytes(inner[:4], 'big')
    L = 180 + n
    if len(inner) != L + (128 - L % 128) % 128 or any(inner[L:]):
        raise No('補 0')
    M, rest = inner[4:4 + n], inner[4 + n:L]
    rec, nn, ts, prev, sig = rest[:32], int.from_bytes(rest[32:40], 'big'), int.from_bytes(rest[40:48], 'big'), rest[48:80], rest[80:176]
    if nn > 2 ** 53 - 1 or ts > 2 ** 53 - 1:
        raise No('n ts')
    tbs = tag('msg-sig') + head + rec + u64(nn) + u64(ts) + H(M) + prev
    return dict(M=M, record=rec.hex(), n=nn, ts=ts, prev=prev.hex(), sig=sig, tbs=tbs, mid=H32(tbs).hex())


def verdict(f):
    try:
        r = f()
        return ('ok', r)
    except Update:
        return ('update', None)
    except ValueError as e:
        return ('no', str(e))


# ── 收的人（第 6、7 章）：stories ──
class Seat:
    def __init__(self, d, st, seats, commits):
        self.d, self.ws, self.me = d, d['ws'], st['seat']
        self.own, self.hf = seats[st['own']], d['identities'][st['hf']]['fp']
        self.kem = Kem(bytes.fromhex(self.own['raw']['kem_private']))
        self.epochs, self.records, self.revoked = {}, {self.own['h']: self.own}, set()   # 自己的那一份本來就在手上
        self.received, self.seen, self.held, self.used, self.tail = 0, {}, {}, {}, {}

    top = property(lambda s: max(s.epochs, default=0))

    def commit(self, c, S, x):
        if c['by'] in self.revoked:   # 早就收過的那一份也是：後來才補的信封不能打開
            raise No('簽的人撤銷了')
        known = self.epochs.get(c['epoch'])
        if known and known['h'] != c['h']:
            raise No('同一代第二份')
        if not known:
            latest = self.epochs.get(self.top)
            hosts = {r['id'] for r in latest['seats'] if r.get('host')} if latest else {self.hf}
            if c['by'] not in hosts:
                raise No('簽的人')
            if latest and c['epoch'] > self.top and not c['end']:
                rows = [r for r in c['seats'] if r['s'] == self.me]
                me = next((r for r in rows if r['id'] == self.own['fp']), rows[0] if rows else {})
                self.list_gap = c['prev'] != latest['h'] and me.get('since') != c['epoch']
            self.epochs[c['epoch']] = dict(c, start=min(S, self.received), key=None)
        if x is not None:
            for e, k in open_box(x, self.ws, self.me, self.kem, c).items():
                there = self.epochs.get(e)
                if there and there['key'] is None and kid(self.ws, e, k) == there['kid']:
                    there['key'] = k
        return c['end']

    def row(self):
        for e in sorted(self.epochs, reverse=True):
            for r in self.epochs[e]['seats']:
                if r['s'] == self.me and r['id'] == self.own['fp']:
                    return r

    def message(self, payload, seq, frm):
        late = self.held[seq][2] if seq in self.held else seq <= self.received   # 第一次拿到它的時候，後面的是不是已經收過了：先扣著、之後才看得懂的也算這個
        try:
            out = self._message(payload, seq, frm, late)
        except ValueError:
            self.held.pop(seq, None)
            self.received = max(self.received, seq)
            raise
        if out == 'hold':
            self.held.setdefault(seq, (H32(payload.encode()), frm, late))
        else:
            self.held.pop(seq, None)
        self.received = max(self.received, seq)
        return out

    def _message(self, payload, seq, frm, late):
        if seq in self.held and self.held[seq][0] != H32(payload.encode()):
            raise No('換過')
        if any(at < seq and who == frm for at, (_, who, _) in self.held.items()):   # 同一席照順序：前面的還沒打開，後面的等它
            return 'hold'
        e, box = read_payload(payload)
        mine = self.row()
        if mine is None:
            return 'hold'
        if not (e >= mine['since'] or e <= mine.get('open', 0)):
            raise No('加入之前')
        if e > self.top:
            return 'hold'
        force = max((x for x in self.epochs if self.epochs[x]['start'] < seq), default=0)
        if e != force:
            raise No('不是這個位置的那一代')
        c = self.epochs[e]
        if frm not in [r['s'] for r in c['seats']]:
            raise No('不在名單上')
        if c['key'] is None:
            return 'hold'
        m = open_message(box, self.ws, c, frm, c['key'])
        r = self.records.get(m['record'])
        if r is None:
            return 'hold'
        if r['seat'] != frm or not any(x['s'] == frm and x['id'] == r['fp'] for x in c['seats']) or r['ts'] < c['ts'] - 9 * DAY:
            raise No('席位資料')
        if not low_s_ok(r['msg'], m['tbs'], m['sig']):
            raise No('簽章')
        if r['fp'] in self.revoked:
            raise No('撤銷')
        for h2, at in self.used.items():
            q = self.records[h2]
            if (q['seat'], q['fp']) == (r['seat'], r['fp']) and q['ts'] > r['ts'] and at < seq:
                raise No('用過比較新的')
        if m['mid'] in self.seen:
            if self.seen[m['mid']] != seq:
                raise No('重播')
        elif late:
            raise No('事後插進來')
        self.seen[m['mid']] = seq
        self.used[r['h']] = min(self.used.get(r['h'], seq), seq)
        # 第 12 條：prev 接不上就說。不算的：第一次收到這一席、這把身分說的話；32 個 0；中間那幾則還扣著；中間隔著 open 跟 since 之間沒給自己看的
        line, was = (frm, r['fp']), self.tail.get((frm, r['fp']))
        between = was is not None and was[2] < mine['since'] <= e
        self.gap = was is not None and was[0] < seq and m['prev'] != '0' * 64 and m['prev'] != was[1] and not between
        if was is None or was[0] < seq:
            self.tail[line] = (seq, m['mid'], e)
        return 'ok'


# ── 第 9 章 ──
def b64url32(s):
    if not isinstance(s, str) or not re.fullmatch(r'[A-Za-z0-9_-]{43}', s):
        raise No('b64url')
    b = base64.urlsafe_b64decode(s + '=')
    if base64.urlsafe_b64encode(b).decode().rstrip('=') != s:
        raise No('b64url 尾巴')
    return b


def read_link(link):
    u = urlsplit(link)
    if u.scheme == 'aiim' and u.netloc.lower() == 'join':
        q = u.query
    elif (u.scheme, u.netloc.lower(), u.path) == ('https', 'aiim.merkledigital.co', '/join'):
        q = u.fragment
    else:
        raise No('不是邀請連結')
    pairs = [[unquote(x, errors='strict') for x in p.partition('=')[::2]] for p in q.split('&')]   # + 就是加號
    if len(dict(pairs)) != len(pairs):
        raise No('同一個名字兩次')
    return read_params(dict(pairs))


def read_params(p):   # 連結裡的、一次性代碼裡的，是同一組
    if p.get('v') != '4' or not re.fullmatch(r'[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}', p.get('ws', '').lower()):
        raise No('v ws')
    r = urlsplit(p.get('relay', ''))
    r.port   # 讀了才會看它對不對
    if not (r.scheme == 'https' or r.scheme == 'http' and r.hostname in ('127.0.0.1', 'localhost')) or not r.hostname or '@' in r.netloc or re.search(r'[?#]', p['relay']):
        raise No('relay')

    def seat_of(*names):
        seat, token, k = (p.get(n) for n in names)
        if not is_seat(seat) or not token or len(token.encode()) > 4096 or re.search(r'[\s\x00-\x20\x7f-\x9f]', token):
            raise No('席位、憑證')
        return dict(seat=seat, token=token, k=b64url32(k).hex())
    mine = seat_of('seat', 'token', 'k')
    out = dict(mine, ws=p['ws'].lower(), relay=p['relay'], fp=b64url32(p.get('hf')).hex())
    if any(n in p for n in ('ai', 'ait', 'aik')):   # 附了給 AI 的那一席：三個要齊，每一個都跟真人那一席的不同
        out['agent'] = seat_of('ai', 'ait', 'aik')
        if any(out['agent'][n] == mine[n] for n in mine):
            raise No('兩席共用')
    if (out['agent'] if 'agent' in out else mine if p.get('for') == 'ai' else {}).get('seat') == 'A':
        raise No('主持人席不給 AI')
    return out


class Missing(Exception):
    pass


class Names(dict):   # 讀成了的那幾份，照名字找
    def __missing__(self, name):
        raise Missing(name)


def run(name):
    d = json.loads((VECTORS / name).read_text(encoding='utf8'))
    ws, bad, n = d['ws'], [], 0

    def check(what, want, got, note=''):
        nonlocal n
        n += 1
        if want != got:
            bad.append(f'{what}: 向量說 {want}，照規格做出來是 {got} {note}')

    @contextmanager
    def needs(what):   # 前面那一份沒有讀成的話，靠它的接不下去：記下來，接著看別的
        try:
            yield
        except Missing as e:
            check(what, '接得下去', f'{e} 沒有讀成')

    for x in d['strict_json']:
        raw = bytes.fromhex(x['hex']) if 'hex' in x else x['json'].encode('utf-8', 'surrogatepass')
        check('strict_json ' + x.get('why', x.get('json', ''))[:40], x['read'], verdict(lambda: strict(raw))[0])
    for x in d['base64']:
        check('base64 ' + repr(x['b64']), x['read'], verdict(lambda: b64(x['b64']))[0])
    for x in d['envelopes']:
        check('payload ' + x.get('why', ''), x['read'], verdict(lambda: read_payload(x['payload']))[0])
    ids = d['identities']
    for k, i in ids.items():
        raw = bytes.fromhex(i['private'])
        pk = mldsa.MLDSA87PrivateKey.from_seed_bytes(raw[:32]).public_key().public_bytes_raw() + pub(scalar(raw[32:]))
        check('指紋 ' + k, i['fp'], fingerprint(pk))
        i['pk'] = pk
    TABLE = ('1F436 1F431 1F42D 1F430 1F98A 1F43B 1F43C 1F428 1F42F 1F981 1F42E 1F437 1F438 1F435 1F414 1F427 1F986 1F985 1F989 1F987 1F43A 1F417 1F434 1F984 1F41D 1F41B 1F98B 1F422 1F419 1F991 1F980 1F421 '
             '1F34E 1F34A 1F34B 1F349 1F347 1F353 1F351 1F95D 1F345 1F951 1F33D 1F955 1F344 1F330 1F35E 1F9C0 2615 1F375 1F37A 26BD 1F3C0 1F3B8 1F3B9 1F3A8 1F697 2708 1F680 2693 1F511 1F4A1 1F4CE 23F0').split()
    for k, i in ids.items():
        bits = ''.join(f'{b:08b}' for b in bytes.fromhex(i['fp'])[:16] + b'\0')
        code = [chr(int(TABLE[int(bits[6 * j:6 * j + 6], 2)], 16)) for j in range(22)]
        check('安全碼 ' + k, i['safety_code'], code)

    named = {}

    def wire(kind, x):
        w = {k: x[k] for k in ('p', 's') if k in x}
        if 'like' in x:
            base = named[kind, x['like']]
            w = {'p': w.get('p', base['p']), 's': w.get('s', base['s'])}
            if 'ecdsa' in x:
                w['s'] = base64.b64encode(b64(w['s'])[:4627] + bytes.fromhex(x['ecdsa'])).decode()
        return w

    seats, commits = Names(), Names()
    for kind, rows, read, out in (('seat', d['seats'], read_seat, seats), ('commit', d['commits'], read_commit, commits)):
        for x in rows:
            if 'name' in x:
                named[kind, x['name']] = x
            v, o = verdict(lambda: read(wire(kind, x), ws))
            check(f"{kind} {x.get('name', x.get('like', '') + '：' + x.get('why', ''))}", x['read'], v, str(o) if v == 'no' else '')
            if v == 'ok' and 'name' in x:
                check(f'{kind} {x["name"]} 編號', x['h'], o['h'])
                out[x['name']] = dict(o, raw=x)
                if 'group_key' in x:
                    check('kid ' + x['name'], o['kid'], kid(ws, o['epoch'], bytes.fromhex(x['group_key'])))
                if 'k' in x:
                    j = HMAC(bytes.fromhex(x['k']), tag('join') + lp16(ws.encode()) + lp16(o['seat'].encode()) + lp16(bytes.fromhex(o['fp'])))[:32]
                    check('join ' + x['name'], o['join'], base64.b64encode(j).decode())
    for x in d['revocations']:
        v, fp = verdict(lambda: read_revoke(x))
        check('revoke ' + x['name'], x['read'], v, str(fp) if v == 'no' else '')
        if v == 'ok':
            check('revoke ' + x['name'] + ' 是誰的', x['fp'], fp)
    for x in d['links']:
        v, o = verdict(lambda: read_link(x['link']))
        check('連結 ' + x.get('why', x['link'][-20:]), x['read'], v, str(o) if v == 'no' else '')
        if v == 'ok':
            check('連結 內容', {k: x[k] for k in x if k not in ('link', 'read', 'why')}, o)
    boxes = {x['name']: x for x in d['boxes']}
    for x in d['boxes']:
        with needs('box ' + x['name']):
            r, c = seats[x['to']], commits[x['commit']]
            v, o = verdict(lambda: open_box(x['x'], ws, r['seat'], Kem(bytes.fromhex(r['raw']['kem_private'])), c))
            check('box ' + x['name'], x['read'], v, str(o) if v == 'no' else '')
            if v == 'ok':
                by_epoch = {}
                for cc in commits.values():
                    by_epoch.setdefault(cc['epoch'], []).append(cc)
                good = {str(e): k.hex() for e, k in o.items() if any(kid(ws, e, k) == cc['kid'] for cc in by_epoch.get(e, []))}
                check('box ' + x['name'] + ' 採用的鑰匙', x['keys'], good)
    msgs = {x['name']: x for x in d['messages']}
    for x in d['messages']:
        with needs('message ' + x['name']):
            c, r = commits[x['commit']], seats[x['record']]

            def one():
                e, box = read_payload(x['payload'])
                m = open_message(box, ws, dict(c, epoch=e), x['from'], bytes.fromhex(c['raw']['group_key']))
                if m['record'] != r['h'] or r['seat'] != x['from'] or not low_s_ok(r['msg'], m['tbs'], m['sig']):
                    raise No('席位資料、簽章')
                return m
            v, m = verdict(one)
            check('message ' + x['name'] + '：' + x.get('why', ''), x['read'], v, str(m) if v == 'no' else '')
            if v == 'ok':
                check('message ' + x['name'] + ' mid', x['mid'], m['mid'])
                check('message ' + x['name'] + ' 內容', (x['M'].encode(), x['n'], x['ts'], x['prev'], x['signed']), (m['M'], m['n'], m['ts'], m['prev'], m['tbs'].hex()))

    def agreed(a):   # 第 19 章：看不懂＝一位都沒同意；沒有 card＝算數
        if not isinstance(a, list):
            return []
        for g in a:
            if not isinstance(g, dict) or not isinstance(g.get('seat'), str) or ('card' in g and not isinstance(g['card'], dict)):
                return []
            if any(g.get('card', {}).get(k) is not None and not isinstance(g['card'][k], t) for k, t in (('kind', str), ('vendor', str), ('model', str), ('offDevice', bool))):
                return []
        return [g['seat'] for g in a]

    FIELDS = dict(text=str, ai=bool, replyTo=str, mentions=list, op=str, target=str, att=dict, notice=bool, sys=str, card=dict, policy=dict)

    def body(raw):
        o = obj(raw)
        for k, t in FIELDS.items():   # null 當成沒寫
            if o.get(k) is not None and not isinstance(o[k], t):
                raise No('型別 ' + k)
        if not all(isinstance(s, str) for s in o.get('mentions') or []):
            raise No('型別 mentions')
        a = o.get('att')
        if a is not None and (not all(isinstance(a.get(k), str) for k in ('blobId', 'name')) or not is_int(a.get('size')) or not all(a.get(k) is None or isinstance(a[k], str) for k in ('key', 'hash'))):
            raise No('型別 att')
        if 'crit' in o and (not isinstance(o['crit'], list) or any(k not in [*FIELDS, 'aiFor', 'crit'] for k in o['crit'])):
            raise Update()
        return o

    for x in d['bodies']:
        v, o = verdict(lambda: body(x['M'].encode('utf-8', 'surrogatepass')))
        check('M ' + x.get('why', ''), x['read'], v)
        if 'agreed' in x and v == 'ok':
            check('M ' + x['why'] + '（同意交給誰）', x['agreed'], agreed(o['aiFor']))
    for x in d['webhooks']:   # 第 17 章：鑰匙是 secret 那 64 個字本身
        mac = hmac.new(x['secret'].encode(), f"{x['timestamp']}.{x['body']}".encode(), hashlib.sha256).hexdigest()
        check('webhook ' + x.get('why', ''), x['read'], 'ok' if 'sha256=' + mac == x['signature'] else 'no')
    for x in d['tokens']:
        check('token', x['h'], hashlib.sha256(x['token'].encode()).hexdigest())
    for x in d['files']:
        def file():
            up, att = bytes.fromhex(x['uploaded']), x['att']
            if att.get('hash') != H32(up).hex():
                raise No('雜湊')
            plain = gcm_open(b64(att.get('key'), 32), bytes(12), tag('file'), up)
            if len(plain) != att.get('size'):
                raise No('大小')
            return plain.hex()
        v, o = verdict(file)
        check('附件 ' + x.get('why', ''), (x['read'], v == 'ok' and x['file']), (v, v == 'ok' and o))
    for x in d['handoffs']:
        k = HKDF(b'AIIM-v4/handoff', x['r'].encode(), b'', 32)
        check('一次性代碼 鑰匙', x['key'], k.hex())

        def content():   # 跟連結同一組鍵、值都是字串，讀的規則也一樣
            raw = gcm_open(k, b64(x['d'])[:12], b'', b64(x['d'])[12:])
            o = obj(raw)
            if not all(isinstance(s, str) for s in o.values()):
                raise No('型別')
            read_params(o)
            return raw.decode()
        v, o = verdict(content)
        check('一次性代碼 內容 ' + x.get('why', ''), (x['read'], v == 'ok' and x['content']), (v, v == 'ok' and o))
        raw = 'A' + x['id'] + x['r']
        check('一次性代碼 寫法', x['code'], '-'.join(raw[i:i + 5] for i in range(0, 35, 5)))

    for st in d['stories']:
        with needs('story ' + st['name']):
            me = Seat(d, st, seats, commits)
            for i, s in enumerate(st['steps']):
                where = f"story {st['name']} #{i} {s.get('why', '')}"
                if 'fetched' in s:
                    r = seats[s['fetched']]
                    me.records[r['h']] = r
                elif 'revoked' in s:
                    me.revoked.add(ids[s['revoked']]['fp'])
                elif 'commit' in s:
                    me.list_gap = False
                    v, end = verdict(lambda: me.commit(commits[s['commit']], s['seq'], boxes[s['x']]['x'] if 'x' in s else None))
                    check(where, (s['read'], s.get('ends', False), s.get('gap', False)), (v, bool(v == 'ok' and end), me.list_gap))
                    if 'now' in s:
                        check(where + '（現在第幾代）', s['now'], me.top)
                else:
                    me.gap = False
                    v, o = verdict(lambda: me.message(msgs[s['message']]['payload'], s['seq'], s['from']))
                    got = o if v == 'ok' else v
                    check(where, s['read'], got, str(o) if v == 'no' else '')
                    if got == 'ok':
                        check(where + '（gap）', s.get('gap', False), me.gap)
    print(f'{name}: {n} 項，{len(bad)} 項跟向量不同')
    for b in bad:
        print('  ✗', b)
    return len(bad)


if __name__ == '__main__':
    sys.exit(1 if sum(run(f) for f in ('protocol-v4.json', 'protocol-v4-node.json')) else 0)
