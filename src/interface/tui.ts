import { randomUUID } from 'node:crypto';
import type { Agent } from '../agents/agent';
import { ROLE_ORDER, ROLES } from '../agents/roles';
import { DEFAULT_ROLES, isModelName, MODES, Mode, RoleId, updateConfigFile } from '../core/config';
import { knownModels } from '../providers/registry';
import { formatUsageReport } from './usage';
import { roleFromString } from '../agents/roles';
import * as path from 'node:path';
import { homePaths, VERSION } from '../core/paths';
import { ChangeManager } from '../permissions/changes';
import type { AgentMessage } from '../orchestrator/messages';
import type { ApprovalAnswer, ApprovalRequest, Approver, Notice, RunOutcome, Session } from '../orchestrator/session';
import { Painter, term } from './ansi';
import { parseKeys, editLine, Key } from './keys';
import { buildFrame, initialState, PickerRow, UIAgent, UIEntry, UIPicker, UIState } from './renderer';
import type { AppContext } from '../cli/context';

interface PendingApproval {
  req: ApprovalRequest;
  resolve: (a: ApprovalAnswer) => void;
}

interface PendingAsk {
  question: string;
  from: string;
  resolve: (s: string | null) => void;
}

const MAX_ENTRIES = 600;
const MAX_ENTRY_CHARS = 200_000;

/**
 * Full-screen interactive terminal UI (alternate screen, raw keyboard input).
 * Runs in Terminal.app or any ANSI terminal; degrades to 16 colours / no
 * colour / ASCII glyphs automatically.
 */
export class TUI implements Approver {
  readonly interactive = true;
  private s: UIState = initialState(VERSION);
  private p: Painter;
  private session: Session | null = null;
  private prev: string[] = [];
  private renderTimer: NodeJS.Timeout | null = null;
  private tick: NodeJS.Timeout | null = null;
  private statsTimer: NodeJS.Timeout | null = null;
  private streams = new Map<string, UIEntry>();
  private approvals: PendingApproval[] = [];
  private asks: PendingAsk[] = [];
  private history: string[] = [];
  private histPos = -1;
  private lastCtrlC = 0;
  private exiting = false;
  private exitResolve!: (code: number) => void;
  private mode: Mode;
  private ranSomething = false;
  private out = process.stdout;

  constructor(private ctx: AppContext, private opts: { mode: Mode; initial?: string; exitWhenDone?: boolean }) {
    this.p = new Painter(ctx.caps);
    this.mode = opts.mode;
  }

  attach(session: Session): void {
    this.session = session;
    const s = this.s;
    s.sessionName = session.name;
    s.sessionId = session.id;
    s.mode = this.mode;
    s.providers = this.ctx.providers.map((p) => ({ id: p.id, usable: p.usable }));
    s.diversity = session.diversityNote();
    this.syncAgents();
    s.tasks = session.board.list();
    session.on('stream-start', (e: { streamId: string; agent: string; title: string; model: string }) => {
      const role = (ROLES as any)[e.agent];
      const entry: UIEntry = {
        id: e.streamId, kind: e.agent === 'nexus' ? 'command' : 'agent', agent: e.agent, label: role?.title ?? e.agent,
        color: role ? [role.color, role.basic] : undefined, title: e.title, model: e.model, text: '', status: 'streaming', time: Date.now(),
      };
      this.streams.set(e.streamId, entry);
      this.push(entry);
    });
    session.on('delta', (e: { streamId: string; text: string }) => {
      const en = this.streams.get(e.streamId);
      if (en && en.text.length < MAX_ENTRY_CHARS) en.text += e.text;
      this.schedule();
    });
    session.on('stream-end', (e: { streamId: string; ok: boolean; summary: string; verdict?: string }) => {
      const en = this.streams.get(e.streamId);
      if (en) {
        en.status = e.ok ? 'ok' : 'error';
        en.summary = e.verdict ? `${e.summary} [verdict: ${e.verdict}]` : e.summary;
        if (!e.ok && !en.text) en.text = e.summary;
        this.streams.delete(e.streamId);
      }
      this.schedule();
    });
    session.on('message', (m: AgentMessage) => {
      if (m.sender === 'user' && m.type === 'task') return;
      if (['report', 'final', 'task'].includes(m.type) && m.sender !== 'nexus') return;
      if (m.sender === 'nexus' && m.type === 'report') return; // command output already streamed
      this.push({ id: randomUUID(), kind: 'system', text: `${m.sender} ${this.p.g.arrow} ${m.recipient} (${m.type}): ${m.content.slice(0, 600)}`, status: 'info', time: m.timestamp });
    });
    session.on('notice', (n: Notice) => this.notice(n.level, n.text));
    session.on('phase', (ph: string) => { s.phase = ph; this.schedule(); });
    session.on('agent', () => this.syncAgents());
    session.on('task', () => {
      s.tasks = session.board.list();
      if (s.tasks.length && !s.showTasks && !this.shownTasksOnce && (this.out.rows ?? 24) >= 30) { s.showTasks = true; this.shownTasksOnce = true; }
      this.schedule();
    });
    session.on('usage', (u: { status: string; message: string }) => {
      s.usage = u.status === 'ok' ? null : u.message;
      this.schedule();
    });
  }

