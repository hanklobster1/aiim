#!/usr/bin/env python3
"""protocol-v4 的中文版與英文版有沒有對齊。只用 Python 標準庫（3.9 以上）。

  python3 check_sync.py protocol-v4.md protocol-v4.en.md           有差就印出是哪一節、差什麼，結束碼 1
  python3 check_sync.py protocol-v4.md protocol-v4.en.md --stamp   兩邊都看過、意思一樣了，記下「這兩份對過了」
不給檔名＝找這支程式旁邊的 protocol-v4.md 與 protocol-v4.en.md。

一節一節比：
  1. 標題的編號與層級
  2. 段落、清單、表格、程式碼區塊的先後，清單的編號，表格幾列幾欄
  3. 反引號裡的字：欄位名、代碼、路徑、算式，與各出現幾次
  4. 程式碼區塊，一行一行比
  5. 反引號以外的數字（0 不比：英文常寫成 zero）
  6. 記號：上次對過之後，這一節有沒有哪一邊又改過。「不收」改成「照收」這種只動文字的，前面五項看不出來，靠這一項

反引號與程式碼區塊裡的說明字（標頭、<席位憑證>…）照 LABELS 換成英文再比，其他的字一個都不能差。加了新的說明字，就在 LABELS 加一行。
英文版自己多的（怎麼讀 MUST、詞彙表）放在 <!-- en-only --> 與 <!-- /en-only --> 中間，不比。
記號寫在英文版最後的 <!-- check_sync … --> 裡，由 --stamp 寫；前五項沒過的時候不會寫，寫的時候會列出這次放行了哪幾節。
"""
import hashlib
import re
import sys
from collections import Counter
from itertools import takewhile, zip_longest
from pathlib import Path

LABELS = {
    # 算式
    "訊息內容，JSON 的 UTF-8 位元組": "message content, the UTF-8 bytes of the JSON",
    "席位資料的編號": "seat record ID", "commit 的編號": "commit ID", "他的封鑰公鑰": "its KEM public key", "身分演算法": "identity algorithm",
    "x 的長度": "length of x", "M 的長度": "length of M", "接 x": "followed by x", "每一把 [": "for each key [", "幾把": "number of keys",
    "標頭": "header", "要簽": "signed", "內層": "inner", "明文": "plaintext", "密文": "ciphertext", "驗證碼": "auth tag", "補 0": "zero padding",
    "席鑰": "sender_key", "群鑰": "room key", "公鑰": "public key", "鑰": "key", "鹽": "salt", "材料": "ikm", "承諾": "commitment", "亂數": "random",
    "簽章": "signature", "席位": "seat", "內容": "content", "現在": "now", "上一份": "previous", "空": "empty", "檔案": "file",
    "上傳的位元組": "uploaded bytes", "內容的位元組": "content bytes", "r 的 26 個字": "the 26 characters of r",
    # <…> 與其他要自己填的
    "組合簽章": "composite signature", "封鑰公鑰": "KEM public key", "訊息公鑰": "message signing public key", "上一份的編號": "ID of the previous one", "編號": "ID",
    "新的憑證那 43 個字": "the 43 characters of the new credential", "席位憑證": "seat credential", "憑證": "credential", "房號": "room ID", "8 個字": "8 characters",
    "毫秒": "milliseconds", "代碼": "code", "原因": "reason", "平台": "platform", "版本": "version", "網址": "URL", "主機名": "hostname", "主機": "hostname",
    "處理到第幾則": "last position processed", "有群鑰的最新一代": "newest epoch with a room key", "檔名": "file name",
}
_LABEL = re.compile("|".join(map(re.escape, sorted(LABELS, key=len, reverse=True))))
_EN_ONLY = re.compile(r"<!-- en-only -->.*?<!-- /en-only -->", re.S)
_STAMP = re.compile(r"\n*<!-- check_sync\n(.*?)-->\s*\Z", re.S)
_HEADING = re.compile(r"(#{1,6})\s+(?:(\d+(?:\.\d+)*)\.?\s)?")
_ITEM = re.compile(r"(\s*)([-*]|\d+\.)\s")
_CODE = re.compile(r"`([^`]+)`")
_NUMBER = re.compile(r"\d(?:[\d,.]*\d)?")
_MARK = re.compile(r"(?m)^([0-9a-f]{10}) ([0-9a-f]{10}) (.+)$")          # 中文的雜湊、英文的雜湊、哪一節（編號，沒有編號的用英文標題）
squeeze = lambda s: " ".join(s.split())
english = lambda s: squeeze(_LABEL.sub(lambda m: LABELS[m.group()], s))


