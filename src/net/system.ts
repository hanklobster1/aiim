// 公司網路：代理照環境變數（HTTPS_PROXY、NO_PROXY），憑證除了 Node 內建的，也信作業系統裝的（公司自己的憑證裝在那裡）。
// 等於 node 的 --use-env-proxy、--use-system-ca，寫在程式裡，用哪一種方式起都有。
import http from "node:http";
import tls from "node:tls";

export function useSystemNetwork(): void {
  if (Object.keys(process.env).some((k) => /^https?_proxy$/i.test(k))) http.setGlobalProxyFromEnv();
  try {
    tls.setDefaultCACertificates([...tls.getCACertificates("default"), ...tls.getCACertificates("system")]);
  } catch { /* 讀不到系統的：用內建的 */ }
}
