import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import * as readline from 'node:readline';
import { JsonlClient } from './jsonl';
import { coreBinary } from './paths';

export interface RunSpec {
  cmd: string;
  args?: string[];
  cwd?: string;
  /** Full replacement environment for the child. */
  env?: Record<string, string>;
  stdin?: string;
  timeoutMs?: number;
  stallMs?: number;
  stallKillMs?: number;
  maxOutputBytes?: number;
}

export interface RunHandlers {
  onStdout?(line: string): void;
  onStderr?(line: string): void;
  onStarted?(pid: number): void;
  onQueued?(): void;
  onStalled?(idleMs: number): void;
  onResumed?(): void;
}

export interface RunResult {
  code: number | null;
  signal: number | string | null;
  cancelled: boolean;
  timedOut: boolean;
  stalled: boolean;
  truncated: boolean;
  durationMs: number;
  error: string | null;
}

export interface SysStats {
  cpu_percent: number;
  cpu_count: number;
  mem_total: number;
  mem_used: number;
  mem_available: number;
  load_avg: number[];
  tracked_rss: number;
  tracked_cpu: number;
  os?: string;
  arch?: string;
}

export interface SearchMatch {
  path: string;
  line: number;
  text: string;
}

export interface ProcessRunner {
  readonly kind: 'rust-core' | 'node-fallback';
  run(spec: RunSpec, handlers?: RunHandlers, signal?: AbortSignal): Promise<RunResult>;
  setConcurrency(n: number): Promise<void>;
  stats(pids?: number[]): Promise<SysStats | null>;
  search(root: string, pattern: string, opts?: { regex?: boolean; caseInsensitive?: boolean; maxResults?: number; extensions?: string[] }): Promise<{ matches: SearchMatch[]; truncated: boolean; files_scanned: number }>;
  walk(root: string, maxFiles?: number): Promise<{ files: { path: string; size: number; mtime: number }[]; truncated: boolean }>;
  cancelAll(): Promise<void>;
  close(): Promise<void>;
}

/** Client for the Rust performance core (preferred runner). */
export class RustCore implements ProcessRunner {
  readonly kind = 'rust-core' as const;
  private client: JsonlClient;
  private jobs = new Map<string, { handlers: RunHandlers; resolve: (r: RunResult) => void }>();

  constructor(binary = coreBinary(), maxConcurrency = 4) {
    this.client = new JsonlClient('nexus-core', binary, ['serve', '--max-concurrency', String(maxConcurrency)]);
    this.client.on('event', (ev) => this.onEvent(ev.event, ev.data));
    this.client.on('exit', () => {
      for (const [, j] of this.jobs) {
        j.resolve({ code: null, signal: null, cancelled: false, timedOut: false, stalled: false, truncated: false, durationMs: 0, error: 'nexus-core exited unexpectedly' });
      }
      this.jobs.clear();
    });
  }

  async start(): Promise<this> {
    await this.client.start(10000);
    return this;
  }

  get pid(): number | undefined {
    return this.client.pid;
  }

  private onEvent(name: string, data: any): void {
    const job = data && typeof data.job_id === 'string' ? this.jobs.get(data.job_id) : undefined;
    if (!job) return;
    switch (name) {
      case 'job.stdout': job.handlers.onStdout?.(data.line); break;
      case 'job.stderr': job.handlers.onStderr?.(data.line); break;
      case 'job.started': job.handlers.onStarted?.(data.pid); break;
      case 'job.queued': job.handlers.onQueued?.(); break;
      case 'job.stalled': job.handlers.onStalled?.(data.idle_ms); break;
      case 'job.resumed': job.handlers.onResumed?.(); break;
      case 'job.exit':
        this.jobs.delete(data.job_id);
        job.resolve({
          code: data.code, signal: data.signal, cancelled: !!data.cancelled, timedOut: !!data.timed_out,
          stalled: !!data.stalled, truncated: !!data.truncated, durationMs: data.duration_ms ?? 0, error: data.error ?? null,
        });
        break;
    }
  }