  private shownTasksOnce = false;

  private syncAgents(): void {
    if (!this.session) return;
    this.s.agents = [...this.session.agents.values()].map((a: Agent): UIAgent => ({
      id: a.id, label: a.role.label, color: [a.role.color, a.role.basic], state: a.state, activity: a.state === 'idle' ? 'Idle' : a.activity, modelKey: a.modelKey,
    }));
    this.s.turns = `${this.session.bus.turnCount}/${this.session.bus.maxTurns}`;
    this.s.rolesOn = this.session.agents.size;
    this.s.rolesTotal = ROLE_ORDER.length;
    this.schedule();
  }

  private push(e: UIEntry): void {
    this.s.entries.push(e);
    if (this.s.entries.length > MAX_ENTRIES) this.s.entries.splice(0, this.s.entries.length - MAX_ENTRIES);
    this.schedule();
  }

  notice(level: Notice['level'], text: string): void {
    this.push({ id: randomUUID(), kind: 'notice', level, text, status: 'info', time: Date.now() });
  }

  // ------------------------------------------------------------- terminal
  async run(): Promise<number> {
    const stdin = process.stdin;
    if (!stdin.isTTY || !this.out.isTTY) throw new Error('the interactive interface needs a terminal (use --plain for pipes)');
    const restore = () => this.restoreTerminal();
    process.on('exit', restore);
    this.out.write(term.altOn + term.clear + term.pasteOn);
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    stdin.on('data', (d: string) => { for (const k of parseKeys(d)) this.onKey(k); });
    this.out.on('resize', () => { this.prev = []; this.out.write(term.clear); this.render(); });
    process.on('SIGTERM', () => this.quit('stopped by `nexus stop`'));
    process.on('SIGHUP', () => this.quit('terminal closed'));
    this.tick = setInterval(() => {
      if (this.s.busy || this.s.agents.some((a) => a.state === 'working' || a.state === 'queued') || this.s.tasks.some((t) => t.status === 'running')) {
        this.s.frame++;
        this.render();
      } else if (Date.now() % 1000 < 120) this.render(); // keep the session clock moving
    }, 110);
    const pollStats = async () => {
      const st = await this.ctx.runner.stats([this.ctx.mind.pid ?? 0].filter(Boolean) as number[]).catch(() => null);
      if (st) { this.s.stats = st; this.schedule(); }
    };
    pollStats();
    this.statsTimer = setInterval(pollStats, 2000);
    this.intro();
    this.render();
    if (this.opts.initial) setImmediate(() => this.submit(this.opts.initial!, this.mode));
    return new Promise<number>((r) => (this.exitResolve = r));
  }

  private intro(): void {
    const usable = this.ctx.providers.filter((p) => p.usable);
    this.push({ id: 'intro', kind: 'system', status: 'info', time: Date.now(), text:
      `Project: ${this.session?.projectDir}\n` +
      `Providers: ${usable.length ? usable.map((p) => `${p.name} (${p.auth}${p.billing === 'free-local' ? ', local' : ''})`).join(', ') : 'none usable'}\n` +
      `Type an objective and press Enter to run it in ${this.mode} mode, or /help for commands.` });
    for (const p of this.ctx.providers.filter((x) => x.installed && !x.usable)) this.notice('warn', `${p.name}: ${p.reason}`);
    for (const w of this.ctx.warnings) this.notice('warn', w);
  }

  private restoreTerminal(): void {
    try {
      if (process.stdin.isTTY) process.stdin.setRawMode(false);
      this.out.write(term.pasteOff + term.show + term.altOff);
    } catch { /* terminal already gone */ }
  }

  private schedule(): void {
    if (this.renderTimer) return;
    this.renderTimer = setTimeout(() => { this.renderTimer = null; this.render(); }, 30);
  }

  private render(): void {
    if (this.exiting) return;
    const W = this.out.columns || 80;
    const H = this.out.rows || 24;
    const f = buildFrame(this.s, W, H, this.p);
    let buf = term.hide;
    for (let i = 0; i < H; i++) {
      const line = f.lines[i] ?? '';
      if (this.prev[i] !== line) buf += term.move(i, 0) + term.clearLine + line;
    }
    this.prev = f.lines.slice();
    if (f.cursor) buf += term.move(f.cursor.row, Math.min(W - 1, f.cursor.col)) + term.show;
    this.out.write(buf);
  }

