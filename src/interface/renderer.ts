import type { AgentState } from '../agents/agent';
import type { Task } from '../orchestrator/tasks';
import type { SysStats } from '../core/runner';
import { formatBytes, formatDuration, padEnd, Painter, sanitize, stripAnsi, truncate, visibleWidth, wrap } from './ansi';

export interface UIEntry {
  id: string;
  kind: 'agent' | 'user' | 'notice' | 'command' | 'final' | 'system';
  agent?: string;
  label?: string;
  color?: [number, number];
  title?: string;
  model?: string;
  text: string;
  status: 'streaming' | 'ok' | 'error' | 'info';
  level?: 'info' | 'warn' | 'error' | 'success';
  summary?: string;
  time: number;
}

export interface UIAgent {
  id: string;
  label: string;
  color: [number, number];
  state: AgentState;
  activity: string;
  modelKey: string;
}

export interface UIModal {
  kind: 'approval' | 'info';
  title: string;
  lines: string[];
  options: string;
  scroll: number;
  risk?: 'low' | 'medium' | 'high';
}

export interface PickerRow {
  id: string;
  title: string;
  label: string;
  color: [number, number];
  brief: string;
  enabled: boolean;
  provider: string | null; // null = the default provider
  model: string | null;
}

/** The "pick your team" screen: every role with an on/off switch and its own AI. */
export interface UIPicker {
  rows: PickerRow[];
  cursor: number;
  providers: string[]; // providers that can be chosen (ready to use)
  models: Record<string, string[]>; // known models per provider
  defaultProvider: string;
  note: string;
  /** While typing a model name for the selected role: the text so far; otherwise null. */
  editing?: string | null;
}

export interface UIState {
  version: string;
  sessionName: string;
  sessionId: string;
  mode: string;
  phase: string;
  startedAt: number;
  providers: { id: string; usable: boolean }[];
  agents: UIAgent[];
  entries: UIEntry[];
  tasks: Task[];
  scroll: number;
  showTasks: boolean;
  taskCursor: number;
  expanded: Set<string>;
  focus: 'input' | 'tasks';
  input: string;
  cursor: number;
  prompt: string;
  stats: SysStats | null;
  usage: string | null;
  busy: boolean;
  frame: number;
  modal: UIModal | null;
  diversity: string;
  turns: string;
  picker: UIPicker | null;
  rolesOn: number;
  rolesTotal: number;
}

export function initialState(version: string): UIState {
  return {
    version, sessionName: '-', sessionId: '', mode: '-', phase: 'Idle', startedAt: Date.now(), providers: [], agents: [],
    entries: [], tasks: [], scroll: 0, showTasks: false, taskCursor: 0, expanded: new Set(), focus: 'input', input: '',
    cursor: 0, prompt: 'nexus > ', stats: null, usage: null, busy: false, frame: 0, modal: null, diversity: '', turns: '', picker: null, rolesOn: 0, rolesTotal: 0,
  };
}

const STATE_LABEL: Record<AgentState, string> = {
  idle: 'Idle', queued: 'Queued', working: 'Working', waiting: 'Waiting', stalled: 'Stalled', limited: 'Limited',
  error: 'Error', done: 'Done', disabled: 'Disabled',
};

