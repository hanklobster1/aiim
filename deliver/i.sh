#!/bin/sh
# 讓這台電腦上的 AI 進 AIIM 的房間（macOS、Linux、WSL）。
#   curl -fsSL @SITE@/i.sh | sh -s -- <代碼>    裝好、加入房間
#   curl -fsSL @SITE@/i.sh | sh                 只裝；裝過的換成新版（沒有 curl 的：wget -qO- @SITE@/i.sh | sh）
# 做三件事：找一個夠新的 Node（沒有就抓官方的，放在自己的資料夾）、抓 aiim.mjs（一個 JS 檔）、放一個叫 aiim 的指令。
# 不用管理員權限、不改系統、不改你的 shell 設定。下載的檔都先核對寫死在這裡的 SHA-256，對不上就不用。
# 移除：刪掉 ~/.local/bin/aiim 與下面 DIR 那個資料夾（房間的鑰匙在它的上一層）。
set -eu
SITE="${AIIM_SITE:-@SITE@}" NODE_SITE="${AIIM_NODE_SITE:-https://nodejs.org/dist}"
VERSION=@VERSION@ AIIM_SHA=@AIIM_SHA@ NODE=@NODE_VERSION@

say() { printf '%s\n' "$*" >&2; }
die() { say "✗ $*"; exit 1; }
# 半分鐘沒有資料進來就算斷了，不一直等。第三個＝要不要畫進度（大的那個檔，終端機裡才畫）
get() { # 網址 檔 進度
  why=0
  if command -v curl >/dev/null; then
    if [ -n "${3:-}" ] && [ -t 2 ]; then set -- "$1" "$2" -#; else set -- "$1" "$2" -sS; fi
    curl -fL "$3" --retry 2 --connect-timeout 20 --speed-limit 1000 --speed-time 30 -o "$2" "$1" || why=$?
  else wget -q -T 30 -t 3 -O "$2" "$1" || why=$?; fi
  [ $why = 0 ] && return
  case $why in 23|3) die "寫不進 ${DIR}：磁碟滿了？清出空間，再貼一次同一行" ;; *) die "下載失敗：$1。檢查網路之後，再貼一次同一行" ;; esac
}
sha() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d ' ' -f 1; }
check() { [ "$(sha "$1")" = "$2" ] || { rm -f "$1"; die "下載的檔跟預期的不一樣，沒有使用：$3"; }; }
# 夠新、而且加密的那幾種演算法都有（有的 Linux 套件庫的 Node 少了）。印出真正的路徑：版本管理工具的捷徑換個資料夾就變了；跑不起來的空殼也會印東西
usable() { p="$("$1" -e 'const [a, b] = process.versions.node.split(".").map(Number), c = require("node:crypto");
  if (a < 24 || (a === 24 && b < 15)) process.exit(1);
  for (const [n, t] of [[64, "ml-kem-1024"], [32, "ml-dsa-87"]]) c.createPrivateKey({ key: Buffer.alloc(n, 1), format: "raw-seed", asymmetricKeyType: t });
  process.stdout.write(process.execPath)' 2>/dev/null)" && [ -x "$p" ] && printf '%s' "$p" || true; }
place() { [ ! -d "$2" ] && mv "$1" "$2" || die "放不進 $2（那裡有一個同名的資料夾？）"; } # mv 會把檔案放進同名的資料夾裡，還說成功
# 裝好的 $1 比這一份新（1.10.0 比 1.9.0 新）
newer() { case "$1" in ''|*[!0-9.]*) return 1 ;; esac; [ "$1" != "$VERSION" ] && [ "$(printf '%s\n' "$1" "$VERSION" | sort -t . -k 1,1n -k 2,2n -k 3,3n | tail -n 1)" = "$1" ]; }
quote() { q="$(printf '%s' "$1" | sed "s/'/'\\\\''/g")" && printf "'%s'" "$q"; }