  run(spec: RunSpec, handlers: RunHandlers = {}, signal?: AbortSignal): Promise<RunResult> {
    const jobId = randomUUID();
    return new Promise<RunResult>((resolve, reject) => {
      if (signal?.aborted) {
        resolve(cancelledResult());
        return;
      }
      const onAbort = () => { this.client.request('cancel', { job_id: jobId }, 5000).catch(() => undefined); };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.jobs.set(jobId, {
        handlers,
        resolve: (r) => { signal?.removeEventListener('abort', onAbort); resolve(r); },
      });
      this.client
        .request('spawn', {
          job_id: jobId, cmd: spec.cmd, args: spec.args ?? [], cwd: spec.cwd ?? null, env: spec.env ?? null,
          stdin: spec.stdin ?? null, timeout_ms: spec.timeoutMs ?? 0, stall_ms: spec.stallMs ?? 0,
          stall_kill_ms: spec.stallKillMs ?? 0, max_output_bytes: spec.maxOutputBytes ?? 0,
        }, 10000)
        .catch((e) => {
          this.jobs.delete(jobId);
          signal?.removeEventListener('abort', onAbort);
          reject(e);
        });
    });
  }

  async setConcurrency(n: number): Promise<void> {
    await this.client.request('set_concurrency', { max: n });
  }

  async stats(pids: number[] = []): Promise<SysStats | null> {
    try {
      return await this.client.request<SysStats>('stats', { pids: [process.pid, ...pids] }, 5000);
    } catch {
      return null;
    }
  }

  search(root: string, pattern: string, opts: { regex?: boolean; caseInsensitive?: boolean; maxResults?: number; extensions?: string[] } = {}) {
    return this.client.request('search', {
      root, pattern, regex: !!opts.regex, case_insensitive: !!opts.caseInsensitive,
      max_results: opts.maxResults ?? 100, extensions: opts.extensions ?? [],
    }, 60000);
  }

  walk(root: string, maxFiles = 5000) {
    return this.client.request('walk', { root, max_files: maxFiles }, 60000);
  }

  async cancelAll(): Promise<void> {
    await this.client.request('cancel_all', {}, 5000).catch(() => undefined);
  }

  async close(): Promise<void> {
    await this.client.close(5000);
  }
}

function cancelledResult(): RunResult {
  return { code: null, signal: null, cancelled: true, timedOut: false, stalled: false, truncated: false, durationMs: 0, error: null };
}

/**
 * Fallback used only when the Rust core binary has not been built (reported by
 * `nexus doctor`). Same semantics, implemented with Node's child_process.
 */
export class NodeRunner implements ProcessRunner {
  readonly kind = 'node-fallback' as const;
  private active = 0;
  private waiters: (() => void)[] = [];
  private children = new Set<number>();

  constructor(private max = 4) {}

  async setConcurrency(n: number): Promise<void> {
    this.max = Math.max(1, n);
    this.drain();
  }

  private drain() {
    while (this.active < this.max && this.waiters.length) {
      this.active++;
      this.waiters.shift()!();
    }
  }

  private acquire(handlers: RunHandlers): Promise<void> {
    if (this.active < this.max) {
      this.active++;
      return Promise.resolve();
    }
    handlers.onQueued?.();
    return new Promise((r) => this.waiters.push(r));
  }

  async run(spec: RunSpec, handlers: RunHandlers = {}, signal?: AbortSignal): Promise<RunResult> {
    await this.acquire(handlers);
    try {
      return await this.exec(spec, handlers, signal);
    } finally {
      this.active--;
      this.drain();
    }
  }

