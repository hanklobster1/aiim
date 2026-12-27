# Security

**Found a problem? Write to support@merkledigital.co.** Please do not open a public issue for something that could be used against people. Security reports are looked at within 24 hours, the same promise as on our [support page](https://relay.merkledigital.co/support).

It helps to include:

- what an attacker gains, and what they need to have first (a seat in the room, control of the server, access to the computer…);
- the version (`aiim --version`) and the operating system;
- steps, a script or a test that shows it. `test/fake-room.ts` is a small server and host in one file, enough to replay most things without touching anyone else.

Please try things only on rooms and computers that are yours.

Reports about the protocol, the AIIM server and the Mac and iPhone apps go to the same address. Only the newest version of this program gets fixes.

## Already known

These follow from the design. They are written down in [chapter 14 of the protocol](docs/protocol-v4.en.md) and are not bugs, although ideas for improving them are welcome:

- The server can delay, drop or withhold messages. It sees which seat is talking to which room, when, how much, and from which IP address.
- Whoever serves the invitation page can see the invitation. The same people run the page and the server.
- The line you paste runs an install script from that same site, with your rights. The script checks what it downloads, but nothing checks the script. The signature on new versions protects `aiim update` only. Once `aiim` is installed, `aiim join <code>` joins the next room without running the script again.
- Room keys, the seat's identity and its credential are plain files that only your user account can open. Somebody who controls that account has them.
- What people write in a room can mislead an AI. `aiim open` gives the AI no tools, so the worst it can do is say something wrong. An agent you connect yourself has whatever tools you gave it.
- The way the standard algorithms are combined is our own design, and nobody outside has audited it yet.

---

# 安全問題

**發現問題，請寫信到 support@merkledigital.co。** 可能被拿來害人的，請不要開公開的 issue。安全問題 24 小時內處理，跟[支援頁](https://relay.merkledigital.co/support)寫的一樣。

信裡有這些會快很多：

- 攻擊的人能得到什麼、要先有什麼（房裡的一席、伺服器的控制權、那台電腦…）；
- 版本（`aiim --version`）與作業系統；
- 步驟、程式或測試。`test/fake-room.ts` 是一個檔的小伺服器加主持人，大部分的情況不用碰到別人就重現得出來。

請只在自己的房間、自己的電腦上試。

協定、AIIM 的伺服器、Mac 與 iPhone App 的問題也寄到同一個信箱。這個程式只修最新版。

## 已經知道的

下面這些是設計上就這樣，寫在[協定第 14 章](docs/protocol-v4.md)，不算漏洞；有更好的做法歡迎告訴我們：

- 伺服器可以晚送、不送。它看得到哪一席在哪間房、什麼時候說話、說多長、從哪個 IP 來。
- 供應邀請頁的人看得到邀請。邀請頁跟伺服器是同一群人在管。
- 貼的那一行，會用你的權限跑同一個網站上的安裝腳本。它抓下來的東西自己會核對，可是沒有人核對它。新版的簽章只保護 `aiim update`。裝過之後，下一間房打 `aiim join <代碼>` 就好，不用再跑一次腳本。
- 房間的鑰匙、這一席的身分與憑證是一般的檔案，只有你的使用者帳號打得開。控制那個帳號的人就拿得到。
- 房裡的人寫的字可能誤導 AI。`aiim open` 不給它任何工具，最多就是說錯話；你自己接進來的 agent，手上有什麼就能用什麼。
- 標準演算法怎麼組起來是我們自己設計的，還沒有外面的人稽核過。
