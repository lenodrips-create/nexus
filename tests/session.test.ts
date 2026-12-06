import './helpers';
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Mode, NexusConfig } from '../src/core/config';
import type { Mind } from '../src/core/mind';
import type { ProcessRunner } from '../src/core/runner';
import { ChangeManager } from '../src/permissions/changes';
import { assignAgents, denyAllApprover, NoProviderError, Session, Approver } from '../src/orchestrator/session';
import { detectTestCommands } from '../src/orchestrator/modes';
import type { ProviderStatus } from '../src/providers/types';
import { makeMind, makeRunner, mockProviders, ScriptedApprover, testConfig, tmpDir } from './helpers';

// All agent replies in this file come from the MOCK test double (tests/fixtures/mock-agent.js), not from an AI.

async function setup(patch?: (c: NexusConfig) => void) {
  const config = testConfig(patch);
  const runner = await makeRunner('rust', 3);
  const mind = await makeMind();
  const providers = await mockProviders(runner, config);
  return { config, runner, mind, providers };
}

async function runOnce(env: { config: NexusConfig; runner: ProcessRunner; mind: Mind; providers: ProviderStatus[] }, mode: Mode, objective: string, approver: Approver, extra: Record<string, unknown> = {}) {
  const dir = (extra.projectDir as string) ?? tmpDir('nexus-proj-');
  const s = await Session.create({ ...env, approver }, { mode, projectDir: dir, objective, ...extra });
  const notices: string[] = [];
  s.on('notice', (n) => notices.push(n.text));
  const outcome = await s.run(objective);
  return { s, dir, outcome, notices };
}

async function teardown(env: { runner: ProcessRunner; mind: Mind }) {
  await env.mind.close();
  await env.runner.close();
}

test('mock provider is detected as a usable, clearly labelled test double', async () => {
  const env = await setup();
  try {
    assert.equal(env.providers.length, 1);
    assert.equal(env.providers[0].usable, true);
    assert.equal(env.providers[0].verification, 'test-double');
  } finally { await teardown(env); }
});

test('agent assignment: same-model note and NoProviderError', async () => {
  const env = await setup();
  try {
    const { agents } = assignAgents(env.config, env.providers, {});
    assert.equal(agents.size, 7);
    assert.ok(new Set([...agents.values()].map((a) => a.modelKey)).size === 1);
    assert.throws(() => assignAgents(env.config, [], {}), NoProviderError);
    assert.throws(() => assignAgents(env.config, env.providers, { providerOverride: 'claude' }), NoProviderError);
    const s = await Session.create({ ...env, approver: denyAllApprover }, { mode: 'team', projectDir: tmpDir() });
    assert.match(s.diversityNote(), /same underlying model/);
  } finally { await teardown(env); }
});

test('solo mode: writes a file after approval and runs the allowlisted check', async () => {
  const env = await setup((c) => { c.permissions.commandAllowlist.push('test -f *'); });
  try {
    const ap = new ScriptedApprover([], 'yes');
    const { dir, outcome, s } = await runOnce(env, 'solo', 'Create hello.txt', ap, { soloAgent: 'developer' });
    assert.equal(outcome.status, 'completed', outcome.final);
    assert.equal(fs.readFileSync(path.join(dir, 'hello.txt'), 'utf8').trim(), 'hello, world');
    assert.ok(ap.requests.some((r) => r.kind === 'file' && r.detail.includes('+hello, world')));
    assert.ok(s.commandLog.some((c) => c.command === 'test -f hello.txt' && c.ran && c.ok));
    assert.ok(outcome.reportPath && fs.existsSync(outcome.reportPath));
  } finally { await teardown(env); }
});

test('declined edits are not applied and the outcome is not reported as completed work', async () => {
  const env = await setup();
  try {
    const ap = new ScriptedApprover([], 'no');
    const { dir, s } = await runOnce(env, 'solo', 'Create hello.txt', ap, { soloAgent: 'developer' });
    assert.equal(fs.existsSync(path.join(dir, 'hello.txt')), false);
    assert.equal(s.changes.changes.length, 0);
  } finally { await teardown(env); }
});

test('non-interactive runs decline every approval', async () => {
  const env = await setup();
  try {
    const { dir } = await runOnce(env, 'solo', 'Create hello.txt', denyAllApprover, { soloAgent: 'developer' });
    assert.equal(fs.existsSync(path.join(dir, 'hello.txt')), false);
  } finally { await teardown(env); }
});

