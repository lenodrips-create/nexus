import * as fs from 'node:fs';
import * as readline from 'node:readline';
import { ROLES } from '../agents/roles';
import type { AgentMessage } from '../orchestrator/messages';
import type { ApprovalAnswer, ApprovalRequest, Approver, Notice, Session } from '../orchestrator/session';
import { Painter, sanitize } from './ansi';

/**
 * Incrementally hides machine-readable blocks in streamed agent text: the
 * ```nexus control block is dropped (its summary is printed when the turn ends)
 * and ```file:path blocks are collapsed into a one-line note. Text outside
 * those blocks is passed through as it arrives.
 */
export class StreamFilter {
  private pending = '';
  private emitted = 0;
  private block: { kind: 'nexus' | 'file'; fence: string; path: string; lines: number } | null = null;

  constructor(private note: (s: string) => string = (s) => s) {}

  push(text: string): string {
    this.pending += text;
    let out = '';
    let nl = this.pending.indexOf('\n');
    while (nl >= 0) {
      out += this.line(this.pending.slice(0, nl));
      this.pending = this.pending.slice(nl + 1);
      this.emitted = 0;
      nl = this.pending.indexOf('\n');
    }
    // Stream the start of a line early unless it could still turn out to be a fence.
    if (!this.block && /^\s*[^\s`]/.test(this.pending)) {
      out += this.pending.slice(this.emitted);
      this.emitted = this.pending.length;
    }
    return out;
  }

  flush(): string {
    let out = '';
    if (this.pending) out = this.block ? '' : this.pending.slice(this.emitted);
    if (this.block?.kind === 'file') out += this.note(`  [proposed file ${this.block.path}: ${this.block.lines} lines]`) + '\n';
    this.pending = '';
    this.emitted = 0;
    this.block = null;
    return out;
  }

  private line(line: string): string {
    if (this.block) {
      if (line.trim() === this.block.fence) {
        const b = this.block;
        this.block = null;
        return b.kind === 'file' ? this.note(`  [proposed file ${b.path}: ${b.lines} line${b.lines === 1 ? '' : 's'}]`) + '\n' : '';
      }
      this.block.lines++;
      return '';
    }
    const m = /^\s*(`{3,})(nexus|file:(.+?))\s*$/.exec(line);
    if (m) {
      this.block = { kind: m[2] === 'nexus' ? 'nexus' : 'file', fence: m[1], path: (m[3] ?? '').trim(), lines: 0 };
      return '';
    }
    return line.slice(this.emitted) + '\n';
  }
}

/**
 * Line-oriented output for pipes, CI logs and `--plain`. Streams the active
 * agent live; output of agents running in parallel is buffered and printed
 * whole when each finishes, so lines never interleave.
 */
export class PlainUI implements Approver {
  readonly interactive: boolean;
  private live: string | null = null;
  private liveFilter: StreamFilter | null = null;
  private buffers = new Map<string, { head: string; text: string; filter: StreamFilter }>();
  private atLineStart = true;
  /** Prompts are shown one at a time; other output is held while one is open. */
  private promptChain: Promise<unknown> = Promise.resolve();
  private held: string[] | null = null;
  private heldBytes = 0;
  private tty: { input: fs.ReadStream; output: fs.WriteStream } | null = null;

  constructor(private p: Painter, private out: NodeJS.WritableStream = process.stdout, allowPrompts = true) {
    if (allowPrompts) {
      try {
        if (process.stdin.isTTY) this.tty = { input: process.stdin as any, output: process.stderr as any };
        else {
          const fd = fs.openSync('/dev/tty', 'r+');
          this.tty = { input: fs.createReadStream('', { fd }), output: fs.createWriteStream('', { fd }) };
        }
      } catch {
        this.tty = null; // no controlling terminal: approvals are declined
      }
    }
    this.interactive = !!this.tty;
  }

  private write(s: string) {
    if (!s) return;
    if (this.held) {
      if (this.heldBytes < 2_000_000) this.held.push(s);
      else if (this.heldBytes !== Infinity) {
        this.held.push(this.p.gray('\n[… further output omitted while waiting for your answer …]\n'));
        this.heldBytes = Infinity;
        return;
      }
      this.heldBytes += s.length;
    } else this.out.write(s);
    this.atLineStart = s.endsWith('\n');
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.promptChain.then(async () => {
      if (!this.atLineStart) {
        this.out.write('\n');
        this.atLineStart = true;
      }
      this.held = [];
      this.heldBytes = 0;
      try {
        return await fn();
      } finally {
        const h = this.held ?? [];
        this.held = null;
        for (const s of h) this.out.write(s);
      }
    });
    this.promptChain = run.catch(() => undefined);
    return run;
  }

  /** Output that is not part of the live stream always starts on its own line. */
  private line(s: string) {
    if (!this.atLineStart) this.write('\n');
    this.write(s);
  }

  private filter(): StreamFilter {
    return new StreamFilter((t) => this.p.gray(t));
  }