  // --------------------------------------------------------------- input
  private onKey(k: Key): void {
    const s = this.s;
    if (s.modal && this.approvals.length) return this.onModalKey(k);
    if (s.picker) return this.onPickerKey(k);
    if (k.name === 'ctrl' && k.key === 'r') return this.openPicker();
    if (k.name === 'ctrl' && k.key === 'c') return this.onCtrlC();
    if (k.name === 'ctrl' && k.key === 'd') {
      if (!s.input) { this.quit('bye'); return; }
      return;
    }
    if (k.name === 'ctrl' && k.key === 'l') { this.prev = []; this.out.write(term.clear); this.render(); return; }
    if (k.name === 'ctrl' && k.key === 't') { s.showTasks = !s.showTasks; this.schedule(); return; }
    if (k.name === 'tab') {
      if (!s.showTasks) { s.showTasks = true; s.focus = 'tasks'; }
      else s.focus = s.focus === 'input' ? 'tasks' : 'input';
      this.schedule();
      return;
    }
    if (k.name === 'shift-tab') { s.showTasks = !s.showTasks; s.focus = 'input'; this.schedule(); return; }
    const page = Math.max(3, (this.out.rows || 24) - 16);
    if (k.name === 'pageup' || k.name === 'shift-up') { s.scroll += k.name === 'pageup' ? page : 1; this.schedule(); return; }
    if (k.name === 'pagedown' || k.name === 'shift-down') { s.scroll = Math.max(0, s.scroll - (k.name === 'pagedown' ? page : 1)); this.schedule(); return; }
    if (s.focus === 'tasks') {
      if (k.name === 'up') s.taskCursor = Math.max(0, s.taskCursor - 1);
      else if (k.name === 'down') s.taskCursor = Math.min(Math.max(0, s.tasks.length - 1), s.taskCursor + 1);
      else if (k.name === 'enter' || k.name === 'right' || k.name === 'left') {
        const t = s.tasks[s.taskCursor];
        if (t) s.expanded.has(t.id) ? s.expanded.delete(t.id) : s.expanded.add(t.id);
      } else if (k.name === 'escape') s.focus = 'input';
      this.schedule();
      return;
    }
    if (k.name === 'escape' && this.asks.length) { this.finishAsk(null); return; }
    if (k.name === 'enter') {
      const text = s.input.trim();
      s.input = '';
      s.cursor = 0;
      s.scroll = 0;
      if (this.asks.length) this.finishAsk(text);
      else if (text) {
        this.history.push(text);
        this.histPos = -1;
        this.submit(text, this.mode);
      }
      this.schedule();
      return;
    }
    if (k.name === 'up' || k.name === 'down') {
      if (!this.history.length) return;
      if (k.name === 'up') this.histPos = this.histPos < 0 ? this.history.length - 1 : Math.max(0, this.histPos - 1);
      else this.histPos = this.histPos < 0 ? -1 : this.histPos + 1 >= this.history.length ? -1 : this.histPos + 1;
      s.input = this.histPos < 0 ? '' : this.history[this.histPos];
      s.cursor = s.input.length;
      this.schedule();
      return;
    }
    if (k.name === 'end' && !s.input) { s.scroll = 0; this.schedule(); return; }
    const r = editLine(s.input, s.cursor, k);
    if (r) { s.input = r.input; s.cursor = r.cursor; this.schedule(); }
  }

  private onCtrlC(): void {
    const s = this.s;
    if (this.asks.length) { this.finishAsk(null); return; }
    if (this.session?.running) {
      this.session.cancel('cancelled with Ctrl-C');
      this.lastCtrlC = Date.now();
      return;
    }
    if (s.input) { s.input = ''; s.cursor = 0; this.schedule(); return; }
    if (Date.now() - this.lastCtrlC < 2000) { this.quit('bye'); return; }
    this.lastCtrlC = Date.now();
    this.notice('info', 'Press Ctrl-C again (or Ctrl-D) to quit.');
  }