/** Hide machine blocks in finished agent replies; they are summarised instead. */
export function displayText(e: UIEntry): string {
  let t = sanitize(e.text);
  if (e.kind === 'agent' && e.status !== 'streaming') {
    t = t.replace(/(`{3,})[ \t]*file:[ \t]*([^\n`]+)\n([\s\S]*?)\n\1[ \t]*(?=\n|$)/g, (_m, _f, p: string, body: string) => `▸ proposed file ${p.trim()} (${body.split('\n').length} lines)`);
    t = t.replace(/(`{3,})[ \t]*nexus[ \t]*\n[\s\S]*?\n\1[ \t]*(\n|$)/g, '');
  }
  return t.replace(/\n{3,}/g, '\n\n').trimEnd();
}

const wrapCache = new Map<string, { key: string; lines: string[] }>();

function entryLines(e: UIEntry, width: number, p: Painter, frame: number): string[] {
  const g = p.g;
  const body = width - 2;
  const head: string[] = [];
  const time = new Date(e.time).toTimeString().slice(0, 8);
  const color = (s: string) => (e.color ? p.fg(e.color[0], e.color[1], s) : p.accent(s));
  switch (e.kind) {
    case 'user':
      head.push(` ${p.bold(p.cyan('[You]'))} ${p.gray(time)}`);
      break;
    case 'notice': {
      const icon = e.level === 'error' ? p.red(g.fail) : e.level === 'warn' ? p.yellow('!') : e.level === 'success' ? p.green(g.ok) : p.gray('·');
      const lines = wrap(sanitize(e.text), body - 2);
      return lines.map((l, i) => ` ${i === 0 ? icon : ' '} ${e.level === 'error' ? p.red(l) : e.level === 'warn' ? p.yellow(l) : p.gray(l)}`);
    }
    case 'system':
      return wrap(sanitize(e.text), body).map((l) => ` ${p.gray(l)}`);
    default: {
      const spin = e.status === 'streaming' ? ` ${p.accent(g.spinner[frame % g.spinner.length])}` : e.status === 'error' ? ` ${p.red(g.fail)}` : ` ${p.green(g.ok)}`;
      const name = e.kind === 'command' ? p.bold(p.gray('[shell]')) : p.bold(color(`[${e.label ?? e.agent}]`));
      const title = e.title ? ` ${e.kind === 'command' ? p.bold(e.title) : e.title}` : '';
      const model = e.model && e.kind !== 'command' ? p.gray(` ${g.vbar} ${e.model}`) : '';
      head.push(truncate(` ${name}${title}${model}${spin} ${p.gray(time)}`, width));
    }
  }
  const key = `${e.text.length}:${e.status}:${body}`;
  let lines: string[];
  const cached = wrapCache.get(e.id);
  if (cached && cached.key === key) lines = cached.lines;
  else {
    const txt = displayText(e);
    const cmdTail = e.kind === 'command' ? txt.split('\n').slice(-12).join('\n') : txt;
    lines = wrap(cmdTail, body);
    if (wrapCache.size > 2000) wrapCache.clear();
    wrapCache.set(e.id, { key, lines });
  }
  const styled = lines.map((l) => {
    if (e.kind === 'command') return `  ${p.gray(l)}`;
    if (l.startsWith('▸ proposed file')) return `  ${p.cyan(l)}`;
    return `  ${l}`;
  });
  if (e.summary && e.status !== 'streaming') styled.push(`  ${p.gray(`${g.arrow} ${sanitize(e.summary)}`)}`);
  return [...head, ...styled, ''];
}

function agentCell(a: UIAgent, w: number, p: Painter, frame: number): string {
  const g = p.g;
  const label = p.bold(p.fg(a.color[0], a.color[1], padEnd(a.label, 14)));
  let icon = ' ';
  let act = a.activity || STATE_LABEL[a.state];
  if (a.state === 'working' || a.state === 'queued') icon = p.accent(g.spinner[frame % g.spinner.length]);
  else if (a.state === 'limited' || a.state === 'error') { icon = p.red(g.fail); act = p.red(act); }
  else if (a.state === 'stalled') { icon = p.yellow('!'); act = p.yellow(act); }
  else act = p.gray(act);
  return padEnd(` ${label} ${icon} ${act}`, w);
}

function taskLines(s: UIState, width: number, maxLines: number, p: Painter): string[] {
  const g = p.g;
  const out: string[] = [];
  const icon = (t: Task) => ({
    completed: p.green(g.ok), failed: p.red(g.fail), running: p.accent(g.spinner[s.frame % g.spinner.length]),
    pending: p.gray(g.hollow), queued: p.gray(g.hollow), cancelled: p.yellow('-'), skipped: p.gray('-'),
  } as Record<string, string>)[t.status];
  s.tasks.forEach((t, i) => {
    const sel = s.focus === 'tasks' && i === s.taskCursor;
    const exp = s.expanded.has(t.id);
    const line = ` ${exp ? g.less : g.more} ${icon(t)} ${padEnd(t.id, 10)} ${padEnd(t.assignee.toUpperCase(), 10)} ${t.title}${t.error ? p.red(` (${t.error})`) : ''}`;
    out.push(sel ? p.inverse(padEnd(truncate(line, width), width)) : truncate(line, width));
    if (exp) {
      if (t.description) for (const l of wrap(sanitize(t.description), width - 6).slice(0, 6)) out.push(`     ${p.gray(l)}`);
      for (const l of (t.detail ?? []).slice(-8)) out.push(truncate(`     ${p.gray(`${g.vbar} ${sanitize(l)}`)}`, width));
      if (t.result) for (const l of wrap(`result: ${sanitize(t.result)}`, width - 6).slice(0, 4)) out.push(`     ${l}`);
    }
  });
  if (!out.length) out.push(p.gray(' No tasks yet.'));
  if (out.length <= maxLines) return out;
  // keep the cursor visible
  const cursorLine = Math.max(0, out.findIndex((l) => l.includes('\x1b[7m')));
  const start = Math.min(Math.max(0, cursorLine - Math.floor(maxLines / 2)), out.length - maxLines);
  return out.slice(start, start + maxLines);
}

export interface Frame {
  lines: string[];
  cursor: { row: number; col: number } | null;
  totalConversationLines: number;
}

export function buildFrame(s: UIState, width: number, height: number, p: Painter): Frame {
  const g = p.g;
  const W = Math.max(20, width);
  const H = Math.max(10, height);
  const rule = p.gray(g.rule.repeat(W));
  const lines: string[] = [];

  // header
  const left = ` ${p.bold(p.accent('NEXUS AI'))}`;
  const hints = s.rolesTotal ? [`Ctrl-R pick roles (${s.rolesOn}/${s.rolesTotal} on)  `, `Ctrl-R roles ${s.rolesOn}/${s.rolesTotal}  `, ''] : [''];
  const room = W - visibleWidth(left) - 2 - `v${s.version} `.length;
  const right = p.gray(`${hints.find((h) => h.length <= room) ?? ''}v${s.version} `);
  lines.push(left + ' '.repeat(Math.max(1, W - visibleWidth(left) - visibleWidth(right))) + right);
  lines.push(rule);
  const connected = s.providers.filter((x) => x.usable);
  const info1 = ` SESSION ${p.bold(s.sessionName)}  ${p.gray(g.vbar)}  MODE ${p.bold(s.mode)}  ${p.gray(g.vbar)}  ${s.busy ? p.accent(s.phase) : p.gray(s.phase)}  ${p.gray(g.vbar)}  ${formatDuration(Date.now() - s.startedAt)}${s.turns ? `  ${p.gray(g.vbar)}  turns ${s.turns}` : ''}`;
  lines.push(truncate(info1, W));
  const st = s.stats;
  const sys = st ? `CPU ${Math.round(st.cpu_percent)}%  MEM ${formatBytes(st.mem_used)}/${formatBytes(st.mem_total)}  nexus ${formatBytes(st.tracked_rss)}` : 'stats unavailable';
  const prov = ` PROVIDERS ${connected.length} connected${connected.length ? ` (${connected.map((c) => c.id).join(', ')})` : ''}  ${p.gray(g.vbar)}  ${p.gray(sys)}${s.usage ? `  ${p.gray(g.vbar)}  ${p.yellow(s.usage)}` : ''}`;
  lines.push(truncate(prov, W));
  lines.push('');

  // agents grid (up to 25 agents: more columns, and idle ones fold into a "+N more" line)
  const compact = H < 26;
  let cols = compact ? Math.max(1, Math.floor(W / 34)) : W >= 100 ? 2 : 1;
  if (s.agents.length > cols * 4) cols = Math.max(cols, Math.min(4, Math.floor(W / 32)));
  const cellW = Math.floor(W / cols);
  const maxRows = compact ? 3 : Math.max(3, Math.min(8, Math.floor(H / 5)));
  let visible = s.agents;
  let hidden = 0;
  if (s.agents.length > cols * maxRows) {
    const room = cols * maxRows;
    const active = s.agents.filter((a) => !['idle', 'done', 'disabled'].includes(a.state));
    const rest = s.agents.filter((a) => !active.includes(a));
    const keep = new Set([...active, ...rest].slice(0, room));
    visible = s.agents.filter((a) => keep.has(a));
    hidden = s.agents.length - visible.length;
  }
  for (let i = 0; i < visible.length; i += cols) {
    lines.push(visible.slice(i, i + cols).map((a) => agentCell(a, cellW, p, s.frame)).join(''));
  }
  if (hidden) lines.push(truncate(p.gray(` +${hidden} more agents (Ctrl-R shows the whole team)`), W));
  if (s.diversity && !compact) lines.push(truncate(p.gray(` ${s.diversity}`), W));
  lines.push(rule);

  // bottom area: tasks panel, rule, input, status bar
  const bottom: string[] = [];
  if (s.showTasks) {
    bottom.push(truncate(` ${p.bold('TASKS')} ${p.gray(`(${s.tasks.filter((t) => t.status === 'completed').length}/${s.tasks.length} done) — Tab to focus, ↑↓ select, Enter expand`)}`, W));
    bottom.push(...taskLines(s, W, Math.max(3, Math.min(12, Math.floor(H / 3))), p));
    bottom.push(rule);
  }
  const promptStr = p.bold(p.accent(s.prompt));
  const inputAvail = W - visibleWidth(s.prompt) - 2;
  let shown = s.input;
  let cur = s.cursor;
  if (visibleWidth(shown) > inputAvail) {
    const start = Math.max(0, s.cursor - inputAvail + 1);
    shown = shown.slice(start, start + inputAvail);
    cur = s.cursor - start;
  }
  bottom.push(` ${promptStr}${shown}`);
  const keys = s.picker
    ? (s.picker.editing != null ? 'type a model name · Enter use it · Esc cancel · Backspace delete' : '↑↓ move · Space on/off · ←/→ choose AI · m next model · t type a model · r defaults · Enter save · Esc cancel')
    : s.modal
    ? 'y approve · n decline · a always (session) · ↑↓ PgUp/PgDn scroll'
    : s.busy ? 'Ctrl-C cancel run · PgUp/PgDn scroll · Tab tasks · Ctrl-D quit' : 'Enter run · ! models · % usage · Ctrl-R roles · /help · PgUp/PgDn scroll · Tab tasks · Ctrl-D quit';
  bottom.push(truncate(p.gray(` ${keys}`), W));

  const convH = Math.max(1, H - lines.length - bottom.length);
  let conv: string[];
  let total = 0;
  if (s.picker) {
    conv = pickerLines(s.picker, W, convH, p);
  } else if (s.modal) {
    conv = modalLines(s.modal, W, convH, p);
  } else {
    const all: string[] = [];
    for (const e of s.entries) all.push(...entryLines(e, W, p, s.frame));
    total = all.length;
    const maxScroll = Math.max(0, all.length - convH);
    const scroll = Math.min(s.scroll, maxScroll);
    const end = all.length - scroll;
    conv = all.slice(Math.max(0, end - convH), end).map((l) => truncate(l, W));
    if (scroll > 0 && conv.length) conv[conv.length - 1] = p.inverse(padEnd(` ${g.less} ${scroll} more lines below — PgDn/End to return `, W));
    while (conv.length < convH) conv.unshift('');
  }
  lines.push(...conv, ...bottom);
  const inputRow = lines.length - 2;
  const cursor = s.modal || s.picker ? null : { row: inputRow, col: 1 + visibleWidth(s.prompt) + visibleWidth(shown.slice(0, cur)) };
  return { lines: lines.slice(0, H), cursor, totalConversationLines: total };
}

function pickerLines(pk: UIPicker, W: number, H: number, p: Painter): string[] {
  const g = p.g;
  const on = pk.rows.filter((r) => r.enabled);
  const head = [
    p.inverse(padEnd(` PICK YOUR TEAM · ${on.length} of ${pk.rows.length} roles on `, W)),
    truncate(p.gray(' Each role is one agent. Give each its own AI, or leave it on the default.'), W),
    p.gray(g.thin.repeat(W)),
  ];
  const ai = (r: PickerRow) => (r.provider ? `${r.provider}${r.model ? `:${r.model}` : ''}` : r.model ? `${pk.defaultProvider}:${r.model}` : `default (${pk.defaultProvider})`);
  const kinds = new Set(on.map((r) => `${r.provider ?? pk.defaultProvider}:${r.model ?? ''}`));
  const foot = [
    p.gray(g.thin.repeat(W)),
    pk.editing != null
      ? truncate(` ${p.bold(`Model for ${pk.rows[pk.cursor].title}:`)} ${pk.editing}${p.inverse(' ')}  ${p.gray(`(${pk.rows[pk.cursor].provider ?? pk.defaultProvider}; leave empty for its default)`)}`, W)
      : truncate(` ${on.length ? `${kinds.size} different AI setting${kinds.size === 1 ? '' : 's'} among the roles that are on${kinds.size === 1 ? ' — they all share one underlying model' : ''}` : p.red('Turn on at least one role')}${pk.note ? `  ${g.vbar}  ${pk.note}` : ''}`, W),
  ];
  const avail = Math.max(1, H - head.length - foot.length);
  const start = Math.min(Math.max(0, pk.cursor - Math.floor(avail / 2)), Math.max(0, pk.rows.length - avail));
  const body = pk.rows.slice(start, start + avail).map((r, i) => {
    const idx = start + i;
    const sel = idx === pk.cursor;
    const box = r.enabled ? p.green('[x]') : p.gray('[ ]');
    const title = p.bold(p.fg(r.color[0], r.color[1], padEnd(r.title, 25)));
    const ais = padEnd(r.enabled ? ai(r) : p.gray(ai(r)), 26);
    const line = ` ${sel ? g.more : ' '} ${box} ${padEnd(String(idx + 1), 3)}${title}${ais}${W >= 100 ? p.gray(r.brief.replace(/^You /, '')) : ''}`;
    return sel ? p.inverse(padEnd(truncate(stripAnsi(line), W), W)) : truncate(line, W);
  });
  while (body.length < avail) body.push('');
  return [...head, ...body, ...foot];
}

function modalLines(m: UIModal, W: number, H: number, p: Painter): string[] {
  const g = p.g;
  const riskColor = m.risk === 'high' ? p.red.bind(p) : m.risk === 'medium' ? p.yellow.bind(p) : p.green.bind(p);
  const head = [
    p.inverse(padEnd(` ${m.kind === 'approval' ? 'APPROVAL REQUIRED' : 'INFO'}${m.risk ? ` · risk: ${m.risk}` : ''} `, W)),
    ...wrap(sanitize(m.title), W - 2).map((l) => ` ${p.bold(riskColor(l))}`),
    p.gray(g.thin.repeat(W)),
  ];
  const foot = [p.gray(g.thin.repeat(W)), ` ${p.bold(m.options)}`];
  const avail = Math.max(1, H - head.length - foot.length);
  const body = m.lines.flatMap((l) => {
    const t = sanitize(l);
    const color = t.startsWith('+') && !t.startsWith('+++') ? p.green.bind(p) : t.startsWith('-') && !t.startsWith('---') ? p.red.bind(p) : t.startsWith('@@') ? p.cyan.bind(p) : (x: string) => x;
    return wrap(t, W - 2).map((x) => ` ${color(x)}`);
  });
  const start = Math.min(m.scroll, Math.max(0, body.length - avail));
  const view = body.slice(start, start + avail);
  if (body.length > avail) view[view.length - 1] = p.gray(` ${g.ell} lines ${start + 1}-${start + avail} of ${body.length} (↑↓ to scroll)`);
  while (view.length < avail) view.push('');
  return [...head, ...view, ...foot];
}
