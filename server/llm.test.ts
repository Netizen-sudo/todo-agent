import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";

/**
 * 用本地假服务代替真实模型，验证「模型兜底」这条路径本身是通的：
 * 请求格式、JSON 解析、字段映射都不会因为网络或密钥原因被漏测。
 * 两个用例共用一个服务，否则第二次 import 会命中模块缓存，拿到上一个测试的地址。
 */
async function startFakeModel(t: TestContext) {
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;

    // 请求里带 INVALID 就回一个协议外的结果，用来验证坏数据的兜底。
    const content = body.includes("INVALID")
      ? JSON.stringify({ op: "dance", target: "x" })
      : JSON.stringify({
          op: "add",
          title: "收拾房间",
          subtasks: ["扫地", "拖地"],
          dueDate: "2026-12-02",
          priority: "high",
        });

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

  process.env.MODEL_API_KEY = "test-key";
  process.env.MODEL_BASE_URL = `http://127.0.0.1:${port}/v1`;
  process.env.MODEL_NAME = "test-model";

  // 必须在设置好环境变量之后再 import：model.ts 在模块加载时读取配置。
  const { askModel } = await import("./llm.ts");
  return askModel;
}

test("模型兜底路径：合法 JSON 映射成意图，坏数据安静返回 undefined", async (t) => {
  const askModel = await startFakeModel(t);

  const intent = await askModel(
    [{ role: "user", content: "收拾房间，要扫地、拖地" }],
    [],
    "2026-11-26",
  );

  assert.equal(intent?.op, "add");
  if (intent?.op !== "add") return;
  assert.equal(intent.title, "收拾房间");
  assert.deepEqual(intent.subtasks, ["扫地", "拖地"]);
  assert.equal(intent.dueDate, "2026-12-02");
  assert.equal(intent.priority, "high");

  // 同一个服务回一个协议外的结果，验证坏数据的兜底。
  const broken = await askModel([{ role: "user", content: "INVALID" }], [], "2026-11-26");
  assert.equal(broken, undefined);
});
