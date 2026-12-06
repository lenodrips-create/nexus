import { TEST_HOME, makeMind, makeRunner, mockProviders, testConfig, tmpDir } from './helpers';
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ROLES } from '../src/agents/roles';
import { isModelName, validateConfig, defaultConfig } from '../src/core/config';
import { NEXUS_ROOT } from '../src/core/paths';
import { detectCaps, Painter, stripAnsi, visibleWidth } from '../src/interface/ansi';
import { buildFrame, initialState, UIPicker } from '../src/interface/renderer';
import { compact, formatUsageReport } from '../src/interface/usage';
import { denyAllApprover, Session } from '../src/orchestrator/session';
import { ClaudeProvider } from '../src/providers/claude';
import { CodexProvider } from '../src/providers/codex';
import { knownModels } from '../src/providers/registry';
import type { ProviderStatus, StreamEvent } from '../src/providers/types';

const BIN = path.join(NEXUS_ROOT, 'bin', 'nexus');
function nexus(args: string[], home: string, env: Record<string, string> = {}) {
  const r = spawnSync(BIN, args, { cwd: tmpDir(), encoding: 'utf8', timeout: 120000, env: { ...process.env, NEXUS_HOME: home, NEXUS_ENABLE_MOCK: '1', NO_COLOR: '1', ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const freshHome = () => fs.mkdtempSync(path.join(TEST_HOME, 'usage-'));

test('claude parser reports the token counts from a real recorded session', () => {
  const lines = fs.readFileSync(path.join(NEXUS_ROOT, 'tests', 'fixtures', 'claude-stream.jsonl'), 'utf8').trim().split('\n');
  const p = new ClaudeProvider().parser();
  const tok = lines.flatMap((l) => p(l, 'stdout')).find((e) => e.type === 'tokens') as Extract<StreamEvent, { type: 'tokens' }>;
  assert.ok(tok, 'a tokens event is emitted');
  assert.equal(tok.input, 2 + 2070 + 649, 'input counts fresh, cache-write and cache-read tokens');
  assert.equal(tok.cached, 649);
  assert.equal(tok.output, 8);
  assert.equal(tok.costUsd, 0.0168578);
});

test('codex parser reports turn.completed usage', () => {
  const evs = new CodexProvider().parser()(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1200, cached_input_tokens: 1000, output_tokens: 34 } }), 'stdout');
  assert.deepEqual(evs[0], { type: 'tokens', input: 1200, cached: 1000, output: 34 });
  assert.equal(evs[1].type, 'final');
  assert.deepEqual(new CodexProvider().parser()(JSON.stringify({ type: 'turn.completed' }), 'stdout'), [{ type: 'final' }]);
});

test('model names: only names the CLIs can take as one argument are accepted', () => {
  for (const ok of ['opus', 'sonnet', 'gpt-5', 'llama3.2:latest', 'org/model@v1', 'claude-opus-5-5']) assert.ok(isModelName(ok), ok);
  for (const bad of ['', '-rf', '--dangerously-skip-permissions', 'two words', 'a;b', '$(x)', 'x'.repeat(101)]) assert.ok(!isModelName(bad), bad);
  const c: any = defaultConfig();
  c.agents.reviewer.model = '--yolo';
  c.providers.codex.models = ['ok-model', 'bad model'];
  const errs = validateConfig(c);
  assert.ok(errs.some((e) => e.startsWith('agents.reviewer.model')));
  assert.ok(errs.some((e) => e.startsWith('providers.codex.models')));
});

test('known models: installed, documented aliases and your own, without duplicates', () => {
  const cfg = testConfig((c) => { c.providers.claude.models = ['opus', 'claude-opus-5-5']; });
  assert.deepEqual(knownModels('claude', cfg), ['opus', 'sonnet', 'fable', 'claude-opus-5-5']);
  const ollama = { id: 'ollama', models: ['llama3.2:latest'] } as ProviderStatus;
  assert.deepEqual(knownModels('ollama', cfg, ollama), ['llama3.2:latest']);
  assert.deepEqual(knownModels('codex', cfg), [], 'nothing is invented for CLIs that document no names');
});

test('every turn is recorded with its model, and the report adds it up by model and role', async () => {
  const config = testConfig((c) => { c.providers.claude.enabled = false; });
  config.agents.tester = { enabled: true, provider: null, model: 'mock-b' };
  const runner = await makeRunner('rust', 3);
  const mind = await makeMind();
  try {
    const providers = await mockProviders(runner, config);
    const s = await Session.create({ config, runner, mind, providers, approver: denyAllApprover }, { mode: 'solo', projectDir: tmpDir(), soloAgent: 'tester' });
    assert.equal((await s.run('check it')).status, 'completed');
    const s2 = await Session.create({ config, runner, mind, providers, approver: denyAllApprover }, { mode: 'solo', projectDir: tmpDir(), soloAgent: 'developer' });
    await s2.run('build it');
    await s.flush();
    await s2.flush();
    assert.equal(s.turnUsage.length, 1);
    const row = s.turnUsage[0];
    assert.equal(row.role, 'tester');
    assert.equal(row.model, 'mock-b', 'the requested model is recorded');
    assert.ok(row.ok && row.input_tokens! > 0 && row.output_tokens! > 0 && row.duration_ms >= 0);
    assert.ok(row.prompt_chars > 0 && row.reply_chars > 0);

    const rep = await mind.usageReport({ names: { tester: 'QA Tester' } });
    assert.equal(rep.totals.turns, 2);
    assert.deepEqual(rep.by_model.map((m) => m.key).sort(), ['mock:mock', 'mock:mock-b']);
    assert.deepEqual(rep.by_role.map((r) => r.key).sort(), ['developer', 'tester']);
    assert.equal(rep.totals.tokens_known, 2);
    assert.ok(rep.findings.some((f) => f.startsWith('All 2 turns used mock')));

    const one = await mind.usageReport({ sessionId: s.id });
    assert.equal(one.totals.turns, 1);
    assert.match(s.usageSummary()[0], /^\| mock:mock-b \| 1 \| 0 \| \d+s \| [\d,]+ \|$/);

    // a turn stopped by a usage limit is counted as limited, and the limit notice is logged once
    process.env.MOCK_SCENARIO = 'limit';
    const s3 = await Session.create({ config, runner, mind, providers, approver: denyAllApprover }, { mode: 'solo', projectDir: tmpDir(), soloAgent: 'developer' });
    await s3.run('x');
    await s3.flush();
    delete process.env.MOCK_SCENARIO;
    const after = await mind.usageReport({});
    assert.equal(after.totals.limited, 1);
    assert.ok(after.limits.some((l) => l.status === 'limited'));
    assert.ok(after.findings.some((f) => /usage limit stopped 1 turn\./.test(f)));
  } finally { delete process.env.MOCK_SCENARIO; await mind.close(); await runner.close(); }
});

test('the usage report renders at any width and labels estimates', () => {
  const g = (key: string, turns: number, known: number, extra = {}) => ({
    key, turns, ok: turns - 1, failed: 1, limited: 0, duration_ms: turns * 4000, prompt_chars: 4000, reply_chars: 400,
    input_tokens: 3000, output_tokens: 200, cached_tokens: 100, tokens: 3200, tokens_known: known, estimated_tokens: known ? 0 : 1100,
    cost_usd: 0, cost_known: 0, share: 50, success_rate: 80, avg_seconds: 4, ...extra,
  });
  const rep = {
    days: 30, since: 0, totals: g('all', 4, 2, { estimated_tokens: 1100 }), by_model: [g('claude:opus', 2, 2), g('ollama:llama3.2', 2, 0)],
    by_provider: [], by_role: [g('reviewer', 2, 2), g('writer', 2, 0)], by_day: [g('2026-12-05', 2, 2), g('2026-12-06', 2, 0)],
    by_session: [], limits: [{ provider: 'claude', status: 'warning', message: 'Claude seven-day usage at 88%', utilization: 0.88, resets_at: null, created_at: 1_800_000_000 }],
    findings: ['A finding long enough that it has to wrap onto a second line when the terminal is narrow, without being cut off.'],
  };
  const caps = detectCaps({ TERM: 'xterm-256color', LANG: 'en_US.UTF-8' }, true, { name: 'default', color: 'auto', unicode: 'auto' });
  for (const W of [140, 100, 60, 40]) {
    const lines = formatUsageReport(rep as any, W, new Painter(caps), { roleTitle: (id) => (ROLES as any)[id]?.title ?? id });
    for (const l of lines) assert.ok(visibleWidth(stripAnsi(l)) <= W, `${W}: ${stripAnsi(l)}`);
    const text = lines.map(stripAnsi).join('\n');
    assert.match(text, /BY AI MODEL/);
    assert.match(text, /Technical Writer/);
    assert.match(text, /~1100/, 'estimated tokens are marked with ~');
    assert.match(text.replace(/\s+/g, ' '), /without being cut off\./, 'findings wrap instead of being truncated');
    assert.match(text, /LIMIT NOTICES/);
  }
  assert.equal(compact(999), '999');
  assert.equal(compact(12_345), '12.3k');
  assert.equal(compact(1_234_567), '1.23M');
});

test('nexus models and nexus roles model switch models and save them', () => {
  const home = freshHome();
  assert.equal(nexus(['models', 'set', 'mock', 'mock-a'], home).code, 0);
  assert.equal(nexus(['roles', 'model', 'reviewer', 'mock-b'], home).code, 0);
  assert.equal(nexus(['models', 'add', 'codex', 'my-model'], home).code, 0);
  const cfg = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  assert.equal(cfg.providers.mock.model, 'mock-a');
  assert.equal(cfg.agents.reviewer.model, 'mock-b');
  assert.deepEqual(cfg.providers.codex.models, ['my-model']);
  const list = nexus(['models'], home);
  assert.equal(list.code, 0, list.err);
  assert.match(list.out, /model now: mock-a/);
  assert.match(list.out, /own model: reviewer=mock-b/);
  assert.match(nexus(['models', 'set', 'mock', '--yolo'], home).err, /unknown option --yolo|not a valid model name/);
  assert.match(nexus(['models', 'set', 'mock', 'two words'], home).err, /not a valid model name/);
  assert.match(nexus(['models', 'set', 'skynet', 'x'], home).err, /unknown provider/);
  assert.match(nexus(['roles', 'model', 'reviewer', 'a;b'], home).err, /not a valid model name/);
  assert.equal(nexus(['models', 'remove', 'codex', 'my-model'], home).code, 0);
  assert.equal(nexus(['models', 'set', 'mock', 'default'], home).code, 0);
  const cfg2 = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  assert.equal(cfg2.providers.mock.model, null);
  assert.deepEqual(cfg2.providers.codex.models, []);
});

test('nexus usage: empty, after a run, as JSON, and reset', () => {
  const home = freshHome();
  assert.match(nexus(['usage'], home).out, /No AI turns recorded yet/);
  const run = nexus(['solo', 'hello', '--agent', 'writer', '--provider', 'mock', '--plain', '--yes'], home);
  assert.ok([0, 3].includes(run.code ?? -1), run.out + run.err);
  const rep = nexus(['usage'], home);
  assert.match(rep.out, /1 turns? {3}1 ok/);
  assert.match(rep.out, /Technical Writer/);
  const json = JSON.parse(nexus(['usage', '--json'], home).out);
  assert.equal(json.totals.turns, 1);
  assert.equal(json.by_role[0].key, 'writer');
  assert.match(fs.readFileSync(path.join(home, 'reports', fs.readdirSync(path.join(home, 'reports'))[0]), 'utf8'), /## Usage \(this session\)/);
  assert.match(nexus(['usage', '--days', 'x'], home).err, /--days must be a positive number/);
  assert.match(nexus(['usage', 'reset', '--yes'], home).out, /Deleted 1 usage records/);
  assert.match(nexus(['usage'], home).out, /No AI turns recorded yet/);
});

test('the role picker shows the typing box when you type a model', () => {
  const rows = (['architect', 'reviewer'] as const).map((id) => ({ id, title: ROLES[id].title, label: ROLES[id].label, color: [ROLES[id].color, ROLES[id].basic] as [number, number], brief: ROLES[id].brief, enabled: true, provider: null, model: null }));
  const st = initialState('1.0.0');
  const pk: UIPicker = { rows, cursor: 1, providers: ['claude'], models: { claude: ['opus', 'sonnet'] }, defaultProvider: 'claude', note: '', editing: 'claude-opus-5' };
  st.picker = pk;
  const caps = detectCaps({ NO_COLOR: '1', TERM: 'xterm', LANG: 'en_US.UTF-8' }, true, { name: 'default', color: 'auto', unicode: 'auto' });
  const text = buildFrame(st, 100, 30, new Painter(caps)).lines.map(stripAnsi).join('\n');
  assert.match(text, /Model for Reviewer: claude-opus-5/);
  assert.match(text, /type a model name · Enter use it · Esc cancel/);
  pk.editing = null;
  const text2 = buildFrame(st, 120, 30, new Painter(caps)).lines.map(stripAnsi).join('\n');
  assert.match(text2, /m next model · t type a model/);
});
