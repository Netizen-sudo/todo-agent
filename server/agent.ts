import type { ChatMessage } from "../shared/chat.ts";
import { askModel } from "./llm.ts";
import {
  formatDay,
  normalize,
  parseIntent,
  pickCandidate,
  resolveTask,
  type Intent,
} from "./nlu.ts";
import { CLARIFY_MARK, describeTask, renderCandidates, renderList } from "./render.ts";
import type { Task, TaskStore } from "./task-store.ts";

export type { ChatMessage } from "../shared/chat.ts";

const HELP = [
  "我是小明，可以帮你管理待办。你可以这样说：",
  "· 帮我记一下买牛奶，明天到期",
  "· 我有哪些任务？",
  "· 牛奶买好了",
  "· 把取快递删掉",
  "· 今天有哪些任务到期？",
].join("\n");

export interface ReplyOptions {
  /** 是否允许在规则判断不出来时调用模型。默认只有在配置了 DEEPSEEK_API_KEY 且未关闭时启用。 */
  allowModel?: boolean;
  /** 便于测试注入固定时间。 */
  now?: () => Date;
}

/**
 * 把任务清单注入智能体。模板里的 reply(messages) 拿不到任务，所以这里改成工厂函数，
 * 由 server/index.ts 把同一个 TaskStore 同时交给接口和智能体，避免智能体再走一遍 HTTP。
 */
export function createReply(tasks: TaskStore, options: ReplyOptions = {}) {
  const now = options.now ?? (() => new Date());
  const allowModel =
    options.allowModel ??
    (process.env.AGENT_LLM !== "off" && Boolean(process.env.DEEPSEEK_API_KEY));

  return async function reply(messages: ChatMessage[]): Promise<string> {
    const current = now();
    const today = formatDay(current);
    const text = (messages.at(-1)?.content ?? "").trim();
    if (!text) return HELP;

    const resumed = resumeClarification(messages, tasks, today, current);
    if (resumed !== undefined) return resumed;

    let intent = parseIntent(text, current);
    if (intent.op === "unknown" && allowModel) {
      intent = (await askModel(messages, tasks.list(), today)) ?? intent;
    }
    return respond(intent, tasks, today);
  };
}

function targetOf(intent: Intent): string | undefined {
  if (intent.op === "complete" || intent.op === "delete" || intent.op === "update")
    return intent.target;
  return undefined;
}

/**
 * 上一轮如果反问过「是哪一条」，这一轮就把用户的选择接上。
 * 候选顺序由 resolveTask 保证稳定，所以这里可以重新算一遍，不必在服务端存对话状态。
 */
function resumeClarification(
  messages: ChatMessage[],
  store: TaskStore,
  today: string,
  current: Date,
): string | undefined {
  const previous = messages.at(-2);
  const origin = messages.at(-3);
  if (!previous || previous.role !== "assistant" || !previous.content.includes(CLARIFY_MARK))
    return undefined;
  if (!origin || origin.role !== "user") return undefined;

  const answer = (messages.at(-1)?.content ?? "").trim();
  if (/^(?:取消|算了|不用了|跳过)/.test(answer)) return "好的，这次就不操作了。";

  const intent = parseIntent(origin.content, current);
  const target = targetOf(intent);
  if (target === undefined) return undefined;

  const { candidates } = resolveTask(target, store.list());
  if (candidates.length === 0) return undefined;

  const chosen = pickCandidate(answer, candidates);
  if (!chosen) return undefined;

  return respond(intent, store, today, chosen);
}

function respond(intent: Intent, store: TaskStore, today: string, explicit?: Task): string {
  switch (intent.op) {
    case "help":
      return HELP;
    case "cancel":
      return "好的，这次就不操作了。";
    case "unknown":
      return `这句我还没太明白。\n\n${HELP}`;
    case "list":
      return renderList(store.list(), intent.filter, today);
    case "add":
      return addTask(intent, store, today);
    case "complete":
      return completeTask(intent, store, today, explicit);
    case "delete":
      return deleteTask(intent, store, today, explicit);
    case "update":
      return updateTask(intent, store, today, explicit);
  }
}

function remainingNote(store: TaskStore): string {
  const pending = store.list().filter((task) => !task.done).length;
  return pending === 0 ? "清单里没有未完成的任务了。" : `还有 ${pending} 条没完成。`;
}

function notFound(target: string, candidates: Task[], store: TaskStore, today: string): string {
  if (candidates.length > 1) return renderCandidates(target, candidates, today);

  const pending = store.list().filter((task) => !task.done);
  const tail = pending.length > 0 ? `\n\n${renderList(pending, "pending", today)}` : "";
  return `清单里没有找到和「${target}」对得上的任务。${tail}`;
}

function addTask(intent: Extract<Intent, { op: "add" }>, store: TaskStore, today: string): string {
  const key = normalize(intent.title);
  const duplicate = store.list().find((task) => !task.done && normalize(task.title) === key);
  if (duplicate) return `清单里已经有「${duplicate.title}」了，这次没有重复添加。`;

  const created = store.create(intent.title, {
    dueDate: intent.dueDate,
    priority: intent.priority,
    effort: intent.effort,
  });
  const pending = store.list().filter((task) => !task.done).length;
  return `好的，已经记下「${created.title}」${describeTask(created, today)}。现在还有 ${pending} 条待办。`;
}

function completeTask(
  intent: Extract<Intent, { op: "complete" }>,
  store: TaskStore,
  today: string,
  explicit?: Task,
): string {
  if (intent.all) {
    const pending = store.list().filter((task) => !task.done);
    if (pending.length === 0) return "清单里的任务都已经完成了。";
    for (const task of pending) store.update(task.id, { done: true });
    return `好，${pending.length} 条待办都标记为完成了。`;
  }

  const found = explicit
    ? { task: explicit, candidates: [explicit] }
    : resolveTask(intent.target, store.list());
  if (!found.task) return notFound(intent.target, found.candidates, store, today);
  if (found.task.done) return `「${found.task.title}」之前就已经是完成状态了。`;

  store.update(found.task.id, { done: true });
  return `好的，「${found.task.title}」已标记为完成。${remainingNote(store)}`;
}

function deleteTask(
  intent: Extract<Intent, { op: "delete" }>,
  store: TaskStore,
  today: string,
  explicit?: Task,
): string {
  if (intent.scope === "all") {
    const all = store.list();
    if (all.length === 0) return "清单本来就是空的。";
    for (const task of all) store.remove(task.id);
    return `已清空清单，删除了 ${all.length} 条任务。`;
  }

  if (intent.scope === "completed") {
    const done = store.list().filter((task) => task.done);
    if (done.length === 0) return "清单里没有已完成的任务。";
    for (const task of done) store.remove(task.id);
    return `已删除 ${done.length} 条已完成的任务。`;
  }

  const found = explicit
    ? { task: explicit, candidates: [explicit] }
    : resolveTask(intent.target, store.list());
  if (!found.task) return notFound(intent.target, found.candidates, store, today);

  store.remove(found.task.id);
  return `好，「${found.task.title}」已删除。${remainingNote(store)}`;
}

function updateTask(
  intent: Extract<Intent, { op: "update" }>,
  store: TaskStore,
  today: string,
  explicit?: Task,
): string {
  const found = explicit
    ? { task: explicit, candidates: [explicit] }
    : resolveTask(intent.target, store.list());
  if (!found.task) return notFound(intent.target, found.candidates, store, today);

  const updated = store.update(found.task.id, intent.changes);
  if (!updated) return "这条任务已经不在了。";
  return `好的，「${updated.title}」已更新${describeTask(updated, today)}。`;
}
