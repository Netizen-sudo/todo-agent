import type { Effort, Priority, Task } from "./task-store.ts";

export type ListFilter = "all" | "pending" | "done" | "today" | "overdue";

export interface UpdateChanges {
  title?: string;
  done?: boolean;
  dueDate?: string | null;
  priority?: Priority | null;
  effort?: Effort | null;
}

export type Intent =
  | {
      op: "add";
      title: string;
      dueDate?: string;
      priority?: Priority;
      effort?: Effort;
      subtasks?: string[];
    }
  | { op: "list"; filter: ListFilter }
  | { op: "complete"; target: string; all: boolean }
  | { op: "delete"; target: string; scope: "matching" | "all" | "completed" | "pending" }
  | { op: "update"; target: string; changes: UpdateChanges }
  | { op: "cancel" }
  | { op: "help" }
  | { op: "unknown" };

/** 匹配分数低于该值时，认为「找不到对应任务」。 */
export const MIN_SCORE = 55;

const WEEKDAYS: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 };
const CN_DIGITS: Record<string, number> = {
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

/**
 * 只处理 1–99：「十二」=12、「二十」=20、「二十一」=21。
 * 再大的中文数字在待办场景里没意义，返回 undefined，让这段退化成普通文本。
 */
function parseChineseNumber(raw: string): number | undefined {
  if (raw === "十") return 10;
  const tensIndex = raw.indexOf("十");
  if (tensIndex === -1) return raw.length === 1 ? CN_DIGITS[raw] : undefined;
  const tensRaw = raw.slice(0, tensIndex);
  const onesRaw = raw.slice(tensIndex + 1);
  const tens = tensRaw === "" ? 1 : CN_DIGITS[tensRaw];
  const ones = onesRaw === "" ? 0 : CN_DIGITS[onesRaw];
  if (tens === undefined || ones === undefined) return undefined;
  return tens * 10 + ones;
}

const DAY_OFFSETS: Array<[RegExp, number]> = [
  [/大后天/, 3],
  [/后天/, 2],
  [/明天|明日/, 1],
  [/今天|今日/, 0],
  [/昨天|昨日/, -1],
];

const DUE_PHRASE =
  /(?:在|于)?(?:大后天|后天|明天|明日|今天|今日|昨天|昨日|(?:下|本|这)?(?:周|星期|礼拜)[一二三四五六日天]|\d{4}[-/年]\d{1,2}[-/月]\d{1,2}[日号]?|\d{1,2}月\d{1,2}[日号]|(?:\d+|[一二两三四五六七八九十]+)\s*(?:天|日)后)(?:到期|截止|之前|以前|前)?/g;

const PRIORITY_PHRASE =
  /高优先级|优先级高|最高优先级|紧急|急事|低优先级|优先级低|不急|不着急|中优先级|优先级中/g;
const EFFORT_PHRASE = /大工作量|工作量大|大工程|小工作量|工作量小|中工作量|工作量中/g;

const PUNCTUATION = /[\s，。！？、,.!?;；:：""''（）()《》【】[\]<>~～·\-—_]/g;
const PARTICLES = /[的了啦呢吧啊呀哦嘛哈]/g;

export function formatDay(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function addDays(date: Date, days: number): Date {
  const copy = new Date(date);
  copy.setDate(copy.getDate() + days);
  return copy;
}

/**
 * 解析中文里的日期说法。解析不出来时返回 undefined，调用方据此保留原句。
 */
export function parseDueDate(text: string, now: Date = new Date()): string | undefined {
  for (const [pattern, offset] of DAY_OFFSETS) {
    if (pattern.test(text)) return formatDay(addDays(now, offset));
  }

  const weekday = text.match(/(?:下|本|这)?(?:周|星期|礼拜)([一二三四五六日天])/);
  if (weekday) {
    const target = WEEKDAYS[weekday[1]];
    const current = now.getDay() === 0 ? 7 : now.getDay();
    let delta = target - current;
    if (delta < 0) delta += 7;
    if (weekday[0].startsWith("下")) delta += 7;
    return formatDay(addDays(now, delta));
  }

  const full = text.match(/(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})[日号]?/);
  if (full) return formatDay(new Date(Number(full[1]), Number(full[2]) - 1, Number(full[3])));

  const monthDay = text.match(/(\d{1,2})月(\d{1,2})[日号]/);
  if (monthDay) {
    return formatDay(new Date(now.getFullYear(), Number(monthDay[1]) - 1, Number(monthDay[2])));
  }

  const afterDays = text.match(/((?:\d+)|[一二两三四五六七八九十]+)\s*(?:天|日)后/);
  if (afterDays) {
    const raw = afterDays[1];
    const amount = /^\d+$/.test(raw) ? Number(raw) : parseChineseNumber(raw);
    if (amount) return formatDay(addDays(now, amount));
  }

  return undefined;
}

export function normalize(text: string): string {
  return text.replace(PUNCTUATION, "").replace(PARTICLES, "").toLowerCase();
}

function jaccard(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const item of left) if (right.has(item)) shared += 1;
  return shared / (left.size + right.size - shared);
}

