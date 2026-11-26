import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createReply } from "./agent.ts";
import { createApp } from "./app.ts";
import { createJsonTaskStore } from "./task-store.ts";
import type { ChatMessage } from "../shared/chat.ts";

async function startAgent(t: TestContext, fixedNow?: Date) {
  const directory = await mkdtemp(join(tmpdir(), "todo-agent-dialog-"));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const filename = join(directory, "tasks.json");
  const store = createJsonTaskStore(filename);
  // allowModel: false 让规则引擎单独接受测试，不依赖网络和密钥。
  const app = createApp({
    tasks: store,
    reply: createReply(store, { allowModel: false, now: fixedNow ? () => fixedNow : undefined }),
  });

  const server = app.listen(0, "127.0.0.1");
  t.after(() => server[Symbol.asyncDispose]());
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;

  const messages: ChatMessage[] = [];
  async function say(content: string) {
    messages.push({ role: "user", content });
    const response = await fetch(`http://127.0.0.1:${port}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages }),
    });
    const body = (await response.json()) as { reply: string };
    messages.push({ role: "assistant", content: body.reply });
    return body.reply;
  }

  return { say, store, filename, messages };
}

function titles(store: ReturnType<typeof createJsonTaskStore>) {
  return store.list().map((task) => task.title);
}

test("仓库首页的验收对话可以完整走通", async (t) => {
  const { say, store } = await startAgent(t);

  assert.match(await say("帮我记一下买牛奶"), /买牛奶/);
  assert.deepEqual(titles(store), ["买牛奶"]);

  assert.match(await say("再记一条取快递"), /取快递/);
  assert.deepEqual(titles(store), ["买牛奶", "取快递"]);

  const listed = await say("我有哪些任务？");
  assert.match(listed, /买牛奶/);
  assert.match(listed, /取快递/);
  assert.match(listed, /○/);

  assert.match(await say("牛奶买好了"), /完成/);
  const afterComplete = store.list();
  assert.equal(afterComplete.find((task) => task.title === "买牛奶")?.done, true);
  assert.equal(afterComplete.find((task) => task.title === "取快递")?.done, false);

  assert.match(await say("取快递这条删掉吧"), /删除/);
  assert.deepEqual(titles(store), ["买牛奶"]);

  const remaining = await say("再给我看看清单");
  assert.match(remaining, /买牛奶/);
  assert.doesNotMatch(remaining, /取快递/);
});

test("任务写入本地清单，重新打开仍然是同样的数据", async (t) => {
  const { say, filename } = await startAgent(t);
  await say("帮我记一下买牛奶");

  // 用同一个文件新建一个 store，模拟服务重启。
  assert.deepEqual(titles(createJsonTaskStore(filename)), ["买牛奶"]);
});

test("多条任务都匹配时先反问，再按序号执行", async (t) => {
  const { say, store } = await startAgent(t);
  await say("帮我记一下取快递");
  await say("帮我记一下寄快递");

  const asked = await say("快递弄完了");
  assert.match(asked, /对得上/);
  assert.match(asked, /1\. 取快递/);
  assert.match(asked, /2\. 寄快递/);

  const done = await say("2");
  assert.match(done, /寄快递/);
  assert.equal(store.list().find((task) => task.title === "寄快递")?.done, true);
  assert.equal(store.list().find((task) => task.title === "取快递")?.done, false);
});

test("反问之后可以取消操作", async (t) => {
  const { say, store } = await startAgent(t);
  await say("帮我记一下取快递");
  await say("帮我记一下寄快递");
  await say("快递删掉了");

  assert.match(await say("取消"), /不操作/);
  assert.equal(store.list().length, 2);
});

test("找不到对应任务时给出提示，而不是误改其他任务", async (t) => {
  const { say, store } = await startAgent(t);
  await say("帮我记一下买牛奶");

  const reply = await say("冰箱除霜做完了");
  assert.match(reply, /没有找到/);
  assert.equal(store.list()[0].done, false);
});

test("空清单也能正常回答", async (t) => {
  const { say } = await startAgent(t);
  assert.match(await say("我有哪些任务？"), /空的/);
});

test("能识别日期并回答今天到期的任务", async (t) => {
  const { say, store } = await startAgent(t);
  await say("帮我记一下开会，今天到期");
  await say("帮我记一下交周报，明天到期");

  const todayTask = store.list().find((task) => task.title === "开会");
  assert.ok(todayTask?.dueDate);

  const listed = await say("今天有哪些任务到期？");
  assert.match(listed, /开会/);
  assert.doesNotMatch(listed, /交周报/);
});

test("重复记同一件事不会产生两条任务", async (t) => {
  const { say, store } = await startAgent(t);
  await say("帮我记一下买牛奶");
  assert.match(await say("记一下买牛奶"), /已经有/);
  assert.equal(store.list().length, 1);
});

test("可以说「都做完了」一次完成全部待办", async (t) => {
  const { say, store } = await startAgent(t);
  await say("帮我记一下买牛奶");
  await say("帮我记一下取快递");

  assert.match(await say("都做完了"), /2 条/);
  assert.equal(
    store.list().every((task) => task.done),
    true,
  );
});

test("可以批量删除已完成的任务", async (t) => {
  const { say, store } = await startAgent(t);
  await say("帮我记一下买牛奶");
  await say("帮我记一下取快递");
  await say("牛奶买好了");

  assert.match(await say("把已完成的都删了"), /1 条/);
  assert.deepEqual(titles(store), ["取快递"]);
});

test("可以修改任务的到期时间和标题", async (t) => {
  const { say, store } = await startAgent(t);
  await say("帮我记一下交周报");

  assert.match(await say("把交周报改成明天"), /更新/);
  assert.ok(store.list()[0].dueDate);

  assert.match(await say("把交周报改成交月报"), /更新/);
  assert.equal(store.list()[0].title, "交月报");
});

test("闲聊和无法理解的话会得到引导", async (t) => {
  const { say, store } = await startAgent(t);
  assert.match(await say("你好"), /小明/);
  assert.match(await say("帮我把冰箱搬走"), /没太明白|没有找到/);
  assert.equal(store.list().length, 0);
});

test("可以用「包括」把一件事拆成子任务，清单里按层级展示", async (t) => {
  const { say, store } = await startAgent(t);

  const created = await say("帮我记一下收拾房间，包括扫地、拖地、擦桌子");
  assert.match(created, /子任务/);

  const parent = store.list().find((task) => task.title === "收拾房间");
  assert.ok(parent);
  const children = store.list().filter((task) => task.parentId === parent.id);
  assert.deepEqual(
    children.map((task) => task.title),
    ["扫地", "拖地", "擦桌子"],
  );

  const listed = await say("我有哪些任务？");
  assert.match(listed, /└/);
  assert.match(listed, /扫地/);
});

test("子任务全部完成后，父任务自动完成", async (t) => {
  const { say, store } = await startAgent(t);
  await say("帮我记一下收拾房间，包括扫地、拖地");

  await say("扫地做完了");
  const parent = store.list().find((task) => task.title === "收拾房间");
  assert.equal(parent?.done, false);

  const finished = await say("拖地做完了");
  assert.match(finished, /父任务/);
  assert.equal(store.list().find((task) => task.title === "收拾房间")?.done, true);
});

test("完成父任务时子任务一起完成", async (t) => {
  const { say, store } = await startAgent(t);
  await say("帮我记一下收拾房间，包括扫地、拖地");

  const finished = await say("收拾房间做完了");
  assert.match(finished, /2 个子任务/);
  assert.equal(
    store.list().every((task) => task.done),
    true,
  );
});

test("删除父任务会连同子任务一起删除", async (t) => {
  const { say, store } = await startAgent(t);
  await say("帮我记一下收拾房间，包括扫地、拖地");

  const removed = await say("把收拾房间删掉");
  assert.match(removed, /2 个子任务/);
  assert.equal(store.list().length, 0);
});

test("过长的任务标题会被截断到 200 字", async (t) => {
  const { say, store } = await startAgent(t);
  await say("帮我记一下" + "买".repeat(300));
  assert.equal(store.list()[0].title.length, 200);
});

test("能识别「周五」这类说法并算出日期", async (t) => {
  // 2026-11-25 是周三，所以「周五」应该是 11-27。
  const { say, store } = await startAgent(t, new Date(2026, 10, 25, 10, 0, 0));
  await say("帮我记一下交周报，周五到期");
  assert.equal(store.list()[0].dueDate, "2026-11-27");
});

test("纯符号和语气词不会变成任务", async (t) => {
  const { say, store } = await startAgent(t);
  await say("？？？");
  await say("好的");
  assert.equal(store.list().length, 0);
});

test("可以修改任务的优先级", async (t) => {
  const { say, store } = await startAgent(t);
  await say("帮我记一下交周报");
  assert.match(await say("把交周报改成高优先级"), /高优先级/);
  assert.equal(store.list()[0].priority, "high");
});

test("「删除未完成的」删除的是未完成任务，不会误删已完成的", async (t) => {
  const { say, store } = await startAgent(t);
  await say("帮我记一下买牛奶");
  await say("帮我记一下取快递");
  await say("牛奶买好了");

  const reply = await say("把未完成的删掉");
  assert.match(reply, /未完成/);
  assert.deepEqual(titles(store), ["买牛奶"]);
  assert.equal(store.list()[0].done, true);
});

test("「删除买牛奶」这种动词前置的说法也能识别", async (t) => {
  const { say, store } = await startAgent(t);
  await say("帮我记一下买牛奶");
  await say("帮我记一下取快递");

  assert.match(await say("删除买牛奶"), /买牛奶/);
  assert.deepEqual(titles(store), ["取快递"]);
});

test("「有没有逾期的？」可以不配模型直接回答", async (t) => {
  const { say } = await startAgent(t, new Date(2026, 10, 26, 10, 0, 0));
  await say("帮我记一下交报告，3天后到期");

  // 11-29 还没到，今天（11-26）不应该有逾期任务。
  const listed = await say("有没有逾期的？");
  assert.match(listed, /没有逾期/);
});

test("「三天后」这种中文数字也能解析成日期", async (t) => {
  const { say, store } = await startAgent(t, new Date(2026, 10, 25, 10, 0, 0));
  await say("帮我记一下交报告，三天后到期");
  assert.equal(store.list()[0].title, "交报告");
  assert.equal(store.list()[0].dueDate, "2026-11-28");
});

test("「十二天后」这类两位数中文日期不会退化成个位数", async (t) => {
  const { say, store } = await startAgent(t, new Date(2026, 10, 26, 10, 0, 0));
  await say("帮我记一下交报告，十二天后到期");
  assert.equal(store.list()[0].title, "交报告");
  assert.equal(store.list()[0].dueDate, "2026-12-08");
});

test("「删除所有任务」是清空清单，不是去找一条叫「所有任务」的任务", async (t) => {
  const { say, store } = await startAgent(t);
  await say("帮我记一下买牛奶");
  await say("帮我记一下取快递");
  assert.match(await say("删除所有任务"), /清空/);
  assert.equal(store.list().length, 0);
});

test("「把没做完的删掉」等同于批量删除未完成任务", async (t) => {
  const { say, store } = await startAgent(t);
  await say("帮我记一下买牛奶");
  await say("帮我记一下取快递");
  await say("牛奶买好了");

  assert.match(await say("把没做完的删掉"), /未完成/);
  assert.deepEqual(titles(store), ["买牛奶"]);
});
