import type { Task } from "./task-store.ts";
import type { ListFilter } from "./nlu.ts";

export const CLARIFY_MARK = "回复序号告诉我是哪一条";

const PRIORITY_LABEL: Record<string, string> = {
  high: "高优先级",
  medium: "中优先级",
  low: "低优先级",
};
const EFFORT_LABEL: Record<string, string> = {
  large: "大工作量",
  medium: "中工作量",
  small: "小工作量",
};

function dayNumber(value: string): number {
  const [year, month, day] = value.split("-").map(Number);
  return Date.UTC(year, month - 1, day) / 86_400_000;
}

export function dueLabel(dueDate: string, today: string): string {
  const diff = dayNumber(dueDate) - dayNumber(today);
  if (diff === 0) return "今天到期";
  if (diff === 1) return "明天到期";
  if (diff === 2) return "后天到期";
  if (diff < 0) return `已逾期 ${-diff} 天`;
  return `${dueDate} 到期`;
}

export function formatTask(task: Task, index: number, today: string): string {
  const meta: string[] = [];
  if (task.dueDate) meta.push(dueLabel(task.dueDate, today));
  if (task.priority && task.priority !== "medium") meta.push(PRIORITY_LABEL[task.priority]);
  if (task.effort && task.effort !== "medium") meta.push(EFFORT_LABEL[task.effort]);

  const line = `${task.done ? "✓" : "○"} ${index}. ${task.title}`;
  return meta.length > 0 ? `${line}（${meta.join(" · ")}）` : line;
}

export function filterTasks(tasks: Task[], filter: ListFilter, today: string): Task[] {
  switch (filter) {
    case "pending":
      return tasks.filter((task) => !task.done);
    case "done":
      return tasks.filter((task) => task.done);
    case "today":
      return tasks.filter((task) => !task.done && task.dueDate === today);
    case "overdue":
      return tasks.filter(
        (task) => !task.done && task.dueDate !== undefined && task.dueDate < today,
      );
    default:
      return tasks;
  }
}

function headingFor(filter: ListFilter, visible: Task[], total: number): string {
  const pending = visible.filter((task) => !task.done).length;
  switch (filter) {
    case "today":
      return `今天有 ${visible.length} 条到期任务：`;
    case "overdue":
      return `有 ${visible.length} 条任务已经逾期：`;
    case "pending":
      return `还有 ${visible.length} 条没完成：`;
    case "done":
      return `已完成的有 ${visible.length} 条：`;
    default:
      return pending === 0
        ? `清单里共有 ${total} 条任务，都已完成：`
        : `清单里共有 ${total} 条任务，其中 ${pending} 条还没完成：`;
  }
}

export function renderList(tasks: Task[], filter: ListFilter, today: string): string {
  const visible = filterTasks(tasks, filter, today);

  if (visible.length === 0) {
    if (filter === "today") return "今天没有到期的任务。";
    if (filter === "overdue") return "没有逾期未完成的任务。";
    if (tasks.length === 0) return "清单还是空的。想记点什么，直接说「帮我记一下买牛奶」就行。";
    return "没有符合条件的任务。";
  }

  const visibleIds = new Set(visible.map((task) => task.id));
  const childrenOf = new Map<string, Task[]>();
  for (const task of visible) {
    if (!task.parentId) continue;
    const bucket = childrenOf.get(task.parentId) ?? [];
    bucket.push(task);
    childrenOf.set(task.parentId, bucket);
  }

  // 父任务被过滤掉时（比如只看看未完成），子任务就当成顶层任务展示，避免它们凭空消失。
  const roots = visible.filter((task) => !task.parentId || !visibleIds.has(task.parentId));

  const lines: string[] = [];
  let index = 0;
  for (const root of roots) {
    index += 1;
    lines.push(formatTask(root, index, today));
    for (const child of childrenOf.get(root.id) ?? []) {
      index += 1;
      lines.push(`   └ ${formatTask(child, index, today)}`);
    }
  }

  return [headingFor(filter, visible, tasks.length), ...lines].join("\n");
}

export function renderCandidates(target: string, candidates: Task[], today: string): string {
  const lines = candidates.map((task, index) => {
    const suffix = [
      task.done ? "已完成" : "未完成",
      task.dueDate ? dueLabel(task.dueDate, today) : "",
    ]
      .filter(Boolean)
      .join(" · ");
    return `${index + 1}. ${task.title}（${suffix}）`;
  });
  return [
    `清单里有 ${candidates.length} 条和「${target}」对得上：`,
    ...lines,
    `${CLARIFY_MARK}，回复「取消」就跳过。`,
  ].join("\n");
}

export function describeTask(task: Task, today: string): string {
  const meta: string[] = [];
  if (task.dueDate) meta.push(dueLabel(task.dueDate, today));
  if (task.priority === "high") meta.push("高优先级");
  if (task.effort === "large") meta.push("大工作量");
  return meta.length > 0 ? `（${meta.join(" · ")}）` : "";
}
