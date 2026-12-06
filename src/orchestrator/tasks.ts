import { EventEmitter } from 'node:events';
import type { RoleId } from '../core/config';

export type TaskStatus = 'pending' | 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'skipped';

export interface Task {
  id: string;
  title: string;
  description: string;
  assignee: RoleId;
  dependsOn: string[];
  status: TaskStatus;
  result?: string;
  error?: string;
  startedAt?: number;
  finishedAt?: number;
  detail?: string[]; // expandable activity log shown in the task panel
}

export const TERMINAL: TaskStatus[] = ['completed', 'failed', 'cancelled', 'skipped'];

/** Dependency-aware task list. A task only becomes "completed" when its work actually succeeded. */
export class TaskBoard extends EventEmitter {
  private tasks = new Map<string, Task>();

  add(t: Omit<Task, 'status' | 'detail'> & Partial<Pick<Task, 'status'>>): Task {
    let id = t.id;
    let n = 2;
    while (this.tasks.has(id)) id = `${t.id}-${n++}`;
    const task: Task = { ...t, id, status: t.status ?? 'pending', detail: [] };
    this.tasks.set(id, task);
    this.emit('update', task);
    return task;
  }

  get(id: string): Task | undefined {
    return this.tasks.get(id);
  }

  list(): Task[] {
    return [...this.tasks.values()];
  }

  update(id: string, patch: Partial<Task>): Task {
    const t = this.tasks.get(id);
    if (!t) throw new Error(`unknown task ${id}`);
    Object.assign(t, patch);
    if (patch.status === 'running' && !t.startedAt) t.startedAt = Date.now();
    if (patch.status && TERMINAL.includes(patch.status)) t.finishedAt = Date.now();
    this.emit('update', t);
    return t;
  }

  log(id: string, line: string): void {
    const t = this.tasks.get(id);
    if (!t) return;
    t.detail = [...(t.detail ?? []), line].slice(-50);
    this.emit('update', t);
  }

  /** Drop dependencies on unknown tasks and break cycles; returns warnings. */
  normalize(): string[] {
    const warnings: string[] = [];
    for (const t of this.tasks.values()) {
      const unknown = t.dependsOn.filter((d) => !this.tasks.has(d));
      if (unknown.length) {
        warnings.push(`task ${t.id}: ignoring unknown dependencies ${unknown.join(', ')}`);
        t.dependsOn = t.dependsOn.filter((d) => this.tasks.has(d));
      }
    }
    const state = new Map<string, 0 | 1 | 2>();
    const visit = (id: string, stack: string[]): void => {
      state.set(id, 1);
      const t = this.tasks.get(id)!;
      for (const d of [...t.dependsOn]) {
        if (state.get(d) === 1) {
          warnings.push(`dependency cycle ${[...stack, id, d].join(' -> ')}; removed ${id} -> ${d}`);
          t.dependsOn = t.dependsOn.filter((x) => x !== d);
        } else if (!state.get(d)) visit(d, [...stack, id]);
      }
      state.set(id, 2);
    };
    for (const id of this.tasks.keys()) if (!state.get(id)) visit(id, []);
    return warnings;
  }

  /** Pending tasks whose dependencies completed. Tasks whose dependencies failed are skipped. */
  ready(): Task[] {
    const out: Task[] = [];
    for (const t of this.tasks.values()) {
      if (t.status !== 'pending') continue;
      const deps = t.dependsOn.map((d) => this.tasks.get(d)!).filter(Boolean);
      const bad = deps.find((d) => ['failed', 'cancelled', 'skipped'].includes(d.status));
      if (bad) {
        this.update(t.id, { status: 'skipped', error: `dependency ${bad.id} ${bad.status}` });
        continue;
      }
      if (deps.every((d) => d.status === 'completed')) out.push(t);
    }
    return out;
  }

  done(): boolean {
    return this.list().every((t) => TERMINAL.includes(t.status));
  }

  counts(): Record<TaskStatus, number> {
    const c = { pending: 0, queued: 0, running: 0, completed: 0, failed: 0, cancelled: 0, skipped: 0 } as Record<TaskStatus, number>;
    for (const t of this.tasks.values()) c[t.status]++;
    return c;
  }
}

export type TaskExecutor = (task: Task, signal: AbortSignal) => Promise<{ ok: boolean; result?: string; error?: string }>;

/**
 * Run a task graph with bounded concurrency. Independent tasks run in parallel;
 * dependants wait. Abort cancels everything still pending or running.
 */
export async function runTaskGraph(board: TaskBoard, concurrency: number, exec: TaskExecutor, signal: AbortSignal): Promise<void> {
  const running = new Map<string, Promise<void>>();
  const limit = Math.max(1, concurrency);
  for (;;) {
    if (signal.aborted) break;
    for (const t of board.ready()) {
      if (running.size >= limit) break;
      board.update(t.id, { status: 'running' });
      const p = exec(t, signal)
        .then((r) => {
          if (signal.aborted && !r.ok) board.update(t.id, { status: 'cancelled', error: 'cancelled' });
          else board.update(t.id, r.ok ? { status: 'completed', result: r.result } : { status: 'failed', error: r.error ?? 'failed', result: r.result });
        })
        .catch((e: Error) => {
          board.update(t.id, { status: signal.aborted ? 'cancelled' : 'failed', error: e.message });
        })
        .finally(() => running.delete(t.id));
      running.set(t.id, p);
    }
    if (running.size === 0) break; // nothing running and nothing ready: finished or blocked
    await Promise.race(running.values());
  }
  await Promise.allSettled(running.values());
  for (const t of board.list()) {
    if (t.status === 'pending' || t.status === 'queued' || t.status === 'running') {
      board.update(t.id, { status: signal.aborted ? 'cancelled' : 'skipped', error: signal.aborted ? 'cancelled' : 'not reachable' });
    }
  }
}

/** Run async jobs with at most `limit` in flight, preserving result order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}
