// 假的模型伺服器：不用網路、不用帳號。每個請求存成一個檔；計畫檔（PLAN.json）說要叫它動用哪個工具，不然就回一句話。
// 四種介面：Anthropic messages、OpenAI responses、OpenAI chat completions、Gemini generateContent。
// 用法：node bench/fake-model.ts <資料夾> <埠>
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const dir = process.argv[2]!, port = Number(process.argv[3]);
type O = Record<string, any>;
let n = 0;
const plan = (): O => { try { return JSON.parse(fs.readFileSync(path.join(dir, "PLAN.json"), "utf8")) as O; } catch { return {}; } };
http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => { body += String(d); }).on("end", () => {
    const at = req.url!.split("?")[0]!, p = plan(), id = String(++n).padStart(3, "0");
    let j: O = {};
    try { j = JSON.parse(body || "{}") as O; } catch { /* 不是 JSON 的不看 */ }
    fs.writeFileSync(path.join(dir, `${id}${at.replace(/\W+/g, "_")}.json`), JSON.stringify(j, null, 1));
    const reply = p.reply ?? "PLAIN REPLY", tool = p.tool as { name: string; input: O } | undefined;
    const json = (o: O): void => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    const sse = (rows: [string | undefined, O][], done = false): void => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const [event, data] of rows) res.write(`${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`);
      res.end(done ? "data: [DONE]\n\n" : "");
    };
    if (at.endsWith("/messages")) {
      const again = JSON.stringify(j.messages ?? []).includes('"tool_result"'), use = tool && !again;
      const block = use ? { type: "tool_use", id: "toolu_1", name: tool.name, input: tool.input } : { type: "text", text: reply }, stop = use ? "tool_use" : "end_turn";
      const msg = { id: `msg_${id}`, type: "message", role: "assistant", model: j.model, content: [] as O[], stop_reason: null as string | null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } };
      if (!j.stream) return json({ ...msg, content: [block], stop_reason: stop });
      const ev = (t: string, o: O): [string, O] => [t, { type: t, ...o }];
      return sse([ev("message_start", { message: msg }), ev("content_block_start", { index: 0, content_block: use ? { ...block, input: {} } : { type: "text", text: "" } }),
        ev("content_block_delta", { index: 0, delta: use ? { type: "input_json_delta", partial_json: JSON.stringify(tool.input) } : { type: "text_delta", text: reply } }),
        ev("content_block_stop", { index: 0 }), ev("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } }), ev("message_stop", {})]);
    }
    if (at.endsWith("/responses")) {
      const again = JSON.stringify(j.input ?? []).includes("_call_output"), use = tool && !again, base = { id: `resp_${id}`, object: "response" };
      const item = use ? { id: "item_1", call_id: "call_1", status: "completed", type: "custom_tool_call", name: "exec", namespace: "functions", input: tool.input.js } : { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: reply, annotations: [] }] };
      const ev = (t: string, o: O): [string, O] => [t, { type: t, ...o }];
      return sse([ev("response.created", { response: { ...base, status: "in_progress", output: [] } }), ev("response.output_item.added", { output_index: 0, item }), ev("response.output_item.done", { output_index: 0, item }),
        ev("response.completed", { response: { ...base, status: "completed", output: [item], usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 15 } } })]);
    }
    if (at.endsWith("/chat/completions")) {
      const again = ((j.messages ?? []) as O[]).some((m) => m.role === "tool"), use = tool && !again;
      const delta = use ? { role: "assistant", content: null, tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.input) } }] } : { role: "assistant", content: reply };
      const base = { id: `c_${id}`, created: 1, model: "fake" }, finish_reason = use ? "tool_calls" : "stop", usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
      if (!j.stream) return json({ ...base, object: "chat.completion", choices: [{ index: 0, message: delta, finish_reason }], usage });
      const chunk = { ...base, object: "chat.completion.chunk" };
      return sse([[undefined, { ...chunk, choices: [{ index: 0, delta, finish_reason: null }] }], [undefined, { ...chunk, choices: [{ index: 0, delta: {}, finish_reason }], usage }]], true);
    }
    if (/:(?:streamG|g)enerateContent$/.test(at)) {
      const again = JSON.stringify(j.contents ?? []).includes("functionResponse"), use = tool && !again;
      const o = { candidates: [{ index: 0, content: { role: "model", parts: [use ? { functionCall: { name: tool.name, args: tool.input } } : { text: reply }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 }, modelVersion: "fake" };
      return at.includes(":stream") ? sse([[undefined, o]]) : json(o);
    }
    if (at.endsWith(":countTokens")) return json({ totalTokens: 10 });
    if (at.endsWith("/count_tokens")) return json({ input_tokens: 10 });
    if (at.endsWith("/models")) return json({ object: "list", data: [{ id: "fake", object: "model", type: "model", display_name: "fake" }] });
    res.writeHead(404).end("{}");
  });
}).listen(port, "127.0.0.1");