  // ----------------------------------------------------- role picker
  /** Open the "pick your team" screen: toggle roles and choose an AI for each. */
  private openPicker(): void {
    const session = this.session;
    if (!session) return;
    if (session.running) { this.notice('warn', 'Roles can only be changed between runs. Press Ctrl-C to stop the current run first.'); return; }
    if (this.asks.length) return;
    const cfg = this.ctx.config;
    const usable = this.ctx.providers.filter((p) => p.usable && p.id !== 'mock').map((p) => p.id as string);
    if (this.ctx.providers.some((p) => p.id === 'mock' && p.usable)) usable.push('mock');
    const models: Record<string, string[]> = {};
    for (const p of this.ctx.providers) { const list = knownModels(p.id, cfg, p).slice(0, 20); if (list.length) models[p.id] = list; }
    const rows: PickerRow[] = ROLE_ORDER.map((r) => {
      const live = session.agents.get(r);
      return {
        id: r, title: ROLES[r].title, label: ROLES[r].label, color: [ROLES[r].color, ROLES[r].basic], brief: ROLES[r].brief,
        enabled: !!live, provider: session.init.agentProviders?.[r] ?? cfg.agents[r].provider, model: session.init.agentModels?.[r] ?? cfg.agents[r].model,
      };
    });
    const first = Math.max(0, rows.findIndex((r) => r.enabled));
    const defaultProvider = session.defaultProviderId();
    this.s.picker = { rows, cursor: first, providers: usable, models, defaultProvider, note: '' };
    this.pickerStart = JSON.stringify(rows.map((r) => [r.enabled, r.provider, r.model]));
    this.prev = [];
    this.schedule();
  }

  private pickerStart = '';

  private onPickerKey(k: Key): void {
    const pk = this.s.picker!;
    const row = pk.rows[pk.cursor];
    if (pk.editing != null) {
      if (k.name === 'escape' || (k.name === 'ctrl' && k.key === 'c')) pk.editing = null;
      else if (k.name === 'enter') {
        const name = pk.editing.trim();
        if (name && !isModelName(name)) { pk.note = `"${name}" is not a valid model name (letters, digits, . _ : / @ + -)`; this.schedule(); return; }
        row.model = name || null;
        row.enabled = true;
        pk.editing = null;
        pk.note = name ? `${row.title} will use ${name}` : `${row.title} will use the default model`;
      } else if (k.name === 'backspace') pk.editing = pk.editing.slice(0, -1);
      else if (k.name === 'char' && pk.editing.length < 100) pk.editing += k.text.replace(/\s/g, '');
      else if (k.name === 'paste') pk.editing = (pk.editing + k.text.replace(/\s/g, '')).slice(0, 100);
      this.schedule();
      return;
    }
    const ch = k.name === 'char' ? k.text.toLowerCase() : '';
    const move = (d: number) => { pk.cursor = Math.min(pk.rows.length - 1, Math.max(0, pk.cursor + d)); pk.note = ''; };
    if (k.name === 'escape' || (k.name === 'ctrl' && k.key === 'c')) { this.s.picker = null; this.prev = []; this.schedule(); return; }
    if (k.name === 'enter') return void this.applyPicker();
    if (k.name === 'up') move(-1);
    else if (k.name === 'down') move(1);
    else if (k.name === 'pageup') move(-8);
    else if (k.name === 'pagedown') move(8);
    else if (k.name === 'home') pk.cursor = 0;
    else if (k.name === 'end') pk.cursor = pk.rows.length - 1;
    else if (ch === ' ' || ch === 'x') { row.enabled = !row.enabled; pk.note = ''; }
    else if (k.name === 'left' || k.name === 'right' || k.name === 'tab') {
      const options: (string | null)[] = [null, ...pk.providers];
      if (row.provider && !options.includes(row.provider)) options.splice(1, 0, row.provider);
      const at = Math.max(0, options.indexOf(row.provider));
      const next = (at + (k.name === 'left' ? options.length - 1 : 1)) % options.length;
      row.provider = options[next];
      row.model = null;
      row.enabled = true;
      pk.note = row.provider && !pk.providers.includes(row.provider) ? `${row.provider} is not ready; this role will use the default` : '';
    } else if (ch === 'm') {
      const list = row.provider ? pk.models[row.provider] ?? [] : pk.models[pk.defaultProvider] ?? [];
      if (!list.length) pk.note = `no model names known for ${row.provider ?? pk.defaultProvider}; press t to type one`;
      else {
        const opts: (string | null)[] = [null, ...list];
        row.model = opts[(Math.max(0, opts.indexOf(row.model)) + 1) % opts.length];
        pk.note = '';
      }
    } else if (ch === 't' || ch === 'e') {
      pk.editing = row.model ?? '';
      pk.note = '';
    } else if (ch === 'r') {
      for (const r of pk.rows) { r.enabled = DEFAULT_ROLES.includes(r.id as RoleId); r.provider = null; r.model = null; }
      pk.note = 'back to the 7 default roles';
    } else if (ch === 'a') {
      for (const r of pk.rows) r.enabled = true;
      pk.note = 'all roles on';
    } else if (ch === 'n') {
      for (const r of pk.rows) r.enabled = false;
      pk.note = 'all roles off';
    } else return;
    this.schedule();
  }

