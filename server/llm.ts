import { z } from "zod";
import type { ChatMessage } from "../shared/chat.ts";
import { getModelClient, model } from "./model.ts";
import type { Intent } from "./nlu.ts";
import type { Task } from "./task-store.ts";

const answerSchema = z.object({
  op: z.enum(["add", "list", "complete", "delete", "update", "unknown"]),
  title: z.string().optional(),
  target: z.string().optional(),
  filter: z.enum(["all", "pending", "done", "today", "overdue"]).optional(),
  dueDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .optional(),
  priority: z.enum(["high", "medium", "low"]).nullable().optional(),
  subtasks: z.array(z.string()).optional(),
});

function systemPrompt(today: string): string {
  return [
    "你是一个待办清单助手的意图解析器。只输出 JSON，不要输出任何解释。",
    `今天是 ${today}。`,
    "字段：",
    "- op：add（新增）、list（查看）、complete（标记完成）、delete（删除）、update（修改）、unknown",
    "- title：add 时要新增的任务标题，去掉「帮我记一下」这类口头语",
    "- target：complete/delete/update 时要操作的任务，用用户的原话片段，方便后续做模糊匹配",
    "- filter：list 时用 all / pending / done / today / overdue",
    "- dueDate：YYYY-MM-DD，只有用户明确提到时间才填",
    "- 如果推算出来的日期已经早于今天，就顺延到下一个周期（例如今天周四说「周三」，指下周三）",
    "- priority：high / medium / low",
    "- subtasks：add 时如果用户把一件事拆成了几步，把这几步放进数组",
    "示例：",
    '用户「衣服洗好了」→ {"op":"complete","target":"衣服"}',
    '用户「帮我记一下周三交周报」→ {"op":"add","title":"交周报","dueDate":"2026-11-25"}',
    '用户「收拾房间，要扫地、拖地」→ {"op":"add","title":"收拾房间","subtasks":["扫地","拖地"]}',
  ].join("\n");
}

function userPrompt(messages: ChatMessage[], tasks: Task[]): string {
  const recent = messages
    .slice(-6)
    .map((message) => `${message.role === "user" ? "用户" : "小明"}：${message.content}`);
  const list = tasks.slice(0, 30).map((task) => `- ${task.title}${task.done ? "（已完成）" : ""}`);
  return [
    "当前清单：",
    list.length > 0 ? list.join("\n") : "（空）",
    "",
    "最近对话：",
    ...recent,
  ].join("\n");
}

/**
 * 规则判断不出来时才调用模型。任何异常（没配 key、超时、返回格式不对）
 * 都安静地返回 undefined，由调用方给出引导语，不影响主流程。
 */
export async function askModel(
  messages: ChatMessage[],
  tasks: Task[],
  today: string,
): Promise<Intent | undefined> {
  try {
    const client = getModelClient();
    const completion = await client.chat.completions.create(
      {
        model,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: systemPrompt(today) },
          { role: "user", content: userPrompt(messages, tasks) },
        ],
      },
      // 带推理的模型单次可能要 5 秒以上，留足余量；可用 MODEL_TIMEOUT_MS 调整。
      { signal: AbortSignal.timeout(Number(process.env.MODEL_TIMEOUT_MS ?? 15_000)) },
    );

    const raw = completion.choices[0]?.message?.content;
    if (!raw) return undefined;

    const parsed = answerSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return undefined;

    const answer = parsed.data;
    switch (answer.op) {
      case "add":
        return answer.title
          ? {
              op: "add",
              title: answer.title,
              dueDate: answer.dueDate ?? undefined,
              priority: answer.priority ?? undefined,
              subtasks: answer.subtasks,
            }
          : undefined;
      case "list":
        return { op: "list", filter: answer.filter ?? "all" };
      case "complete":
        return { op: "complete", target: answer.target ?? answer.title ?? "", all: false };
      case "delete":
        return { op: "delete", target: answer.target ?? answer.title ?? "", scope: "matching" };
      case "update":
        return answer.target
          ? {
              op: "update",
              target: answer.target,
              changes: { dueDate: answer.dueDate ?? undefined },
            }
          : undefined;
      default:
        return undefined;
    }
  } catch {
    return undefined;
  }
}
