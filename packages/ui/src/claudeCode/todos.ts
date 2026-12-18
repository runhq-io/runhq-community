/**
 * The coder's own checklist — what it planned and how far it has got — read
 * out of its tool calls, the way the terminal draws it under the spinner.
 *
 * Three shapes, all folded in conversation order:
 *
 *  - Claude `TodoWrite { todos:[{ content, status, activeForm }] }` — the
 *    whole list every time.
 *  - Claude `TaskCreate { subject, activeForm }` / `TaskUpdate { taskId,
 *    status, subject, activeForm }` — one change at a time. A created task's
 *    id is only in its result, "Task #<id> created successfully: …"; the CLI
 *    reads its own task list back from that same line (2.1.337), so it is
 *    the contract, not a guess. `status: 'deleted'` removes one.
 *  - Codex `todo_list { items:[{ text, completed }] }` — the whole list; its
 *    completion's result carries the final state (codexTraceMapper puts the
 *    item there).
 *
 * Which Claude tool exists depends on the CLI. 2.1.337 offers the Task tools
 * (TodoWrite only with CLAUDE_CODE_ENABLE_TASKS=false), and by default only
 * on older models (the claude-*-4 family): a current model gets them when the
 * launch's tool list names one, or with CLAUDE_CODE_ENABLE_TODO_TOOLS=1.
 */
import type { ClaudeToolCall, ClaudeTurn } from './reducer';

export type ClaudeTodoStatus = 'pending' | 'in_progress' | 'completed';

export interface ClaudeTodo {
  /** Stable within a list: the task id, or the item's position. */
  key: string;
  /** What it is, e.g. "Run the tests". */
  content: string;
  /** What it says while being worked on, e.g. "Running the tests"; null when it has none. */
  activeForm: string | null;
  status: ClaudeTodoStatus;
}

export interface ClaudeTodoList {
  items: ClaudeTodo[];
  done: number;
  /** The item being worked on, if one is. */
  current: ClaudeTodo | null;
  /** Every item is done. */
  complete: boolean;
}

const TASK_CREATED = /^Task #(\S+) created successfully/;

function statusOf(raw: unknown): ClaudeTodoStatus | null {
  return raw === 'pending' || raw === 'in_progress' || raw === 'completed' ? raw : null;
}

function text(raw: unknown): string | null {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

function fromTodoWrite(input: unknown): ClaudeTodo[] | null {
  const todos = (input as { todos?: unknown } | null)?.todos;
  if (!Array.isArray(todos)) return null;
  return todos.flatMap((t, i): ClaudeTodo[] => {
    if (!t || typeof t !== 'object') return [];
    const item = t as { content?: unknown; status?: unknown; activeForm?: unknown };
    const content = text(item.content);
    const status = statusOf(item.status);
    return content && status ? [{ key: String(i), content, activeForm: text(item.activeForm), status }] : [];
  });
}

function fromCodexTodoList(tool: ClaudeToolCall): ClaudeTodo[] | null {
  let source: unknown = tool.input;
  if (tool.result && !tool.result.isError) {
    try {
      source = JSON.parse(tool.result.content);
    } catch {
      // Not the item: keep the started state.
    }
  }
  const items = (source as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) return null;
  return items.flatMap((t, i): ClaudeTodo[] => {
    if (!t || typeof t !== 'object') return [];
    const item = t as { text?: unknown; completed?: unknown };
    const content = text(item.text);
    return content ? [{ key: String(i), content, activeForm: null, status: item.completed === true ? 'completed' : 'pending' }] : [];
  });
}

/** Apply one tool call to the list so far; the same list when the call says nothing about it. */
function applyTool(list: ClaudeTodo[] | null, tool: ClaudeToolCall): ClaudeTodo[] | null {
  switch (tool.name) {
    case 'TodoWrite':
      return fromTodoWrite(tool.input) ?? list;
    case 'todo_list':
      return fromCodexTodoList(tool) ?? list;
    case 'TaskCreate': {
      if (!tool.result || tool.result.isError) return list;
      const id = TASK_CREATED.exec(tool.result.content.trim())?.[1];
      const input = (tool.input ?? {}) as { subject?: unknown; activeForm?: unknown };
      const content = text(input.subject);
      if (!id || !content) return list;
      const rest = (list ?? []).filter((t) => t.key !== id);
      return [...rest, { key: id, content, activeForm: text(input.activeForm), status: 'pending' }];
    }
    case 'TaskUpdate': {
      if (!list || (tool.result && tool.result.isError)) return list;
      const input = (tool.input ?? {}) as { taskId?: unknown; status?: unknown; subject?: unknown; activeForm?: unknown };
      const id = typeof input.taskId === 'string' ? input.taskId : typeof input.taskId === 'number' ? String(input.taskId) : null;
      if (!id || !list.some((t) => t.key === id)) return list;
      if (input.status === 'deleted') return list.filter((t) => t.key !== id);
      return list.map((t) => (t.key === id
        ? {
            ...t,
            status: statusOf(input.status) ?? t.status,
            content: text(input.subject) ?? t.content,
            activeForm: text(input.activeForm) ?? t.activeForm,
          }
        : t));
    }
    default:
      return list;
  }
}

/**
 * The checklist as the conversation leaves it, or null when the coder has
 * kept none. Only what is drawn is read: a list started before the oldest
 * turn on screen shows from its latest whole-list write (or not at all, for
 * the one-at-a-time tools) — never a half list made up from fragments.
 */
export function claudeTodoList(turns: readonly ClaudeTurn[]): ClaudeTodoList | null {
  let list: ClaudeTodo[] | null = null;
  for (const turn of turns) {
    if (turn.role !== 'assistant') continue;
    for (const block of turn.blocks) {
      if (block.kind === 'tool') list = applyTool(list, block.tool);
    }
  }
  if (!list || list.length === 0) return null;
  const done = list.filter((t) => t.status === 'completed').length;
  return {
    items: list,
    done,
    current: list.find((t) => t.status === 'in_progress') ?? null,
    complete: done === list.length,
  };
}