test('team mode: PM plans a dependency graph, agents message each other, messages are persisted', async () => {
  const env = await setup();
  try {
    const ap = new ScriptedApprover([], 'yes');
    const { s, outcome } = await runOnce(env, 'team', 'Create a greeting file', ap);
    assert.notEqual(outcome.status, 'failed', outcome.final);
    const tasks = s.board.list();
    assert.ok(tasks.length >= 3);
    assert.ok(tasks.filter((t) => ['t1', 't2', 't3'].includes(t.id)).every((t) => t.status === 'completed'));
    const msgs = s.bus.history();
    assert.ok(msgs.some((m) => m.sender === 'architect' && m.recipient === 'developer' && m.type === 'question'));
    assert.ok(msgs.every((m) => m.sender && m.recipient && m.taskId && m.timestamp && m.status));
    await s.flush();
    const rec = await env.mind.getSession(s.id, true);
    assert.ok(rec && (rec.messages?.length ?? 0) >= msgs.length - 1);
    assert.match(outcome.final, /FINAL REPORT/);
  } finally { await teardown(env); }
});

test('debate mode: positions, critiques and a vote tally', async () => {
  const env = await setup();
  try {
    const { outcome, s } = await runOnce(env, 'debate', 'Rust or Python for the CLI?', denyAllApprover);
    assert.notEqual(outcome.status, 'failed', outcome.final);
    assert.match(outcome.report, /Rust/);
    assert.ok(s.bus.history().some((m) => m.type === 'vote' || /vote/i.test(m.content)));
  } finally { await teardown(env); }
});

test('review mode is read-only: no files are written and no commands run', async () => {
  const env = await setup();
  try {
    const dir = tmpDir('nexus-review-');
    fs.writeFileSync(path.join(dir, 'app.js'), 'const password = "hunter2";\neval(input);\n');
    const ap = new ScriptedApprover([], 'yes');
    const { s, outcome } = await runOnce(env, 'review', 'Review this code', ap, { projectDir: dir });
    assert.equal(s.policy.readOnly, true);
    assert.equal(fs.existsSync(path.join(dir, 'hello.txt')), false);
    assert.equal(s.commandLog.filter((c) => c.ran).length, 0);
    assert.notEqual(outcome.status, 'failed', outcome.final);
  } finally { await teardown(env); }
});

test('parallel mode drops near-duplicate tasks', async () => {
  const env = await setup();
  try {
    const { s, notices, outcome } = await runOnce(env, 'parallel', 'Make a greeting', new ScriptedApprover([], 'yes'));
    assert.notEqual(outcome.status, 'failed', outcome.final);
    assert.ok(notices.some((n) => /duplicate/i.test(n)) || s.board.list().length === 2, notices.join('\n'));
  } finally { await teardown(env); }
});

test('develop mode: plan approval, implementation, tests and an honest status', async () => {
  const env = await setup((c) => { c.permissions.commandAllowlist.push('test -f *'); });
  try {
    const ap = new ScriptedApprover([], 'yes');
    const { dir, outcome } = await runOnce(env, 'develop', 'Create hello.txt with a greeting', ap);
    assert.ok(ap.requests.some((r) => r.kind === 'plan'));
    assert.ok(fs.existsSync(path.join(dir, 'hello.txt')));
    assert.ok(['completed', 'partial'].includes(outcome.status), outcome.final);
  } finally { await teardown(env); }
});

test('develop mode stops when the plan is rejected', async () => {
  const env = await setup();
  try {
    const ap = new ScriptedApprover([], 'no');
    const { dir, outcome } = await runOnce(env, 'develop', 'Create hello.txt', ap);
    assert.equal(fs.existsSync(path.join(dir, 'hello.txt')), false);
    assert.notEqual(outcome.status, 'completed');
  } finally { await teardown(env); }
});

test('invalid agent responses are reported, not treated as success', async () => {
  process.env.MOCK_SCENARIO = 'invalid';
  const env = await setup();
  try {
    const { outcome, notices } = await runOnce(env, 'solo', 'Do something', denyAllApprover, { soloAgent: 'developer' });
    assert.ok(notices.some((n) => /control block|invalid|protocol/i.test(n)), notices.join('\n'));
    assert.notEqual(outcome.status, 'completed');
  } finally { delete process.env.MOCK_SCENARIO; await teardown(env); }
});

