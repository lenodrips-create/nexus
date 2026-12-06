import './helpers';
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { detectCaps, Painter, sanitize, stripAnsi, truncate, visibleWidth, wrap } from '../src/interface/ansi';
import { editLine, parseKeys } from '../src/interface/keys';
import { buildFrame, initialState, UIState } from '../src/interface/renderer';
import { PlainUI, StreamFilter } from '../src/interface/plain';

const theme = { name: 'default' as const, color: 'auto' as const, unicode: 'auto' as const };

function sampleState(): UIState {
  const s = initialState('1.0.0');
  s.sessionName = 'demo';
  s.mode = 'team';
  s.phase = 'Working';
  s.providers = [{ id: 'claude', usable: true }, { id: 'codex', usable: false }];
  s.agents = [
    { id: 'architect', label: 'Architect', color: [33, 12], state: 'working', activity: 'Designing', modelKey: 'claude:default' },
    { id: 'developer', label: 'Developer', color: [32, 10], state: 'idle', activity: 'Idle', modelKey: 'claude:default' },
  ];
  for (let i = 0; i < 40; i++) {
    s.entries.push({ id: `e${i}`, kind: 'agent', agent: 'architect', label: 'Architect', color: [33, 12], text: `line ${i} with some wide text 漢字 and more words to wrap around the narrow terminal`, status: 'ok', time: Date.now() });
  }
  s.stats = { cpu_percent: 12.5, cpu_count: 8, mem_total: 16e9, mem_used: 8e9, mem_available: 8e9, load_avg: [1, 1, 1], processes: 300, tracked_rss: 1e8, tracked_cpu: 3, os: 'macOS', kernel: '24', arch: 'arm64' } as any;
  s.usage = 'claude: seven-day usage at 83%';
  return s;
}

test('capability detection honours NO_COLOR, TERM=dumb and non-TTY', () => {
  assert.equal(detectCaps({ NO_COLOR: '1', TERM: 'xterm-256color' }, true, theme).color, 0);
  assert.equal(detectCaps({ TERM: 'dumb' }, true, theme).color, 0);
  assert.equal(detectCaps({ TERM: 'xterm-256color' }, false, theme).color, 0);
  assert.equal(detectCaps({ TERM: 'xterm-256color', COLORTERM: 'truecolor' }, true, theme).color, 2);
  assert.equal(detectCaps({ TERM: 'xterm-256color', LANG: 'C' }, true, theme).unicode, false);
});

test('frames always fill exactly the terminal size, at any width', () => {
  for (const [w, h] of [[120, 40], [80, 24], [40, 12], [20, 10]]) {
    const p = new Painter(detectCaps({ TERM: 'xterm-256color', LANG: 'en_US.UTF-8' }, true, theme));
    const f = buildFrame(sampleState(), w, h, p);
    assert.equal(f.lines.length, h, `height at ${w}x${h}`);
    for (const l of f.lines) assert.ok(visibleWidth(stripAnsi(l)) <= w, `line too wide at ${w}: ${stripAnsi(l)}`);
  }
});