  /** Save the picked team: update the live session and remember it in ~/.nexus/config.json. */
  private applyPicker(): void {
    const session = this.session;
    const pk = this.s.picker;
    if (!session || !pk) return;
    const enabled = pk.rows.filter((r) => r.enabled).map((r) => r.id as RoleId);
    if (!enabled.length) { pk.note = 'Turn on at least one role first'; this.schedule(); return; }
    if (JSON.stringify(pk.rows.map((r) => [r.enabled, r.provider, r.model])) === this.pickerStart) {
      this.s.picker = null; this.prev = []; this.schedule(); return;
    }
    const cfg = this.ctx.config;
    const before = JSON.parse(JSON.stringify(cfg.agents));
    for (const r of pk.rows) cfg.agents[r.id as RoleId] = { enabled: r.enabled, provider: (r.provider as any) ?? null, model: r.model };
    let notices: string[];
    try {
      notices = session.rebuildAgents(enabled);
    } catch (e: any) {
      Object.assign(cfg.agents, before);
      pk.note = e.message;
      this.schedule();
      return;
    }
    try {
      updateConfigFile(homePaths().config, (raw) => {
        raw.agents = raw.agents ?? {};
        for (const r of pk.rows) raw.agents[r.id] = { enabled: r.enabled, provider: r.provider, model: r.model };
        // remember typed model names so they are offered next time
        raw.providers = raw.providers ?? {};
        for (const r of pk.rows) {
          const prov = r.provider ?? pk.defaultProvider;
          if (!r.model || prov === 'mock' || (pk.models[prov] ?? []).includes(r.model)) continue;
          const pc = (raw.providers[prov] = raw.providers[prov] ?? {});
          pc.models = [...new Set([...(pc.models ?? (cfg.providers as any)[prov]?.models ?? []), r.model])];
        }
      });
    } catch (e: any) {
      this.notice('warn', `Team changed for this session but could not be saved: ${e.message}`);
    }
    this.s.picker = null;
    this.prev = [];
    this.s.diversity = session.diversityNote();
    this.syncAgents();
    this.notice('success', `Team updated: ${enabled.length} role${enabled.length === 1 ? '' : 's'} on — ${enabled.map((r) => ROLES[r].title).join(', ')}`);
    for (const n of notices) this.notice('warn', n);
    if (this.s.diversity) this.notice('info', this.s.diversity);
  }

  /** Give every role on one AI a new model (roles with their own model keep it). Saved to the config. */
  private switchProviderModel(prov: string, model: string): void {
    const session = this.session;
    if (!session) return;
    if (session.running) { this.notice('warn', 'Models can only be changed between runs.'); return; }
    const reset = model === 'default';
    if (!reset && !isModelName(model)) { this.notice('warn', `"${model}" is not a valid model name`); return; }
    const cfg = this.ctx.config;
    // the MOCK test double has no saved settings; give it an in-memory entry so tests can switch its model
    const pc = (cfg.providers as any)[prov] ?? (prov === 'mock' ? ((cfg.providers as any).mock = { enabled: true, model: null, models: [], extraArgs: [] }) : null);
    if (!pc) { this.notice('warn', `Unknown AI "${prov}"`); return; }
    const before = pc.model;
    pc.model = reset ? null : model;
    // a session-wide --model would override this, so drop it
    if (session.init.providerOverride === prov) session.init.modelOverride = null;
    try {
      for (const n of session.rebuildAgents([...session.agents.keys()])) this.notice('warn', n);
    } catch (e: any) { pc.model = before; this.notice('warn', e.message); return; }
    if (prov !== 'mock') {
      try {
        updateConfigFile(homePaths().config, (raw) => { raw.providers = raw.providers ?? {}; raw.providers[prov] = { ...(raw.providers[prov] ?? {}), model: reset ? null : model }; });
      } catch (e: any) { this.notice('warn', `Changed for this session but not saved: ${e.message}`); }
    }
    this.s.diversity = session.diversityNote();
    this.syncAgents();
    const affected = [...session.agents.values()].filter((a) => a.provider.id === prov);
    const own = affected.filter((a) => a.model && a.model !== pc.model);
    this.notice('success', `${prov} now uses ${reset ? 'its default model' : model} for ${affected.length - own.length} role${affected.length - own.length === 1 ? '' : 's'}${own.length ? ` (${own.map((a) => a.role.title).join(', ')} ${own.length === 1 ? 'keeps its' : 'keep their'} own model)` : ''}`);
  }

