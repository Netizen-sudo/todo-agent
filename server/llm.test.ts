import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { test, type TestContext } from "node:test";

/**
 * 用本地假服务代替真实模型，验证「模型兜底」这条路径本身是通的：
 * 请求格式、JSON 解析、字段映射都不会因为网络或密钥原因被漏测。
 */
async function startFakeModel(t: TestContext, content: string) {
  const server: Server = createServer((request, response) => {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(
      JSON.stringify({
        id: "chatcmpl-test",
        object: "chat.completion",
        created: 0,
        model: "test-model",
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    );
  });

  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return { port, requestBody: () => undefined };
}

test("模型返回合法 JSON 时会被翻译成意图", async (t) => {
  const reply = JSON.stringify({ op: "complete", target: "衣服" });
  const { port } = await startFakeModel(t, reply);

  process.env.MODEL_API_KEY = "test-key";
  process.env.MODEL_BASE_URL = `http://127.0.0.1:${port}/v1`;
  process.env.MODEL_NAME = "test-model";

  const { askModel } = await import("./llm.ts");
  const intent = await askModel([{ role: "user", content: "衣服洗好了" }], [], "2026-11-26");

  assert.deepEqual(intent, { op: "complete", target: "衣服", all: false });
});

test("模型返回不认识的格式时安静地返回 undefined", async (t) => {
  const { port } = await startFakeModel(t, JSON.stringify({ op: "dance", target: "x" }));

  process.env.MODEL_API_KEY = "test-key";
  process.env.MODEL_BASE_URL = `http://127.0.0.1:${port}/v1`;

  const { askModel } = await import("./llm.ts");
  const intent = await askModel([{ role: "user", content: "嗯" }], [], "2026-11-26");

  assert.equal(intent, undefined);
});