test('no-color frames contain no colour; dumb terminals and pipes get no escapes at all', () => {
  const st = sampleState();
  st.modal = { kind: 'approval', title: 'Write a.ts', lines: ['+x'], options: '[y] yes', scroll: 0 };
  const noColor = buildFrame(st, 80, 24, new Painter(detectCaps({ NO_COLOR: '1', TERM: 'xterm' }, true, theme)));
  for (const l of noColor.lines) assert.ok(!/\x1b\[(?!7m|0m)/.test(l), `only inverse highlight allowed: ${JSON.stringify(l)}`);
  for (const caps of [detectCaps({ TERM: 'dumb' }, true, theme), detectCaps({ TERM: 'xterm-256color' }, false, theme)]) {
    const f = buildFrame(st, 80, 24, new Painter(caps));
    for (const l of f.lines) assert.ok(!l.includes('\x1b'), JSON.stringify(l));
  }
});

test('frames show agents, provider status, usage notice and stats', () => {
  const p = new Painter(detectCaps({ NO_COLOR: '1' }, true, theme));
  const text = buildFrame(sampleState(), 140, 40, p).lines.join('\n');
  for (const s of ['Architect', 'Developer', 'claude', 'team', '83%']) assert.ok(text.includes(s), s);
});

test('approval modals render inside the frame', () => {
  const s = sampleState();
  s.modal = { kind: 'approval', title: 'Write src/a.ts', lines: ['+hello'], options: '[y] yes  [n] no', scroll: 0, risk: 'medium' };
  const p = new Painter(detectCaps({ NO_COLOR: '1' }, true, theme));
  const f = buildFrame(s, 80, 24, p);
  assert.equal(f.lines.length, 24);
  assert.ok(f.lines.join('\n').includes('Write src/a.ts'));
});

test('AI output cannot inject terminal control sequences', () => {
  const evil = 'ok\x1b]0;pwned\x07\x1b[2J\x1b[31mred\x1b[0m\x07done';
  const clean = sanitize(evil);
  assert.ok(!clean.includes('\x1b]'));
  assert.ok(!clean.includes('\x1b[2J'));
  assert.ok(!clean.includes('\x07'));
  assert.ok(clean.includes('ok') && clean.includes('done'));
});

test('width-aware truncate and wrap', () => {
  assert.equal(visibleWidth('漢字'), 4);
  assert.equal(visibleWidth(truncate('abcdefghij', 5)), 5);
  for (const l of wrap('word '.repeat(50), 17)) assert.ok(visibleWidth(l) <= 17);
});

test('key parsing: arrows, ctrl keys, bracketed paste', () => {
  const k = parseKeys('a\x1b[A\x03\x1b[200~pasted\ntext\x1b[201~\r');
  assert.deepEqual(k[0], { name: 'char', text: 'a' });
  assert.deepEqual(k[1], { name: 'up' });
  assert.deepEqual(k[2], { name: 'ctrl', key: 'c' });
  assert.deepEqual(k[3], { name: 'paste', text: 'pasted\ntext' });
  assert.deepEqual(k[4], { name: 'enter' });
});

test('line editing', () => {
  let st = { input: '', cursor: 0 };
  for (const c of 'helo') st = editLine(st.input, st.cursor, { name: 'char', text: c })!;
  st = editLine(st.input, st.cursor, { name: 'left' })!;
  st = editLine(st.input, st.cursor, { name: 'char', text: 'l' })!;
  assert.deepEqual(st, { input: 'hello', cursor: 4 });
  st = editLine(st.input, st.cursor, { name: 'ctrl', key: 'u' })!;
  assert.equal(st.input, 'o');
});

test('plain-mode stream filter hides control blocks and collapses file blocks, across chunk boundaries', () => {

  const text = 'Here is the plan.\nIt has two steps.\n````file:src/a.ts\nconst a = 1;\n```nested```\nexport {};\n````\nDone.\n```nexus\n{"status": "done"}\n```\n';
  for (const size of [1, 3, 7, 1000]) {
    const f = new StreamFilter();
    let out = '';
    for (let i = 0; i < text.length; i += size) out += f.push(text.slice(i, i + size));
    out += f.flush();
    assert.equal(out, 'Here is the plan.\nIt has two steps.\n  [proposed file src/a.ts: 3 lines]\nDone.\n', `chunk size ${size}`);
  }
  const g = new StreamFilter();
  assert.equal(g.push('partial words'), 'partial words');
  assert.equal(g.push(' more\n'), ' more\n');
});

test('plain mode shows one approval prompt at a time and holds other output meanwhile', async () => {
  const { PassThrough } = await import('node:stream');
  const out = new PassThrough();
  let printed = '';
  out.on('data', (d) => (printed += d));
  const tty = new PassThrough();
  const ui = new PlainUI(new Painter(detectCaps({ NO_COLOR: '1' }, false, theme)), out, false);
  (ui as any).tty = { input: new PassThrough(), output: tty };
  const events: string[] = [];
  let open = 0;
  (ui as any).prompt = async (q: string) => {
    open++;
    assert.equal(open, 1, 'two prompts were open at once');
    events.push(`open ${q.slice(0, 7)}`);
    const before = printed.length;
    (ui as any).write('agent output during prompt\n');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(printed.length, before, 'output leaked over an open prompt');
    open--;
    return 'y';
  };
  const req = { kind: 'file' as const, title: 'Write a', detail: '+a', risk: 'medium' as const, allowAlways: true };
  const answers = await Promise.all([ui.approve(req), ui.approve({ ...req, title: 'Write b' }), ui.ask('Which?', 'architect')]);
  assert.deepEqual(answers, ['yes', 'yes', 'y']);
  assert.equal(events.length, 3);
  assert.equal(printed.split('agent output during prompt').length - 1, 3, 'held output is printed afterwards');
});
