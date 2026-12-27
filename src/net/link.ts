// 一條 WebSocket：連、心跳、斷。只管管線，不懂內容。
import http from "node:http";
import https from "node:https";
import WebSocket from "ws";

const PING_EVERY = 30_000;
const PONG_WITHIN = 15_000;

export interface LinkEvents {
  text(frame: string): void;
  /** 斷了，只叫一次。升級就被擋的帶 HTTP 狀態碼與標頭；replaced＝這一席在別處連上，伺服器把這條關掉 */
  down(why: string, status?: number, header?: (name: string) => string | undefined, replaced?: boolean): void;
}
export interface Link {
  readonly open: boolean;
  send(frame: string, done?: (e?: Error) => void): void;
  close(why: string): void;
}

export function dial(relay: URL, path: string, headers: Record<string, string>, ev: LinkEvents): Link {
  const url = relay.origin.replace(/^http/, "ws") + relay.pathname.replace(/\/+$/, "") + path;
  // agent 要明講：ws 自己開的連線不看系統的代理設定（--use-env-proxy 管的是這兩個）
  const agent = relay.protocol === "https:" ? https.globalAgent : http.globalAgent;
  const s = new WebSocket(url, { headers, agent, handshakeTimeout: 20_000, perMessageDeflate: false, followRedirects: false, maxPayload: 1 << 20 });
  let ping: NodeJS.Timeout | undefined, pong: NodeJS.Timeout | undefined, ended = false;
  const end = (why: string, status?: number, header?: (name: string) => string | undefined, replaced?: boolean): void => {
    if (ended) return;
    ended = true;
    clearInterval(ping);
    clearTimeout(pong);
    s.terminate();
    ev.down(why, status, header, replaced);
  };
  s.on("open", () => {
    // 半死的連線（對方不見了、本機的 TCP 還不知道）：沒有回音就當斷了
    ping = setInterval(() => {
      s.ping();
      clearTimeout(pong);
      pong = setTimeout(() => end(`心跳逾時（${PONG_WITHIN / 1000} 秒沒有 pong）`), PONG_WITHIN);
    }, PING_EVERY);
  });
  s.on("pong", () => clearTimeout(pong));
  s.on("message", (data, isBinary) => { if (!isBinary && !ended) ev.text(data.toString()); });
  s.on("unexpected-response", (_req, res) => {
    res.resume();
    end(`升級被擋（HTTP ${res.statusCode}）`, res.statusCode, (n) => { const v = res.headers[n]; return Array.isArray(v) ? v[0] : v; });
  });
  s.on("error", (e) => end(e.message));
  s.on("close", (code, reason) => {
    const why = reason.toString().split("\n")[0]!.trim().slice(0, 60);
    end(`close=${code} ${why}`.trim(), undefined, undefined, code === 4002 && why === "replaced by new connection");
  });
  return {
    get open() { return !ended && s.readyState === WebSocket.OPEN; },
    send: (frame, done) => s.send(frame, (e) => done?.(e ?? undefined)),
    close: end,
  };
}