  attach(session: Session): void {
    session.on('stream-start', (e: { streamId: string; agent: string; title: string; model: string }) => {
      const role = (ROLES as any)[e.agent];
      const name = e.agent === 'nexus' ? this.p.gray('[shell]') : this.p.bold(this.p.fg(role?.color ?? 45, role?.basic ?? 36, `[${role?.title ?? e.agent}]`));
      const head = `\n${name} ${e.title}${e.agent !== 'nexus' ? this.p.gray(` (${e.model})`) : ''}\n`;
      if (!this.live) {
        this.live = e.streamId;
        this.liveFilter = this.filter();
        this.line(head);
      } else this.buffers.set(e.streamId, { head, text: '', filter: this.filter() });
    });
    session.on('delta', (e: { streamId: string; text: string }) => {
      const t = sanitize(e.text);
      if (this.live === e.streamId) this.write(this.liveFilter!.push(t));
      else {
        const b = this.buffers.get(e.streamId);
        if (b && b.text.length < 500_000) b.text += b.filter.push(t);
      }
    });
    session.on('stream-end', (e: { streamId: string; ok: boolean; summary: string }) => {
      const tail = `${e.ok ? this.p.green('✓') : this.p.red('✗')} ${this.p.gray(sanitize(e.summary ?? ''))}\n`;
      if (this.live === e.streamId) {
        this.write(this.liveFilter!.flush());
        this.line(tail);
        this.live = null;
        this.liveFilter = null;
        const next = this.buffers.keys().next();
        if (!next.done) {
          // promote the next running stream to live
          const id = next.value;
          const b = this.buffers.get(id)!;
          this.buffers.delete(id);
          this.live = id;
          this.liveFilter = b.filter;
          this.line(b.head + b.text);
        }
      } else {
        const b = this.buffers.get(e.streamId);
        this.buffers.delete(e.streamId);
        if (b) {
          const body = b.text + b.filter.flush();
          this.line(b.head + body + (body && !body.endsWith('\n') ? '\n' : '') + tail);
        }
      }
    });
    session.on('notice', (n: Notice) => {
      const c = n.level === 'error' ? this.p.red(`✗ ${n.text}`) : n.level === 'warn' ? this.p.yellow(`! ${n.text}`) : n.level === 'success' ? this.p.green(`✓ ${n.text}`) : this.p.gray(`· ${n.text}`);
      this.line(`${c}\n`);
    });
    session.on('phase', (ph: string) => this.line(this.p.accent(`\n── ${ph} ──\n`)));
    session.on('message', (m: AgentMessage) => {
      if (['report', 'final', 'task'].includes(m.type) || m.sender === 'user') return;
      this.line(this.p.gray(`  ${m.sender} → ${m.recipient} (${m.type}): ${sanitize(m.content).replace(/\s+/g, ' ').slice(0, 400)}\n`));
    });
  }

  private prompt(q: string): Promise<string | null> {
    if (!this.tty) return Promise.resolve(null);
    const rl = readline.createInterface({ input: this.tty.input, output: this.tty.output, terminal: true });
    return new Promise((resolve) => {
      rl.question(q, (a) => { rl.close(); resolve(a); });
      rl.on('SIGINT', () => { rl.close(); resolve(null); });
    });
  }

  async approve(req: ApprovalRequest): Promise<ApprovalAnswer> {
    if (!this.tty) {
      this.line(this.p.yellow(`! Approval needed but no terminal is available — declined: ${req.title}\n`));
      return 'no';
    }
    return this.exclusive(() => this.approveNow(req));
  }

  private async approveNow(req: ApprovalRequest): Promise<ApprovalAnswer> {
    if (!this.tty) return 'no';
    this.tty.output.write(`\n${this.p.inverse(` APPROVAL REQUIRED · risk: ${req.risk} `)}\n${this.p.bold(req.title)}\n`);
    const lines = req.detail.split('\n');
    for (const l of lines.slice(0, 200)) {
      const t = sanitize(l);
      this.tty.output.write(`${t.startsWith('+') ? this.p.green(t) : t.startsWith('-') ? this.p.red(t) : t.startsWith('@@') ? this.p.cyan(t) : t}\n`);
    }
    if (lines.length > 200) this.tty.output.write(this.p.gray(`… ${lines.length - 200} more lines\n`));
    const a = ((await this.prompt(`Approve? [y]es / [n]o${req.allowAlways ? ' / [a]lways this session' : ''}: `)) ?? 'n').trim().toLowerCase();
    if (a === 'a' && req.allowAlways) return 'always';
    return a === 'y' || a === 'yes' ? 'yes' : 'no';
  }

  async ask(question: string, from: string): Promise<string | null> {
    if (!this.tty) return null;
    return this.exclusive(async () => {
      const a = await this.prompt(`\n${this.p.yellow(`${from} asks:`)} ${sanitize(question)}\n> `);
      return a && a.trim() ? a.trim() : null;
    });
  }

  close(): void {
    if (this.tty && this.tty.input !== (process.stdin as any)) {
      this.tty.input.destroy();
    }
  }
}