function bigrams(text: string): Set<string> {
  const grams = new Set<string>();
  for (let index = 0; index < text.length - 1; index += 1) {
    grams.add(text.slice(index, index + 2));
  }
  return grams;
}

/**
 * 目标短语和任务标题的相似度（0-100）。
 * 中文口语里语序经常被打乱（「衣服洗好了」对应的任务叫「洗衣服」），
 * 所以除了子串匹配，还要看字集合的重合度。
 */
export function scoreMatch(target: string, title: string): number {
  const wanted = normalize(target);
  const candidate = normalize(title);
  if (!wanted || !candidate) return 0;
  if (wanted === candidate) return 100;
  if (candidate.includes(wanted)) return 86 + Math.round((8 * wanted.length) / candidate.length);
  if (wanted.includes(candidate)) return 82;
  const chars = jaccard(new Set(wanted), new Set(candidate)) * 80;
  const grams = jaccard(bigrams(wanted), bigrams(candidate)) * 76;
  return Math.round(Math.max(chars, grams));
}

export interface Resolution {
  task?: Task;
  candidates: Task[];
}

export function resolveTask(target: string, tasks: Task[]): Resolution {
  const scored = tasks
    .map((task) => ({ task, score: scoreMatch(target, task.title) }))
    .filter((item) => item.score >= MIN_SCORE)
    .sort(
      (left, right) => right.score - left.score || Number(left.task.done) - Number(right.task.done),
    );

  if (scored.length === 0) return { candidates: [] };

  const best = scored[0];
  if (best.score === 100) return { task: best.task, candidates: [best.task] };

  const rivals = scored.filter((item) => item.score >= best.score - 10);
  if (rivals.length > 1) return { candidates: rivals.slice(0, 5).map((item) => item.task) };

  return { task: best.task, candidates: [best.task] };
}

/** 用户在澄清追问后回复的「1」「第二条」之类，或者直接说出标题。 */
export function pickCandidate(answer: string, candidates: Task[]): Task | undefined {
  const text = answer.trim();
  const numbered = text.match(/^(?:第)?\s*(\d+)\s*(?:个|条|项|号)?$/);
  if (numbered) return candidates[Number(numbered[1]) - 1];
  return resolveTask(text, candidates).task;
}

const LEAD =
  /^(?:那么|那|嗯|哦|噢|哎|好的|好|行|麻烦你|麻烦|请你|请|帮忙|帮我|给我|替我|我想|我想要|我要|我需要|再|顺便|然后|现在|另外|还有)+/;

const ADD_VERB =
  /^(?:记一下|记一条|记一个|记个|记下|记住|记录一下|记录下来|记录|添加一条|添加一个|添加|新增一条|新增|加一条|加一个|加个|创建一条|创建|安排一下|安排|提醒我|提醒一下|别忘了|别忘记|记得)/;

function parsePriority(text: string): Priority | undefined {
  if (/高优先级|优先级高|最高优先级|紧急|急事/.test(text)) return "high";
  if (/低优先级|优先级低|不急|不着急/.test(text)) return "low";
  if (/中优先级|优先级中/.test(text)) return "medium";
  return undefined;
}

function parseEffort(text: string): Effort | undefined {
  if (/大工作量|工作量大|大工程/.test(text)) return "large";
  if (/小工作量|工作量小/.test(text)) return "small";
  if (/中工作量|工作量中/.test(text)) return "medium";
  return undefined;
}

function stripLead(text: string): string {
  return text.replace(LEAD, "").trim();
}

/**
 * 判断「删除 X」里的 X 是不是在指一整批任务。
 * 注意必须先判「未完成」，再判「已完成」：「未完成」里包含「完成」两个字，
 * 先判后者会把「删掉未完成的」执行成「删掉已完成的」。
 */
function bulkScope(target: string): "all" | "completed" | "pending" | undefined {
  const cleaned = target.replace(/[了的吧\s]/g, "");
  if (!cleaned) return undefined;
  if (/^(?:所有|全部|全都|都)(?:任务|待办|事项|清单)?$/.test(cleaned)) return "all";
  if (
    /^(?:(?:所有|全部|全都)?(?:未完成|没完成|没做完|未做完|没做|未做|待办|剩下|剩余))(?:任务|待办)?$/.test(
      cleaned,
    )
  )
    return "pending";
  if (/^(?:所有|全部|全都)?(?:已)?(?:完成|做完|搞定)(?:任务|待办)?$/.test(cleaned))
    return "completed";
  return undefined;
}