  private exec(spec: RunSpec, h: RunHandlers, signal?: AbortSignal): Promise<RunResult> {
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve(cancelledResult());
      const started = Date.now();
      let last = started;
      let cancelled = false, timedOut = false, stalled = false, truncated = false, stallReported = false;
      let bytes = 0;
      const max = spec.maxOutputBytes || 16 * 1024 * 1024;
      let child;
      try {
        child = spawn(spec.cmd, spec.args ?? [], {
          cwd: spec.cwd, env: spec.env ?? (process.env as Record<string, string>), detached: true,
          stdio: [spec.stdin != null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        });
      } catch (e: any) {
        return resolve({ ...cancelledResult(), cancelled: false, error: `failed to start ${spec.cmd}: ${e.message}` });
      }
      let spawnError: string | null = null;
      child.on('error', (e) => { spawnError = `failed to start ${spec.cmd}: ${e.message}`; });
      if (child.pid) { this.children.add(child.pid); h.onStarted?.(child.pid); }
      if (spec.stdin != null && child.stdin) { child.stdin.on('error', () => undefined); child.stdin.end(spec.stdin); }
      const kill = (sig: NodeJS.Signals) => { try { if (child.pid) process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch { /* gone */ } } };
      let termAt = 0;
      const stop = () => { if (!termAt) { termAt = Date.now(); kill('SIGTERM'); } };
      const onAbort = () => { cancelled = true; stop(); };
      signal?.addEventListener('abort', onAbort, { once: true });
      const tick = setInterval(() => {
        const now = Date.now();
        if (spec.timeoutMs && now - started > spec.timeoutMs && !timedOut) { timedOut = true; stop(); }
        const idle = now - last;
        if (spec.stallMs && idle > spec.stallMs && !stallReported) { stallReported = true; stalled = true; h.onStalled?.(idle); }
        if (stallReported && spec.stallMs && idle < spec.stallMs) { stallReported = false; h.onResumed?.(); }
        if (spec.stallKillMs && idle > spec.stallKillMs) { stalled = true; stop(); }
        if (termAt && now - termAt > 2000) kill('SIGKILL');
      }, 50);
      const wire = (stream: NodeJS.ReadableStream | null, cb?: (l: string) => void) => {
        if (!stream) return Promise.resolve();
        return new Promise<void>((done) => {
          const rl = readline.createInterface({ input: stream });
          rl.on('line', (line) => {
            last = Date.now();
            bytes += Buffer.byteLength(line) + 1;
            if (bytes > max) { truncated = true; return; }
            cb?.(line);
          });
          rl.on('close', () => done());
        });
      };
      const outDone = Promise.all([wire(child.stdout, h.onStdout), wire(child.stderr, h.onStderr)]);
      child.on('close', async (code, sig) => {
        await outDone;
        clearInterval(tick);
        signal?.removeEventListener('abort', onAbort);
        if (child.pid) this.children.delete(child.pid);
        if (termAt) kill('SIGKILL');
        resolve({ code, signal: sig, cancelled, timedOut, stalled, truncated, durationMs: Date.now() - started, error: spawnError });
      });
    });
  }

  async stats(): Promise<SysStats | null> {
    const os = await import('node:os');
    const mem = process.memoryUsage();
    return {
      cpu_percent: Math.min(100, (os.loadavg()[0] / os.cpus().length) * 100), cpu_count: os.cpus().length,
      mem_total: os.totalmem(), mem_used: os.totalmem() - os.freemem(), mem_available: os.freemem(),
      load_avg: os.loadavg(), tracked_rss: mem.rss, tracked_cpu: 0, arch: process.arch,
    };
  }

  async search(): Promise<never> {
    throw new Error('file search requires nexus-core (run ./install.sh or `npm run build:rust`)');
  }

  async walk(): Promise<never> {
    throw new Error('directory walk requires nexus-core (run ./install.sh or `npm run build:rust`)');
  }

  async cancelAll(): Promise<void> {
    for (const pid of this.children) { try { process.kill(-pid, 'SIGTERM'); } catch { /* gone */ } }
  }

  async close(): Promise<void> {
    await this.cancelAll();
  }
}

/** Prefer the Rust core; fall back to Node only if the binary is missing. */
export async function createRunner(maxConcurrency: number, onWarn?: (msg: string) => void): Promise<ProcessRunner> {
  const bin = coreBinary();
  if (fs.existsSync(bin)) {
    try {
      return await new RustCore(bin, maxConcurrency).start();
    } catch (e: any) {
      onWarn?.(`nexus-core failed to start (${e.message}); using the slower Node fallback`);
    }
  } else {
    onWarn?.('nexus-core is not built; using the Node fallback runner. Run ./install.sh to build it.');
  }
  return new NodeRunner(maxConcurrency);
}

/** Run a short command and collect its output (used for provider detection). */
export async function capture(runner: ProcessRunner, cmd: string, args: string[], opts: { env?: Record<string, string>; timeoutMs?: number; cwd?: string } = {}): Promise<{ stdout: string; stderr: string; result: RunResult }> {
  const out: string[] = [];
  const err: string[] = [];
  const result = await runner.run(
    { cmd, args, env: opts.env, cwd: opts.cwd, timeoutMs: opts.timeoutMs ?? 15000, maxOutputBytes: 1024 * 1024 },
    { onStdout: (l) => out.push(l), onStderr: (l) => err.push(l) },
  );
  return { stdout: out.join('\n'), stderr: err.join('\n'), result };
}
