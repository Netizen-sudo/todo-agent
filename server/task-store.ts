import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

export const PRIORITIES = ["high", "medium", "low"] as const;
export const EFFORTS = ["small", "medium", "large"] as const;

export type Priority = (typeof PRIORITIES)[number];
export type Effort = (typeof EFFORTS)[number];

// 只校验核心字段：清单文件里可能已经有历史版本或人工写入的扩展字段，
// 读取时必须原样保留，不能在读取阶段被校验挡掉或被丢弃。
const storedTask = z.looseObject({ id: z.string(), title: z.string(), done: z.boolean() });
const taskList = z.array(storedTask);

export type Task = z.infer<typeof storedTask> & {
  dueDate?: string;
  priority?: Priority;
  effort?: Effort;
  /** 子任务指向父任务的 id。父任务被删除时子任务一并删除。 */
  parentId?: string;
};

export type TaskDraft = {
  dueDate?: string;
  priority?: Priority;
  effort?: Effort;
  parentId?: string;
};

export type TaskChanges = {
  title?: string;
  done?: boolean;
  // 传 null 表示清除该字段。
  dueDate?: string | null;
  priority?: Priority | null;
  effort?: Effort | null;
};

export interface TaskStore {
  list(): Task[];
  create(title: string, draft?: TaskDraft): Task;
  update(id: string, changes: TaskChanges): Task | undefined;
  remove(id: string): boolean;
}

export function createJsonTaskStore(filename: string): TaskStore {
  function list(): Task[] {
    if (!existsSync(filename)) return [];
    return taskList.parse(JSON.parse(readFileSync(filename, "utf8")));
  }

  // 同一服务进程内同步完成读写；替换文件前，原清单始终完整可读。
  function save(tasks: Task[]) {
    mkdirSync(dirname(filename), { recursive: true });
    const temporary = filename + ".tmp";
    writeFileSync(temporary, JSON.stringify(tasks, null, 2) + "\n");
    renameSync(temporary, filename);
  }

  return {
    list,

    create(title, draft = {}) {
      const task: Task = { id: randomUUID(), title, done: false };
      if (draft.dueDate) task.dueDate = draft.dueDate;
      if (draft.priority) task.priority = draft.priority;
      if (draft.effort) task.effort = draft.effort;
      if (draft.parentId) task.parentId = draft.parentId;
      save([...list(), task]);
      return task;
    },

    update(id, changes) {
      const tasks = list();
      const task = tasks.find((item) => item.id === id);
      if (!task) return undefined;

      const record = task as Record<string, unknown>;
      for (const [key, value] of Object.entries(changes)) {
        if (value === undefined) continue;
        if (value === null) delete record[key];
        else record[key] = value;
      }

      save(tasks);
      return task;
    },

    remove(id) {
      const tasks = list();
      const remaining = tasks.filter((task) => task.id !== id);
      if (remaining.length === tasks.length) return false;

      save(remaining);
      return true;
    },
  };
}