function parseDelete(text: string): Extract<Intent, { op: "delete" }> | undefined {
  // 只有明确说「清空 / 全部删掉」才允许清掉整张清单。
  if (
    /^(?:请|帮我|麻烦)?(?:把|将)?(?:所有|全部)?(?:的)?(?:任务|待办|清单|列表)?(?:都)?(?:清空|清掉|删光)(?:掉|吧|了)?[。!！]?$/.test(
      text,
    )
  ) {
    return { op: "delete", target: "", scope: "all" };
  }
  if (
    /^(?:请|帮我|麻烦)?(?:把|将)?(?:所有|全部|全都|都)(?:的)?(?:任务|待办)?(?:都)?(?:删掉|删除|删了)(?:吧|掉|了)?[。!！]?$/.test(
      text,
    )
  ) {
    return { op: "delete", target: "", scope: "all" };
  }

  // 动词前置：「删除买牛奶」「删掉买牛奶」
  const leading = text.match(
    /^(?:请|帮我|麻烦|我)?(?:把|将)?(?:删掉|删除|去掉|移除|清掉)(?:掉|了)?(.{1,40})$/,
  );
  if (leading) {
    const target = leading[1].replace(/[。!！?？]+$/, "").trim();
    const scope = bulkScope(target);
    if (scope) return { op: "delete", target: "", scope };
    if (target) return { op: "delete", target, scope: "matching" };
  }

  const matched = text.match(
    /^(?:请|帮我|麻烦|我)?(?:把|将)?(.{0,40}?)(?:这|那)?(?:条|个|项|件)?(?:都)?(删掉|删除|去掉|移除|不要了|删了|清掉)(?:吧|掉|了|它)*[。!！]?$/,
  );
  if (!matched) return undefined;

  const raw = matched[1].trim();
  const scope = bulkScope(raw);
  if (scope) return { op: "delete", target: "", scope };

  // 「所有 / 全部」这种前后缀只在按标题匹配时才需要剥掉。
  const target = raw.replace(/^(?:所有|全部|全都)(?:的)?/, "").trim();
  if (!target) return undefined;
  return { op: "delete", target, scope: "matching" };
}

function toComplete(target: string): Extract<Intent, { op: "complete" }> {
  const cleaned = target
    .trim()
    .replace(/^(?:所有|全部|全都)(?:的)?/, "")
    .trim();
  if (!cleaned || /^(?:都|全部|所有)$/.test(cleaned)) {
    return { op: "complete", target: "", all: true };
  }
  return { op: "complete", target: cleaned, all: false };
}

function parseComplete(text: string): Extract<Intent, { op: "complete" }> | undefined {
  const marked = text.match(
    /^(?:请|帮我|麻烦|我)?(?:把|将)?(.{0,40}?)(?:标记为|标为|设为|设置成|设为已)(?:已)?完成(?:状态)?[。!！]?$/,
  );
  if (marked) return toComplete(marked[1]);

  const finished = text.match(
    /^(?:请|帮我|麻烦|我)?(?:把|将)?(.{0,40}?)(?:这|那)?(?:条|个|项|件)?(?:都|已经|已)?(做好了|做完了|弄好了|弄完了|搞定了|完成了|办完了|洗好了|买好了|干完了|结束了|搞定|完成|好了)$/,
  );
  if (finished) return toComplete(finished[1]);

  return undefined;
}

function parseList(text: string): Extract<Intent, { op: "list" }> | undefined {
  // 「帮我记一下逾期报告」这类带新增动词的句子，先还给 add 处理。
  if (ADD_VERB.test(stripLead(text))) return undefined;

  const asksList =
    /清单|列表|待办|任务|事项|有哪些|有什么|几条|几件|还剩|剩下|查看|列一下|列出来|看看|看一下|进度|做完|完成了没|做了什么|逾期|过期|超期/.test(
      text,
    );
  if (!asksList) return undefined;

  if (/(?:今天|今日)/.test(text) && /(?:到期|截止|要交)/.test(text))
    return { op: "list", filter: "today" };
  if (/逾期|过期|超期/.test(text)) return { op: "list", filter: "overdue" };
  if (/已完成的|做过?完的|完成的任务/.test(text)) return { op: "list", filter: "done" };
  if (/没做|未完成|还没|剩下|还剩|要做/.test(text)) return { op: "list", filter: "pending" };
  return { op: "list", filter: "all" };
}

function priorityFromValue(value: string): Priority | undefined {
  const matched = value.match(/^(高|中|低)(?:优先级)?$|^优先级(高|中|低)$/);
  if (!matched) return undefined;
  const level = matched[1] ?? matched[2];
  return level === "高" ? "high" : level === "中" ? "medium" : "low";
}

