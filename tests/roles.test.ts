import { TEST_HOME, makeMind, makeRunner, mockProviders, ScriptedApprover, testConfig, tmpDir } from './helpers';
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ROLE_ORDER, ROLES, roleFromString, systemPrompt } from '../src/agents/roles';
import { DEFAULT_ROLES, defaultConfig, deepMerge, ROLE_IDS, validateConfig } from '../src/core/config';
import { NEXUS_ROOT } from '../src/core/paths';
import { assignable, rosterText } from '../src/orchestrator/modes';
import { assignAgents, denyAllApprover, Session } from '../src/orchestrator/session';
import { detectCaps, Painter, stripAnsi, visibleWidth } from '../src/interface/ansi';
import { buildFrame, initialState, UIAgent, UIPicker } from '../src/interface/renderer';
import type { ProviderStatus } from '../src/providers/types';

const BIN = path.join(NEXUS_ROOT, 'bin', 'nexus');
const status = (id: any, usable = true): ProviderStatus => ({
  id, name: id, installed: true, binary: '/bin/true', version: '1', auth: 'subscription', billing: 'subscription', usable, reason: 'test', verification: 'flags-verified', model: null,
});

function nexus(args: string[], env: Record<string, string> = {}, home = TEST_HOME) {
  const r = spawnSync(BIN, args, { cwd: tmpDir(), encoding: 'utf8', timeout: 120000, env: { ...process.env, NEXUS_HOME: home, NEXUS_ENABLE_MOCK: '1', NO_COLOR: '1', ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test('there are exactly 25 distinct, fully described roles', () => {
  assert.equal(ROLE_IDS.length, 25);
  assert.equal(new Set(ROLE_IDS).size, 25);
  assert.deepEqual([...ROLE_ORDER], [...ROLE_IDS]);
  const titles = new Set<string>();
  for (const id of ROLE_IDS) {
    const r = ROLES[id];
    assert.equal(r.id, id);
    assert.ok(r.title && r.label && r.verb && r.brief.startsWith('You '), id);
    assert.ok(r.responsibilities.length >= 3, id);
    assert.ok(r.color > 0 && r.basic >= 31 && r.basic <= 37, id);
    assert.ok(!titles.has(r.title), `duplicate title ${r.title}`);
    titles.add(r.title);
    assert.match(r.title, /^[A-Za-z ]+$/, 'titles stay plain letters so the system prompt can be parsed');
  }
});

test('only the original seven roles are on by default; the config accepts all 25', () => {
  const c = defaultConfig();
  assert.deepEqual(ROLE_IDS.filter((r) => c.agents[r].enabled), [...DEFAULT_ROLES]);
  assert.deepEqual(validateConfig(c), []);
  // an older config that only knows the first seven roles still loads and gains the new ones switched off
  const old = deepMerge(defaultConfig(), { agents: { developer: { provider: 'codex' } } });
  assert.equal(Object.keys(old.agents).length, 25);
  assert.equal(old.agents.frontend.enabled, false);
  assert.equal(old.agents.developer.provider, 'codex');
  const bad: any = defaultConfig();
  bad.agents.wizard = { enabled: true, provider: null, model: null };
  assert.ok(validateConfig(bad).some((e) => e.includes('agents.wizard')));
});

test('roles can be named by id, title or nickname', () => {
  const cases: Record<string, string> = {
    frontend: 'frontend', 'Frontend Developer': 'frontend', 'front end': 'frontend', qa: 'tester', 'QA Tester': 'tester', db: 'database',
    i18n: 'localization', a11y: 'accessibility', 'Technical Writer': 'writer', ml: 'ml', 'project manager': 'pm', dev: 'developer', 'UX': 'designer',
  };
  for (const [input, id] of Object.entries(cases)) assert.equal(roleFromString(input), id, input);
  assert.equal(roleFromString('wizard'), null);
  for (const id of ROLE_IDS) assert.equal(roleFromString(ROLES[id].title), id, ROLES[id].title);
});

test('the system prompt names the real teammates', () => {
  const p = systemPrompt(ROLES.frontend, 'Frontend Developer via mock', ['pm', 'frontend', 'tester']);
  assert.match(p, /You are the Frontend Developer agent/);
  assert.match(p, /Team member ids in this session: pm, frontend, tester\./);
});

test('assignAgents: any mix of roles, one provider and model per role, up to all 25', () => {
  const providers = [status('mock'), status('claude'), status('codex')];
  const all = testConfig((c) => { for (const r of ROLE_IDS) c.agents[r].enabled = true; c.defaultProvider = 'claude' as any; });
  const full = assignAgents(all, providers, {});
  assert.equal(full.agents.size, 25);
  assert.ok([...full.agents.values()].every((a) => a.team.length === 25));

  const cfg = testConfig((c) => {
    c.defaultProvider = 'claude' as any;
    c.agents.frontend = { enabled: true, provider: 'codex', model: 'gpt-x' };
    c.agents.tester = { enabled: true, provider: 'claude', model: null };
  });
  const r = assignAgents(cfg, providers, {});
  assert.equal(r.agents.size, 9);
  assert.equal(r.agents.get('frontend')!.modelKey, 'codex:gpt-x');
  assert.equal(r.agents.get('tester')!.modelKey, 'claude:default');
  assert.equal(r.agents.get('developer')!.modelKey, 'claude:default');
  assert.ok(![...r.agents.keys()].includes('writer'));
});

test('--agents turns on roles even when the config has them off; --agent-provider can set a model', () => {
  const providers = [status('claude'), status('codex')];
  const cfg = testConfig((c) => { c.defaultProvider = 'claude' as any; });
  const r = assignAgents(cfg, providers, { roles: ['pm', 'backend', 'database'], agentProviders: { database: 'codex' }, agentModels: { database: 'o-test' } });
  assert.deepEqual([...r.agents.keys()].sort(), ['backend', 'database', 'pm']);
  assert.equal(r.agents.get('database')!.modelKey, 'codex:o-test');
  assert.equal(r.agents.get('backend')!.modelKey, 'claude:default');
});

test('an unusable provider for one role falls back to the default with a notice', () => {
  const providers = [status('claude'), status('codex', false)];
  const cfg = testConfig((c) => { c.defaultProvider = 'claude' as any; c.agents.reviewer.provider = 'codex'; });
  const r = assignAgents(cfg, providers, {});
  assert.equal(r.agents.get('reviewer')!.modelKey, 'claude:default');
  assert.ok(r.notices.some((n) => n.includes('Reviewer') && n.includes('codex')));
});

async function env(patch?: Parameters<typeof testConfig>[0]) {
  const config = testConfig(patch);
  const runner = await makeRunner('rust', 3);
  const mind = await makeMind();
  const providers = await mockProviders(runner, config);
  return { config, runner, mind, providers, approver: denyAllApprover };
}

test('a role outside the original seven can do the work, and agents can be swapped live', async () => {
  const e = await env((c) => { for (const r of ROLE_IDS) c.agents[r].enabled = true; });
  try {
    const s = await Session.create(e, { mode: 'solo', projectDir: tmpDir(), soloAgent: 'frontend' });
    assert.equal(s.agents.size, 25);
    const out = await s.run('Style the page');
    assert.equal(out.status, 'completed', out.final);
    assert.ok(s.bus.history().some((m) => m.sender === 'frontend'), 'the frontend agent spoke');

    // swap the team while idle: keep Architect (same agent object) and add the Tester
    const keep = s.agents.get('architect')!;
    for (const r of ROLE_IDS) e.config.agents[r].enabled = r === 'architect' || r === 'tester' || r === 'pm';
    const notices = s.rebuildAgents(['pm', 'architect', 'tester']);
    assert.deepEqual([...s.agents.keys()].sort(), ['architect', 'pm', 'tester']);
    assert.equal(s.agents.get('architect'), keep, 'unchanged agents are kept');
    assert.deepEqual(s.agents.get('pm')!.team.sort(), ['architect', 'pm', 'tester']);
    assert.deepEqual(notices, []);
    assert.deepEqual(assignable(s).sort(), ['architect', 'tester']);
    assert.match(rosterText(s), /- tester: QA Tester\./);
    assert.ok(!rosterText(s).includes('frontend'));
    assert.throws(() => s.rebuildAgents([]), /no agents are enabled/);
    assert.equal(s.agents.size, 3, 'a failed change leaves the team untouched');
  } finally { await e.mind.close(); await e.runner.close(); }
});

test('roles cannot be changed in the middle of a run', async () => {
  process.env.MOCK_SCENARIO = 'slow';
  const e = await env();
  try {
    const s = await Session.create(e, { mode: 'solo', projectDir: tmpDir(), soloAgent: 'developer' });
    const run = s.run('slow');
    await new Promise((r) => setTimeout(r, 300));
    assert.throws(() => s.rebuildAgents(['developer']), /no run is in progress/);
    s.cancel('test');
    await run;
  } finally { delete process.env.MOCK_SCENARIO; await e.mind.close(); await e.runner.close(); }
});

test('when a role\'s agent is limited, any other available agent takes over (not only the original seven)', async () => {
  const e = await env((c) => { for (const r of ROLE_IDS) c.agents[r].enabled = r === 'frontend' || r === 'writer'; });
  try {
    const s = await Session.create(e, { mode: 'solo', projectDir: tmpDir(), soloAgent: 'frontend' });
    const notices: string[] = [];
    s.on('notice', (n) => notices.push(n.text));
    s.agents.get('frontend')!.setState('limited', 'limit');
    s.agents.get('frontend')!.limitedReason = 'usage limit';
    assert.equal(s.resolveAgent('frontend')!.id, 'writer');
    assert.ok(notices.some((n) => /Frontend Developer is unavailable.*Technical Writer takes over/.test(n)));
  } finally { await e.mind.close(); await e.runner.close(); }
});

test('nexus roles: list, on, off, set, only and reset', () => {
  const home = fs.mkdtempSync(path.join(TEST_HOME, 'roles-'));
  const list = nexus(['roles'], {}, home);
  assert.equal(list.code, 0, list.err);
  assert.match(list.out, /7 of 25 on/);
  assert.equal(list.out.split('\n').filter((l) => /^ [●○] \d+/.test(l)).length, 25);
  assert.equal(nexus(['roles', 'on', 'frontend', 'QA', 'db'], {}, home).code, 0);
  assert.match(nexus(['roles'], {}, home).out, /10 of 25 on/);
  const set = nexus(['roles', 'set', 'frontend', 'mock:model-a'], {}, home);
  assert.equal(set.code, 0, set.err);
  const cfg = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  assert.deepEqual(cfg.agents.frontend, { enabled: true, provider: 'mock', model: 'model-a' });
  assert.match(nexus(['roles'], {}, home).out, /frontend\s+Frontend Developer\s+ON\s+mock:model-a/);
  assert.equal(nexus(['roles', 'off', 'frontend'], {}, home).code, 0);
  assert.equal(nexus(['roles', 'only', 'frontend,tester'], {}, home).code, 0);
  assert.match(nexus(['roles'], {}, home).out, /3 of 25 on/, 'the Project Manager is added to coordinate');
  assert.equal(nexus(['roles', 'reset'], {}, home).code, 0);
  assert.match(nexus(['roles'], {}, home).out, /7 of 25 on/);
});

test('nexus roles rejects mistakes without changing anything', () => {
  const home = fs.mkdtempSync(path.join(TEST_HOME, 'roles-'));
  assert.match(nexus(['roles', 'on', 'wizard'], {}, home).err, /unknown role "wizard"/);
  assert.match(nexus(['roles', 'set', 'frontend', 'skynet'], {}, home).err, /unknown provider "skynet"/);
  assert.match(nexus(['roles', 'set', 'frontend'], {}, home).err, /usage/);
  const everything = ROLE_IDS.filter((r) => DEFAULT_ROLES.includes(r));
  assert.match(nexus(['roles', 'off', ...everything], {}, home).err, /at least one role must stay on/);
  assert.equal(fs.existsSync(path.join(home, 'config.json')), false);
});

test('end to end: a team of chosen roles runs from the command line', () => {
  const r = nexus(['team', 'Make a greeting file', '--provider', 'mock', '--agents', 'frontend,tester', '--plain', '--yes']);
  assert.ok([0, 3].includes(r.code ?? -1), `${r.code}\n${r.out}\n${r.err}`);
  const header = r.out.split('\n').find((l) => l.includes('Frontend Developer=')) ?? '';
  assert.match(header, /QA Tester=mock/);
  assert.match(header, /Project Manager=mock/, 'the PM is added to coordinate');
  assert.ok(!header.includes('Architect='), header);
});

function agentsOf(n: number): UIAgent[] {
  return ROLE_IDS.slice(0, n).map((id, i) => ({ id, label: ROLES[id].label, color: [ROLES[id].color, ROLES[id].basic], state: i === 3 ? 'working' : 'idle', activity: i === 3 ? 'Working' : 'Idle', modelKey: 'mock:default' }));
}
const caps = detectCaps({ NO_COLOR: '1', TERM: 'xterm', LANG: 'en_US.UTF-8' }, true, { name: 'default', color: 'auto', unicode: 'auto' });

test('25 agents fit the screen at any size; busy ones stay visible, the rest fold into "+N more"', () => {
  for (const [w, h] of [[140, 45], [120, 40], [80, 24], [50, 16], [30, 12]]) {
    const st = initialState('1.0.0');
    st.agents = agentsOf(25);
    st.rolesOn = 25;
    st.rolesTotal = 25;
    const f = buildFrame(st, w, h, new Painter(caps));
    assert.equal(f.lines.length, h, `${w}x${h}`);
    for (const l of f.lines) assert.ok(visibleWidth(stripAnsi(l)) <= w, `${w}x${h}: ${stripAnsi(l)}`);
    const text = f.lines.map(stripAnsi).join('\n');
    assert.match(text, /DEBUGGER/, 'the working agent is always shown');
    const shown = ROLE_IDS.filter((id) => text.includes(ROLES[id].label)).length;
    if (shown < 25) assert.match(text, /\+\d+ more agents/, `${w}x${h}: ${shown} shown, the rest must be folded`);
    if (w === 80 && h === 24) assert.ok(shown < 25, 'a standard terminal folds some agents');
  }
  const st = initialState('1.0.0');
  st.agents = agentsOf(7);
  st.rolesOn = 7;
  st.rolesTotal = 25;
  const text = buildFrame(st, 120, 40, new Painter(caps)).lines.map(stripAnsi).join('\n');
  assert.match(text, /Ctrl-R pick roles \(7\/25 on\)/);
  assert.ok(!text.includes('more agents'));
});

test('the role picker lists all roles, keeps the cursor in view and never overflows', () => {
  const rows = ROLE_IDS.map((id, i) => ({
    id, title: ROLES[id].title, label: ROLES[id].label, color: [ROLES[id].color, ROLES[id].basic] as [number, number], brief: ROLES[id].brief,
    enabled: i < 6 || id === 'database', provider: id === 'database' ? 'codex' : null, model: id === 'database' ? 'gpt-x' : null,
  }));
  for (const [w, h, cursor] of [[120, 40, 0], [120, 40, 24], [80, 24, 12], [40, 14, 20]]) {
    const picker: UIPicker = { rows, cursor, providers: ['claude', 'codex'], models: {}, defaultProvider: 'claude', note: '' };
    const st = initialState('1.0.0');
    st.agents = agentsOf(7);
    st.picker = picker;
    const f = buildFrame(st, w, h, new Painter(caps));
    assert.equal(f.lines.length, h);
    for (const l of f.lines) assert.ok(visibleWidth(stripAnsi(l)) <= w, `${w}x${h}`);
    const text = f.lines.map(stripAnsi).join('\n');
    assert.match(text, /PICK YOUR TEAM · 7 of 25 roles on/);
    assert.ok(text.includes(ROLES[ROLE_IDS[cursor]].title), `cursor row ${cursor} is visible at ${w}x${h}`);
    assert.match(text, /\[[x ]\]/);
    assert.equal(f.cursor, null);
  }
  const st = initialState('1.0.0');
  st.picker = { rows, cursor: 8, providers: ['claude', 'codex'], models: {}, defaultProvider: 'claude', note: '' };
  const text = buildFrame(st, 140, 40, new Painter(caps)).lines.map(stripAnsi).join('\n');
  assert.match(text, /Database Engineer\s+codex:gpt-x/);
  assert.match(text, /Architect\s+default \(claude\)/);
  assert.match(text, /2 different AI settings among the roles that are on/);
});

test('secrets and docs: every role is listed in the documentation', () => {
  const doc = fs.readFileSync(path.join(NEXUS_ROOT, 'docs', 'ROLES.md'), 'utf8');
  for (const id of ROLE_IDS) assert.ok(doc.includes(`\`${id}\``), `docs/ROLES.md mentions ${id}`);
});