class Section:
    def __init__(self, line, level, number, title):
        self.line, self.level, self.number, self.title = line, level, number, title
        self.lines = []            # [(第幾行, 那一行)]，含標題
        self.blocks = []           # [(寫法, 第幾行)]
        self.fences = []           # [[(第幾行, 那一行)]]
        self.prose = []            # 程式碼區塊以外的行，標題也在裡面

    @property
    def key(self):
        return self.number or self.title

    @property
    def name(self):
        return f"第 {self.number} 章" if self.number else self.title

    def stamp(self):
        return hashlib.sha256("\n".join(s.rstrip() for _, s in self.lines).strip().encode()).hexdigest()[:10]

    def codes(self, labelled):
        return Counter((english if labelled else squeeze)(c) for c in _CODE.findall("\n".join(self.prose)))

    def numbers(self):
        return Counter(n for n in _NUMBER.findall(_CODE.sub(" ", "\n".join(self.prose))) if n != "0")


def read(text):
    """切成一節一節，每一節認出有哪些段落、清單、表格、程式碼區塊"""
    sections, fence, table, inside = [Section(1, 0, None, "開頭")], None, None, False
    for no, line in enumerate(text.split("\n"), 1):
        s = sections[-1]
        if fence is not None:
            s.lines.append((no, line))
            if line.strip() == "```":
                fence = None
            else:
                fence.append((no, line))
            continue
        h = _HEADING.match(line)
        if h:
            s = Section(no, len(h[1]), h[2], line[h.end(1):].strip())
            sections.append(s)
        s.lines.append((no, line))
        if line.strip().startswith("```"):
            fence, table, inside = [], None, False
            s.fences.append(fence)
            s.blocks.append(("程式碼區塊 " + line.strip()[3:], no))
            continue
        s.prose.append(line)
        if h or not line.strip():
            table, inside = None, False
        elif line.startswith("|"):
            if table is None:
                table, inside = [], False
                s.blocks.append((table, no))
            table.append(_CODE.sub("", line).strip().strip("|").count("|") + 1)      # 這一列幾欄
        elif _ITEM.match(line):
            i = _ITEM.match(line)
            table, inside = None, True
            s.blocks.append((f"清單「{i[2]}」" + ("（縮排）" if i[1] else ""), no))
        elif not inside:
            table, inside = None, True
            s.blocks.append(("段落", no))
    for s in sections:
        s.blocks = [(k if isinstance(k, str) else f"表格 {len(k)} 列、每列 {'／'.join(map(str, sorted(set(k))))} 欄", no) for k, no in s.blocks]
    return [s for s in sections if s.level or any(x.strip() for x in s.prose)]


def difference(zh, en):
    """兩個 Counter 差在哪；一樣＝空字串"""
    show = lambda c: "、".join(f"「{k}」" + (f"×{n}" if n > 1 else "") for k, n in sorted(c.items()))
    more = [("只有中文有", zh - en), ("只有英文有", en - zh)]
    return "；".join(f"{who} {show(c)}" for who, c in more if c)


def pair(zh, en):
    """標題對得上的那幾節，一節中文配一節英文"""
    return list(takewhile(lambda p: (p[0].level, p[0].number) == (p[1].level, p[1].number), zip(zh, en)))