function parseUpdate(text: string, now: Date): Extract<Intent, { op: "update" }> | undefined {
  const changed = text.match(
    /^(?:请|帮我|麻烦|我)?(?:把|将)?(.{1,40}?)(?:改成|改为|改到|调整到|调整为|设为|设成|设置成|变成|推迟到|提前到)(.{1,24}?)[。!！]?$/,
  );
  if (changed) {
    const target = changed[1].trim();
    const value = changed[2].trim();
    const changes: UpdateChanges = {};

    const due = parseDueDate(value, now);
    const priority = priorityFromValue(value);
    const effort = /^(大|中|小)工作量$/.exec(value);

    if (due) changes.dueDate = due;
    else if (priority) changes.priority = priority;
    else if (effort)
      changes.effort = effort[1] === "大" ? "large" : effort[1] === "中" ? "medium" : "small";
    else if (/^(?:已完成|完成|做完了|搞定)$/.test(value)) changes.done = true;
    else if (/^(?:未完成|没完成|待办|没做)$/.test(value)) changes.done = false;
    else changes.title = value;

    return { op: "update", target, changes };
  }

  const dueOnly = text.match(
    /^(?:请|帮我|麻烦|我)?(?:把|将)?(.{1,40}?)(大后天|后天|明天|明日|今天|今日|(?:下|本|这)?(?:周|星期|礼拜)[一二三四五六日天]|\d{1,2}月\d{1,2}[日号]|(?:\d+|[一二两三四五六七八九十]+)\s*(?:天|日)后)(?:到期|截止|之前|前)[。!！]?$/,
  );
  if (dueOnly) {
    const due = parseDueDate(dueOnly[2], now);
    if (due) return { op: "update", target: dueOnly[1].trim(), changes: { dueDate: due } };
  }

  return undefined;
}

function parseAdd(text: string, now: Date): Extract<Intent, { op: "add" }> | undefined {
  const stripped = stripLead(text);
  const verb = stripped.match(ADD_VERB);

  let body: string | undefined;
  if (verb) {
    body = stripped.slice(verb[0].length);
  } else {
    const wants = text.match(/^(?:我)?(?:要|想|需要|得|必须)(.{2,60})$/);
    if (wants) body = wants[1];
  }
  if (body === undefined) return undefined;

  body = body
    .replace(/^[：:，,、\s]+/, "")
    .replace(/^(?:一下|一个|一条)\s*/, "")
    .trim();
  if (!body) return undefined;

  // 「收拾房间，包括扫地、拖地」这类说法拆成父任务 + 子任务。
  const grouped = body.match(
    /^(.{1,80}?)(?:[：:，,]\s*)?(?:包括|包含|分成|拆成|分别是|子任务(?:是|有)?)\s*[：:]?\s*(.{1,160})$/,
  );
  let parentBody = body;
  let subtasks: string[] | undefined;
  if (grouped) {
    parentBody = grouped[1];
    subtasks = grouped[2]
      .split(/[、,，;；]|和/)
      .map((item) =>
        item
          .replace(/[。!！?？\s]+$/g, "")
          .trim()
          .slice(0, 200),
      )
      .filter((item) => item.length > 0);
    if (subtasks.length === 0) subtasks = undefined;
  }

  const dueDate = parseDueDate(parentBody, now);
  const priority = parsePriority(parentBody);
  const effort = parseEffort(parentBody);

  const title = parentBody
    .replace(DUE_PHRASE, "")
    .replace(PRIORITY_PHRASE, "")
    .replace(EFFORT_PHRASE, "")
    .replace(/^(?:在|于)/, "")
    .replace(/[，,、\s]+$/, "")
    .replace(/[。!！?？]+$/, "")
    .trim()
    .slice(0, 200);

  if (!title) return undefined;
  return { op: "add", title, dueDate, priority, effort, subtasks };
}

/**
 * 规则优先：能确定的意图直接处理，既省 token 又保证同样的输入得到同样的结果。
 * 只有规则判断不出来时，才交给模型兜底（见 llm.ts）。
 */
export function parseIntent(rawText: string, now: Date = new Date()): Intent {
  const text = rawText.trim();
  if (!text) return { op: "unknown" };

  if (/^(?:取消|算了|不用了|不需要了|先不用|先不|没事|没事了)[。!！]?$/.test(text))
    return { op: "cancel" };
  if (/^(?:你好|您好|hi|hello|嗨|在吗|谢谢|多谢|好的|好|ok|嗯|哦|收到)[。!！?？]*$/i.test(text))
    return { op: "help" };

  // add 放在 update 前面：「帮我记一下开会，今天到期」是新建任务，
  // 不能被 update 的「X 今天到期」规则抢走。
  return (
    parseDelete(text) ??
    parseComplete(text) ??
    parseList(text) ??
    parseAdd(text, now) ??
    parseUpdate(text, now) ?? { op: "unknown" }
  );
}
