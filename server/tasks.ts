import { Router } from "express";
import { z } from "zod";
import { EFFORTS, PRIORITIES, type TaskStore } from "./task-store.ts";

const dueDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "到期时间格式应为 YYYY-MM-DD");
const title = z.string().trim().min(1).max(200);

const createTaskSchema = z.strictObject({
  title,
  dueDate: dueDate.optional(),
  priority: z.enum(PRIORITIES).optional(),
  effort: z.enum(EFFORTS).optional(),
  parentId: z.string().min(1).optional(),
});

const updateTaskSchema = z
  .strictObject({
    title: title.optional(),
    done: z.boolean().optional(),
    dueDate: dueDate.nullable().optional(),
    priority: z.enum(PRIORITIES).nullable().optional(),
    effort: z.enum(EFFORTS).nullable().optional(),
  })
  .refine((changes) => Object.keys(changes).length > 0);

const taskNotFound = { error: "找不到这条任务。" };

export function taskRouter(tasks: TaskStore) {
  const router = Router();

  router.get("/", (_req, res) => {
    res.json(tasks.list());
  });

  router.post("/", (req, res) => {
    const input = createTaskSchema.safeParse(req.body);
    if (!input.success) {
      return res.status(400).json({ error: "请提供 1 至 200 个字符的任务标题。" });
    }
    const { title: taskTitle, ...draft } = input.data;
    res.status(201).json(tasks.create(taskTitle, draft));
  });

  router.patch("/:id", (req, res) => {
    const input = updateTaskSchema.safeParse(req.body);
    if (!input.success) {
      return res.status(400).json({ error: "请提供有效的 title、done 或到期时间字段。" });
    }

    const updated = tasks.update(req.params.id, input.data);
    if (!updated) return res.status(404).json(taskNotFound);
    res.json(updated);
  });

  router.delete("/:id", (req, res) => {
    if (!tasks.remove(req.params.id)) return res.status(404).json(taskNotFound);
    res.sendStatus(204);
  });

  return router;
}
