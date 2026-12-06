import { spawn, ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as readline from 'node:readline';

export interface JsonlEvent {
  event: string;
  data: any;
}

interface Pending {
  resolve: (v: any) => void;
  reject: (e: Error) => void;
  timer?: NodeJS.Timeout;
  method: string;
}

/**
 * Request/response + event client for the newline-delimited JSON protocol
 * shared by nexus-core (Rust) and nexus-mind (Python). See docs/PROTOCOL.md.
 */
export class JsonlClient extends EventEmitter {
  private child: ChildProcess | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private closed = false;
  private stderrTail: string[] = [];
  readonly ready: Promise<any>;
  private readyResolve!: (v: any) => void;
  private readyReject!: (e: Error) => void;

  constructor(readonly name: string, readonly cmd: string, readonly args: string[], readonly opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
    super();
    this.ready = new Promise((res, rej) => {
      this.readyResolve = res;
      this.readyReject = rej;
    });
    // Callers that never await `ready` must not crash on an unhandled rejection.
    this.ready.catch(() => undefined);
  }

  start(readyTimeoutMs = 15000): Promise<any> {
    const child = spawn(this.cmd, this.args, { cwd: this.opts.cwd, env: this.opts.env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    const timer = setTimeout(() => this.readyReject(new Error(`${this.name} did not start within ${readyTimeoutMs}ms`)), readyTimeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      this.readyReject(new Error(`${this.name} failed to start: ${err.message}`));
      this.failAll(new Error(`${this.name} failed: ${err.message}`));
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      this.closed = true;
      const tail = this.stderrTail.join('\n');
      const err = new Error(`${this.name} exited (code ${code}, signal ${signal})${tail ? `: ${tail}` : ''}`);
      this.readyReject(err);
      this.failAll(err);
      this.emit('exit', { code, signal });
    });
    child.stdin!.on('error', () => undefined); // EPIPE when the service died; handled via 'exit'
    readline.createInterface({ input: child.stdout! }).on('line', (line) => this.onLine(line));
    readline.createInterface({ input: child.stderr! }).on('line', (line) => {
      this.stderrTail.push(line);
      if (this.stderrTail.length > 20) this.stderrTail.shift();
      this.emit('stderr', line);
    });
    this.once('event:ready', (data) => {
      clearTimeout(timer);
      this.readyResolve(data);
    });
    return this.ready;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  get alive(): boolean {
    return !!this.child && !this.closed;
  }

  private onLine(line: string): void {
    if (!line.trim()) return;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      this.emit('protocol-error', line);
      return;
    }
    if (msg && typeof msg.event === 'string') {
      this.emit('event', msg as JsonlEvent);
      this.emit(`event:${msg.event}`, msg.data);
      return;
    }
    const p = typeof msg?.id === 'number' ? this.pending.get(msg.id) : undefined;
    if (!p) return;
    this.pending.delete(msg.id);
    if (p.timer) clearTimeout(p.timer);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(new Error(`${this.name}.${p.method}: ${msg.error?.message ?? 'unknown error'}`));
  }

  request<T = any>(method: string, params: unknown = {}, timeoutMs = 60000): Promise<T> {
    if (!this.child || this.closed) return Promise.reject(new Error(`${this.name} is not running`));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const p: Pending = { resolve, reject, method };
      if (timeoutMs > 0) {
        p.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`${this.name}.${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      this.pending.set(id, p);
      this.child!.stdin!.write(JSON.stringify({ id, method, params }) + '\n');
    });
  }

  private failAll(err: Error): void {
    for (const [, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  async close(graceMs = 3000): Promise<void> {
    if (!this.child || this.closed) return;
    const child = this.child;
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, graceMs);
      child.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
      child.stdin!.end();
    });
  }
}