def compare(zh, en):
    """看得出來的差別（第 1–5 項）：[(哪一節, 差什麼)]"""
    out, pairs = [], pair(zh, en)
    if not len(pairs) == len(zh) == len(en):
        at = [f"第 {side[len(pairs)].line} 行「{'#' * side[len(pairs)].level} {side[len(pairs)].title}」" if len(pairs) < len(side) else "到這裡就沒有了" for side in (zh, en)]
        out.append((None, f"標題的編號或層級對不上：中文{at[0]}，英文{at[1]}。這一節之後的先不比"))
    for a, b in pairs:
        kinds = [[k for k, _ in s.blocks] for s in (a, b)]
        if kinds[0] != kinds[1]:
            i = next(i for i, (x, y) in enumerate(zip_longest(*kinds)) if x != y)
            at = [f"第 {s.blocks[i][1]} 行是{s.blocks[i][0]}" if i < len(s.blocks) else "沒有了" for s in (a, b)]
            out.append((a, f"段落、清單、表格的先後對不上，從第 {i + 1} 塊開始：中文{at[0]}，英文{at[1]}"))
        d = difference(a.codes(True), b.codes(False))
        if d:
            out.append((a, "反引號裡的字：" + d))
        for x, y in zip(a.fences, b.fences):
            for p, q in zip_longest(x, y, fillvalue=(None, "")):
                if english(p[1]) != squeeze(q[1]):
                    out.append((a, f"程式碼區塊：中文第 {p[0] or '—'} 行 {english(p[1]) or '（沒有）'!r}\n      英文第 {q[0] or '—'} 行 {squeeze(q[1]) or '（沒有）'!r}"))
        d = difference(a.numbers(), b.numbers())
        if d:
            out.append((a, "數字：" + d))
    return out


def unchecked(zh, en, marks):
    """上次對過之後又改過的（第 6 項）：[(哪一節, 誰改過)]"""
    old, out = {name: (a, b) for a, b, name in _MARK.findall(marks)}, []
    for a, b in pair(zh, en):
        was = old.get(b.key, ("", ""))
        who = [w for w, x, y in (("中文", a.stamp(), was[0]), ("英文", b.stamp(), was[1])) if x != y]
        if who:
            out.append((a, "、".join(who) + "改過，還沒對過" if b.key in old else "還沒對過"))
    return out


def main(args):
    stamp, files = "--stamp" in args, [a for a in args if not a.startswith("--")]
    here = Path(__file__).resolve().parent
    if len(files) not in (0, 2) or any(a.startswith("--") and a != "--stamp" for a in args):
        print(__doc__)
        return 2
    paths = [Path(f) for f in files] or [here / "protocol-v4.md", here / "protocol-v4.en.md"]
    try:
        texts = [p.read_text(encoding="utf-8") for p in paths]
    except OSError as e:
        print(f"讀不到檔案：{e}")
        return 2
    stamped = _STAMP.search(texts[1])
    body = texts[1][:stamped.start()] if stamped else texts[1]
    # 不比的那一段換成一樣多的空行：印出來的行號才對
    zh, en = read(texts[0]), read(_EN_ONLY.sub(lambda m: "\n" * m.group().count("\n"), body))
    found, changed = compare(zh, en), unchecked(zh, en, stamped[1] if stamped else "")
    if stamp and not found:
        marks = "".join(f"{a.stamp()} {b.stamp()} {b.key}\n" for a, b in pair(zh, en))
        paths[1].write_text(body.rstrip("\n") + "\n\n<!-- check_sync\n" + marks + "-->\n", encoding="utf-8")
        print(f"記下了：{len(zh)} 節。" + (f"這次放行的 {len(changed)} 節，兩邊都看過了嗎：" + "；".join(f"{s.name}（{who}）" for s, who in changed) if changed else "都沒有改過"))
        return 0
    if stamp:
        print("有看得出來的差別，先不記：")
    for s, what in found + changed:
        print(f"✗ {s.name}（中文第 {s.line} 行起）：{what}" if s else f"✗ {what}")
    if changed:
        print("「還沒對過」的：另一邊也看過、意思一樣了，再加 --stamp 跑一次")
    print(f"兩份對不起來：{len(found) + len(changed)} 處" if found or changed else f"兩份一致：{len(zh)} 節")
    return 1 if found or changed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