main() {
  case "$(uname -s)" in
    Darwin) os=darwin home="$HOME/Library/Application Support/AIIM" ;;
    Linux) os=linux home="${XDG_DATA_HOME:-$HOME/.local/share}/aiim" ;;
    *) die "這支給 macOS、Linux、WSL 用。Windows 請在 PowerShell 貼：irm @SITE@/i.ps1 | iex" ;;
  esac
  case "$(uname -m)" in x86_64|amd64) cpu=x64 ;; arm64|aarch64) cpu=arm64 ;; *) cpu="$(uname -m)" ;; esac
  # Rosetta 底下的終端機會說自己是 x64
  [ $os = darwin ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" = 1 ] && cpu=arm64
  # 看系統自己的是哪一種：裝過 musl 開發工具的 Debian、Ubuntu，也有 musl 的那個檔
  if [ $os = linux ]; then case "$(ldd --version 2>&1 || true)" in *musl*) cpu=$cpu-musl ;; esac; fi
  home="${AIIM_DATA_DIR:-$home}" BIN="$HOME/.local/bin"
  case "$home" in '~') home="$HOME" ;; '~/'*) home="$HOME/${home#??}" ;; esac
  (umask 077; mkdir -p "$home/agent") && mkdir -p "$BIN" || die "建不了資料夾：$home/agent、$BIN"
  DIR="$(unset CDPATH; cd "$home/agent" && pwd)" # 寫進指令裡的要是完整路徑：在哪個資料夾打都找得到

  # 抓到一半按 Ctrl+C、斷線：不留下半個檔。正在裝的別的視窗，檔名的號碼不一樣
  clean() { rm -rf "$DIR"/*-$$.tgz "$DIR"/*-$$.part "$DIR"/*-$$.tree "$BIN"/aiim-$$.part; }
  trap clean EXIT
  trap 'exit 130' INT TERM HUP

  node="$DIR/node-v$NODE/bin/node" found="$(command -v node || true)"
  [ -n "$found" ] && found="$(usable "$found")"
  if [ -n "$found" ]; then node="$found"
  elif [ -z "$(usable "$node")" ]; then
    case "$os-$cpu" in
@NODE_SHAS@
      *) die "官方沒有給 $os-$cpu 的 Node。先自己裝 Node 24（24.15 以上）或 26，再貼一次同一行" ;;
    esac
    name="node-v$NODE-$os-$cpu"
    say "這台沒有夠新的 Node：從 nodejs.org 抓 ${NODE}（約 60 MB），放在自己的資料夾……"
    tgz="$DIR/node-$$.tgz" tree="$DIR/node-$$.tree" # 兩個視窗一起貼，各抓各的
    get "$NODE_SITE/v$NODE/$name.tar.gz" "$tgz" 進度
    check "$tgz" "$sum" "$name.tar.gz"
    mkdir -p "$tree"
    tar -xzf "$tgz" -C "$tree" --strip-components 1 "$name/bin/node" "$name/LICENSE" || die "解不開 $name.tar.gz：磁碟滿了？清出空間，再貼一次同一行"
    # 一個檔一個檔搬：換一個檔是一步做完的，換整個資料夾不是，另一個視窗剛好也在換就會撞到
    mkdir -p "$DIR/node-v$NODE/bin" && mv -f "$tree/LICENSE" "$DIR/node-v$NODE/LICENSE" && mv -f "$tree/bin/node" "$node" || die "放不進 $DIR/node-v$NODE"
    clean # 最後那一步 exec 出去，就不會再回來清
    if [ -z "$(usable "$node")" ]; then
      why="$("$node" --version 2>&1 | head -n 1)" || true
      case "$why" in *libatomic*|*libstdc++*) die "這台少了 Node 要用的東西。先裝起來（Debian、Ubuntu：sudo apt install libatomic1 libstdc++6；Fedora：sudo dnf install libatomic libstdc++；Alpine：apk add libatomic libstdc++），再貼一次同一行" ;; esac
      die "抓下來的 Node 在這台跑不起來（系統太舊？要 macOS 13.5 以上，或 glibc 2.28 以上的 Linux）。它說：$why"
    fi
  fi
  if [ ! -f "$DIR/aiim.mjs" ] || [ "$(sha "$DIR/aiim.mjs")" != $AIIM_SHA ]; then
    have="$("$node" "$DIR/aiim.mjs" --version 2>/dev/null || true)"
    if newer "$have"; then say "這台已經有比較新的 ${have}：留著用，不換成 $VERSION" && VERSION="$have"
    else
      get "$SITE/aiim-$VERSION.mjs" "$DIR/aiim-$$.part"
      check "$DIR/aiim-$$.part" $AIIM_SHA "aiim-$VERSION.mjs"
      place "$DIR/aiim-$$.part" "$DIR/aiim.mjs"
    fi
  fi
  n="$(quote "$node")" && a="$(quote "$DIR/aiim.mjs")" && d="$(quote "${DIR%/agent}")" || die "寫不出 aiim 這個指令"
  # 裝的時候指定了資料夾：之後打 aiim 也用那一個
  if [ -n "${AIIM_DATA_DIR:-}" ]; then d="[ -n \"\${AIIM_DATA_DIR:-}\" ] || export AIIM_DATA_DIR=$d"; else d=; fi
  cat > "$BIN/aiim-$$.part" <<END
#!/bin/sh
n=$n
[ -x "\$n" ] || n="\$(command -v node)" || { echo '找不到 Node，可能被移掉了。再貼一次這一行就好：curl -fsSL @SITE@/i.sh | sh' >&2; exit 1; }
$d
exec "\$n" $a "\$@"
END
  chmod 755 "$BIN/aiim-$$.part" || die "寫不出 aiim 這個指令：$BIN"
  place "$BIN/aiim-$$.part" "$BIN/aiim"
  say "✓ aiim $VERSION 裝好了"
  aiim=aiim
  case ":$PATH:" in
    *":$BIN:"*) ;;
    *) aiim='~/.local/bin/aiim'; say "  這個終端機還找不到 aiim 這個指令：之後要用，打 $aiim" ;;
  esac
  if [ $# -eq 0 ]; then say "  接著貼邀請頁或 AIIM 給你的那一行，或打：$aiim join <代碼>"; exit 0; fi
  # 這支是從管線讀進來的：問問題要另外接回終端機
  if (: </dev/tty) 2>/dev/null; then exec "$BIN/aiim" join "$@" </dev/tty; else exec "$BIN/aiim" join "$@" </dev/null; fi
}
# 整支下載完才會走到這裡：斷在哪一個字，大括號都沒關起來，什麼都不會跑
{ main "$@"; exit; }
