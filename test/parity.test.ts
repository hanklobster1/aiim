// 錄下來的題目與 Swift 的答案（bench/differential.ts --record）。
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import type { Json } from "../src/bytes.ts";
import { answer, normalize } from "./parity.ts";

process.env.TZ = "Asia/Taipei"; // 給模型看的訊息寫著這台的時間，錄的時候在台北
const dir = new URL("./fixtures/", import.meta.url);
for (const file of fs.readdirSync(dir).filter((f) => /^parity-.*\.json$/.test(f))) {
  const kind = file.slice(7, -5);
  test(`跟 Swift 一樣：${kind}`, async () => {
    for (const [i, { q, a }] of (JSON.parse(fs.readFileSync(new URL(file, dir), "utf8")) as { q: Json; a: unknown }[]).entries()) {
      const ours = await answer(q);
      assert.deepEqual(ours, normalize(kind, a, ours), `${kind} 第 ${i} 題`);
    }
  });
}