  private onModalKey(k: Key): void {
    const m = this.s.modal!;
    const cur = this.approvals[0];
    const ch = k.name === 'char' ? k.text.toLowerCase() : '';
    if (ch === 'y') return this.finishApproval('yes');
    if (ch === 'n' || k.name === 'escape' || (k.name === 'ctrl' && k.key === 'c')) return this.finishApproval('no');
    if (ch === 'a' && cur.req.allowAlways) return this.finishApproval('always');
    const page = Math.max(3, (this.out.rows || 24) - 18);
    if (k.name === 'up') m.scroll = Math.max(0, m.scroll - 1);
    else if (k.name === 'down') m.scroll += 1;
    else if (k.name === 'pageup') m.scroll = Math.max(0, m.scroll - page);
    else if (k.name === 'pagedown' || ch === ' ') m.scroll += page;
    this.schedule();
  }

  // ------------------------------------------------------------ approver
  approve(req: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalAnswer> {
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve('no');
      const entry: PendingApproval = { req, resolve };
      signal?.addEventListener('abort', () => {
        const i = this.approvals.indexOf(entry);
        if (i >= 0) { this.approvals.splice(i, 1); resolve('no'); this.showNextApproval(); }
      }, { once: true });
      this.approvals.push(entry);
      if (this.approvals.length === 1) this.showNextApproval();
      this.out.write('\x07'); // terminal bell to draw attention
    });
  }

  private showNextApproval(): void {
    const next = this.approvals[0];
    if (!next) { this.s.modal = null; this.prev = []; this.schedule(); return; }
    const r = next.req;
    this.s.modal = {
      kind: 'approval', title: r.title, lines: r.detail.split('\n'), scroll: 0, risk: r.risk,
      options: `[y] ${r.kind === 'plan' ? 'approve plan' : r.kind === 'command' ? 'run' : 'apply'}   [n] decline${r.allowAlways ? `   [a] always allow ${r.kind === 'command' ? 'this command' : 'edits'} this session` : ''}`,
    };
    this.schedule();
  }

  private finishApproval(a: ApprovalAnswer): void {
    const cur = this.approvals.shift();
    if (!cur) return;
    this.notice(a === 'no' ? 'info' : 'success', `${a === 'no' ? 'Declined' : a === 'always' ? 'Approved (always for this session)' : 'Approved'}: ${cur.req.title}`);
    cur.resolve(a);
    this.showNextApproval();
  }

  ask(question: string, from: string, signal?: AbortSignal): Promise<string | null> {
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve(null);
      this.asks.push({ question, from, resolve });
      signal?.addEventListener('abort', () => this.finishAsk(null), { once: true });
      if (this.asks.length === 1) this.showAsk();
    });
  }

  private showAsk(): void {
    const a = this.asks[0];
    if (!a) { this.s.prompt = 'nexus > '; this.schedule(); return; }
    this.notice('warn', `${a.from} asks you: ${a.question}  (type an answer and press Enter; Esc to skip)`);
    this.s.prompt = `answer ${a.from} > `;
    this.out.write('\x07');
    this.schedule();
  }

  private finishAsk(answer: string | null): void {
    const a = this.asks.shift();
    if (!a) return;
    if (answer) this.push({ id: randomUUID(), kind: 'user', text: `(answer to ${a.from}) ${answer}`, status: 'info', time: Date.now() });
    a.resolve(answer || null);
    this.showAsk();
  }

  // ------------------------------------------------------------- actions
  private async submit(text: string, mode: Mode): Promise<void> {
    if (text.startsWith('/')) return this.command(text);
    // shortcuts: "!" switches models, "%" shows the usage analysis
    if (text.startsWith('!')) return this.command(`/model ${text.slice(1).trim()}`);
    if (text.startsWith('%')) return this.command(`/usage ${text.slice(1).trim()}`);
    if (!this.session) return;
    if (this.session.running) {
      this.notice('warn', 'A run is in progress. Press Ctrl-C to cancel it first.');
      return;
    }
    this.push({ id: randomUUID(), kind: 'user', text, status: 'info', time: Date.now() });
    this.s.busy = true;
    this.s.mode = mode;
    this.ranSomething = true;
    this.schedule();
    let outcome: RunOutcome;
    try {
      outcome = await this.session.run(text, mode);
    } catch (e: any) {
      this.notice('error', e.message);
      this.s.busy = false;
      return;
    }
    this.s.busy = false;
    const level = outcome.status === 'completed' ? 'success' : outcome.status === 'partial' ? 'warn' : 'error';
    this.notice(level, `Run ${outcome.status.toUpperCase()}${outcome.reportPath ? ` — report saved to ${outcome.reportPath}` : ''}`);
    for (const n of outcome.notes) this.notice('info', n);
    this.syncAgents();
    if (this.opts.exitWhenDone) this.quit('done');
  }

  private help(): void {
    this.push({ id: randomUUID(), kind: 'system', status: 'info', time: Date.now(), text: [
      'Commands:',
      '  <text>                 run an objective in the current mode',
      `  /mode <m>              switch mode (${MODES.join(', ')})`,
      '  /<mode> <text>         run once in a mode, e.g. /debate Rust or Python?',
      '  /roles                 pick which of the 25 roles are on and which AI each uses (or Ctrl-R)',
      '  ! or /model            show models · ! reviewer opus (one role) · ! claude sonnet (one AI) · ! sonnet (whole team)',
      '  % or /usage            usage analysis for this session · % all (30 days) · % 7 (last 7 days)',
      '  /usage [all|days]      usage analysis: turns, time and tokens per AI, model and role',
      '  /agents  /providers    show the team and provider status',
      '  /tasks                 toggle the task panel (Tab focuses it; Enter expands a task)',
      '  /history               recent sessions      /export [md|json]  export this session',
      '  /rollback              undo every file change made in this session',
      '  /cancel                cancel the current run (or Ctrl-C)',
      '  /clear                 clear the screen     /quit  exit (or Ctrl-D)',
      'Keys: Ctrl-R pick roles · PgUp/PgDn or Shift-↑/↓ scroll · ↑/↓ input history · Ctrl-T tasks · Ctrl-L redraw',
    ].join('\n') });
  }

  private async command(line: string): Promise<void> {
    const [cmd, ...rest] = line.slice(1).split(/\s+/);
    const arg = rest.join(' ').trim();
    const sys = (text: string) => this.push({ id: randomUUID(), kind: 'system', text, status: 'info', time: Date.now() });
    switch (cmd) {
      case 'help': case '?': return this.help();
      case 'quit': case 'exit': case 'q': return this.quit('bye');
      case 'clear': this.s.entries = []; this.s.scroll = 0; this.schedule(); return;
      case 'cancel': this.session?.running ? this.session.cancel('cancelled by /cancel') : this.notice('info', 'Nothing is running.'); return;
      case 'tasks': this.s.showTasks = !this.s.showTasks; this.schedule(); return;
      case 'mode':
        if (!MODES.includes(arg as Mode)) { this.notice('warn', `Usage: /mode <${MODES.join('|')}>`); return; }
        this.mode = arg as Mode;
        this.s.mode = this.mode;
        this.notice('info', `Mode set to ${this.mode}${this.mode === 'review' ? ' (read-only)' : ''}`);
        return;
      case 'roles': case 'role': this.openPicker(); return;
      case 'usage': case 'stats': {
        const session = this.session;
        const all = arg === 'all' || /^\d+$/.test(arg);
        await session?.flush();
        const names = Object.fromEntries(ROLE_ORDER.map((r) => [r, ROLES[r].title]));
        const rep = await this.ctx.mind.usageReport(all ? { days: /^\d+$/.test(arg) ? Number(arg) : 30, names } : { sessionId: session?.id, names }).catch((e) => { this.notice('error', e.message); return null; });
        if (!rep) return;
        const W = Math.max(40, (this.out.columns || 100) - 4);
        const scope = all ? `last ${/^\d+$/.test(arg) ? arg : 30} days` : 'this session';
        sys(formatUsageReport(rep, W, new Painter({ ...this.p.caps, color: 0, attrs: false }), { scope, roleTitle: (id) => ROLES[id as RoleId]?.title ?? id }).join('\n')
          + `\n\n/usage all (last 30 days) · /usage 7 (last 7 days) · nexus usage in a terminal for the full report`);
        return;
      }
      case 'model': case 'models': {
        const session = this.session;
        if (!session) return;
        const [roleArg, modelArg] = rest.filter(Boolean);
        const role = roleFromString(roleArg ?? '');
        const provId = !role && roleArg && session && ([...session.agents.values()].some((a) => a.provider.id === roleArg) || this.ctx.providers.some((p) => p.id === roleArg && p.usable)) ? roleArg : null;
        if (roleArg && !role && (provId ? modelArg : !modelArg)) {
          // "! opus" → the whole team on the default AI;  "! claude opus" → every role on that AI
          const prov = provId ?? session.defaultProviderId();
          const model = provId ? modelArg : roleArg;
          return this.switchProviderModel(prov, model);
        }
        if (!role || !modelArg) {
          const lines = [...session.agents.values()].map((a) => {
            const known = knownModels(a.provider.id, this.ctx.config, a.status);
            return `${a.role.label.padEnd(14)} ${a.modelKey.padEnd(26)} ${known.length ? `can use: ${known.slice(0, 8).join(', ')}` : '(type any model name)'}`;
          });
          sys(`${lines.join('\n')}\n\nSwitch models (type ! or /model):\n  ! reviewer opus     one role\n  ! claude sonnet     every role on that AI\n  ! sonnet            every role on the default AI (${session.defaultProviderId()})\n  "default" instead of a model goes back. Or Ctrl-R, pick a role, then m (next model) or t (type one).`);
          return;
        }
        if (session.running) { this.notice('warn', 'Models can only be changed between runs.'); return; }
        const reset = modelArg === 'default';
        if (!reset && !isModelName(modelArg)) { this.notice('warn', `"${modelArg}" is not a valid model name`); return; }
        const cfg = this.ctx.config;
        const before = { ...cfg.agents[role] };
        cfg.agents[role] = { ...cfg.agents[role], enabled: true, model: reset ? null : modelArg };
        const models = { ...(session.init.agentModels ?? {}) };
        delete models[role];
        session.init.agentModels = models;
        const roles = [...new Set<RoleId>([...session.agents.keys(), role])];
        try {
          for (const n of session.rebuildAgents(roles)) this.notice('warn', n);
        } catch (e: any) { cfg.agents[role] = before; this.notice('warn', e.message); return; }
        try {
          updateConfigFile(homePaths().config, (raw) => { raw.agents = raw.agents ?? {}; raw.agents[role] = { ...(raw.agents[role] ?? {}), enabled: true, model: reset ? null : modelArg }; });
        } catch (e: any) { this.notice('warn', `Changed for this session but not saved: ${e.message}`); }
        this.s.diversity = session.diversityNote();
        this.syncAgents();
        this.notice('success', `${ROLES[role].title} now uses ${session.agents.get(role)?.modelKey ?? modelArg}`);
        return;
      }
      case 'agents':
        if (!this.session) return;
        sys([...this.session.agents.values()].map((a) => `${a.role.label.padEnd(12)} ${a.identity}  [${a.modelKey}]  ${a.state}${a.limitedReason ? ` (${a.limitedReason})` : ''}`).join('\n') + `\n${this.session.diversityNote()}`);
        return;
      case 'providers':
        sys(this.ctx.providers.map((p) => `${p.usable ? '●' : '○'} ${p.name.padEnd(22)} ${p.installed ? (p.version ?? '') : 'not installed'}  ${p.reason}`).join('\n'));
        return;
      case 'history': {
        const list = await this.ctx.mind.listSessions(12).catch(() => []);
        sys(list.map((x) => `${x.id}  ${x.mode.padEnd(8)} ${x.status.padEnd(9)} ${x.name} — ${(x.objective || '').slice(0, 60)}`).join('\n') || 'No sessions yet.');
        return;
      }
      case 'export': {
        if (!this.session) return;
        const fmt = arg === 'json' ? 'json' : 'md';
        const r = await this.ctx.mind.exportSession(this.session.id, fmt, path.join(homePaths().reports, `${this.session.id}.export.${fmt}`)).catch((e) => ({ error: e.message } as any));
        this.notice(r.error ? 'error' : 'success', r.error ?? `Exported to ${r.path}`);
        return;
      }
      case 'rollback': {
        if (!this.session) return;
        if (this.session.running) { this.notice('warn', 'Cancel the current run first.'); return; }
        try {
          const lines = ChangeManager.rollback(this.session.id);
          sys(lines.join('\n') || 'Nothing to roll back.');
        } catch (e: any) { this.notice('warn', e.message); }
        return;
      }
      default:
        if (MODES.includes(cmd as Mode)) {
          if (!arg && cmd !== 'review' && cmd !== 'debug') { this.notice('warn', `Usage: /${cmd} <objective>`); return; }
          return this.submit(arg || (cmd === 'review' ? 'Review this project' : 'Find and fix bugs in this project'), cmd as Mode);
        }
        this.notice('warn', `Unknown command /${cmd}. Type /help.`);
    }
  }

  async quit(reason: string): Promise<void> {
    if (this.exiting) return;
    if (this.session?.running) this.session.cancel(reason);
    for (const a of this.approvals.splice(0)) a.resolve('no');
    for (const a of this.asks.splice(0)) a.resolve(null);
    this.exiting = true;
    if (this.tick) clearInterval(this.tick);
    if (this.statsTimer) clearInterval(this.statsTimer);
    if (this.renderTimer) clearTimeout(this.renderTimer);
    this.restoreTerminal();
    process.stdin.pause();
    if (this.session) {
      // wait briefly for the cancelled run to wind down so its state is saved
      const t0 = Date.now();
      while (this.session.running && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 50));
      await this.session.flush();
      if (!this.ranSomething && !this.session.init.resumeId) await this.ctx.mind.deleteSession(this.session.id).catch(() => undefined);
      else process.stdout.write(`Session ${this.session.id} saved. Resume with: nexus resume ${this.session.id}\n`);
    }
    this.exitResolve(0);
  }
}