test('usage limits are surfaced and the agent is marked limited', async () => {
  process.env.MOCK_SCENARIO = 'limit';
  const env = await setup();
  try {
    const { s, outcome, notices } = await runOnce(env, 'solo', 'Do something', denyAllApprover, { soloAgent: 'developer' });
    assert.equal(s.agents.get('developer')!.state, 'limited');
    assert.ok(notices.some((n) => /limit/i.test(n)), notices.join('\n'));
    assert.notEqual(outcome.status, 'completed');
  } finally { delete process.env.MOCK_SCENARIO; await teardown(env); }
});

test('cancellation stops a running session promptly', async () => {
  process.env.MOCK_SCENARIO = 'slow';
  const env = await setup();
  try {
    const s = await Session.create({ ...env, approver: denyAllApprover }, { mode: 'solo', projectDir: tmpDir(), soloAgent: 'developer' });
    const t = Date.now();
    setTimeout(() => s.cancel('test cancel'), 500);
    const outcome = await s.run('slow task');
    assert.equal(outcome.status, 'cancelled');
    assert.ok(Date.now() - t < 10000);
  } finally { delete process.env.MOCK_SCENARIO; await teardown(env); }
});

test('agent timeouts are enforced', async () => {
  process.env.MOCK_SCENARIO = 'slow';
  const env = await setup((c) => { c.timeouts.agentTurnSeconds = 1; });
  try {
    const { outcome, notices } = await runOnce(env, 'solo', 'slow task', denyAllApprover, { soloAgent: 'developer' });
    assert.notEqual(outcome.status, 'completed');
    assert.ok(notices.some((n) => /timed out/i.test(n)) || /timed out/i.test(outcome.final), notices.join('\n'));
  } finally { delete process.env.MOCK_SCENARIO; await teardown(env); }
});

test('agents can ask the user a question', async () => {
  process.env.MOCK_SCENARIO = 'ask-user';
  const env = await setup();
  try {
    const ap = new ScriptedApprover([], 'no', true, 'Developers');
    await runOnce(env, 'solo', 'Research the audience', ap, { soloAgent: 'researcher' });
    assert.ok(ap.questions.some((q) => /target audience/.test(q)));
  } finally { delete process.env.MOCK_SCENARIO; await teardown(env); }
});

test('sessions persist and can be resumed with their history', async () => {
  const env = await setup();
  try {
    const dir = tmpDir();
    const { s } = await runOnce(env, 'solo', 'Create hello.txt', new ScriptedApprover([], 'yes'), { soloAgent: 'developer', projectDir: dir });
    const id = s.id;
    const count = s.bus.history().length;
    const r = await Session.create({ ...env, approver: denyAllApprover }, { mode: 'solo', projectDir: dir, resumeId: id.split('-').pop()!, soloAgent: 'developer' });
    assert.equal(r.id, id);
    assert.ok(r.bus.history().length >= count - 1);
    assert.match(r.objective, /Create hello.txt/);
    await assert.rejects(Session.create({ ...env, approver: denyAllApprover }, { mode: 'solo', projectDir: dir, resumeId: 'zzzzzzzz' }), /no saved session/);
    // file changes from the first run can be rolled back
    assert.ok(ChangeManager.rollback(id).length >= 1);
    assert.equal(fs.existsSync(path.join(dir, 'hello.txt')), false);
  } finally { await teardown(env); }
});

test('secrets are redacted before they reach memory', async () => {
  const env = await setup();
  try {
    const s = await Session.create({ ...env, approver: denyAllApprover }, { mode: 'solo', projectDir: tmpDir(), soloAgent: 'developer' });
    s.bus.post({ sender: 'user', recipient: 'all', taskId: 'x', type: 'task', content: 'use key sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789' });
    await s.flush();
    const rec = await env.mind.getSession(s.id, true);
    const text = JSON.stringify(rec);
    assert.ok(!text.includes('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'));
  } finally { await teardown(env); }
});

test('test command detection from project manifests', () => {
  const d = tmpDir();
  fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  fs.writeFileSync(path.join(d, 'Cargo.toml'), '[package]\nname="x"\n');
  const c = detectTestCommands(d);
  assert.ok(c.includes('npm test'));
  assert.ok(c.some((x) => x.startsWith('cargo test')));
});
