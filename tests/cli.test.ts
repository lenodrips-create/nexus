import { TEST_HOME, tmpDir } from './helpers';
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { NEXUS_ROOT } from '../src/core/paths';

const BIN = path.join(NEXUS_ROOT, 'bin', 'nexus');

function nexus(args: string[], opts: { cwd?: string; env?: Record<string, string>; input?: string } = {}) {
  const r = spawnSync(BIN, args, {
    cwd: opts.cwd ?? tmpDir(),
    input: opts.input ?? '',
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, NEXUS_HOME: TEST_HOME, NEXUS_ENABLE_MOCK: '1', NO_COLOR: '1', ...opts.env },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test('nexus --version and help', () => {
  const v = nexus(['--version']);
  assert.equal(v.code, 0);
  assert.match(v.out, /nexus 1\.0\.0/);
  const h = nexus(['help']);
  assert.equal(h.code, 0);
  for (const c of ['providers', 'team', 'debate', 'develop', 'debug', 'review', 'history', 'resume', 'doctor', 'uninstall']) assert.ok(h.out.includes(c), c);
});

test('unknown commands and flags fail with a clear message', () => {
  const r = nexus(['frobnicate', '--nope']);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /unknown/i);
});

test('nexus providers --json lists every provider with an honest status', () => {
  const r = nexus(['providers', '--json']);
  assert.equal(r.code, 0, r.err);
  const list = JSON.parse(r.out);
  const ids = list.providers.map((p: any) => p.id);
  for (const id of ['claude', 'codex', 'gemini', 'copilot', 'ollama']) assert.ok(ids.includes(id), id);
  for (const p of list.providers) assert.equal(typeof p.reason, 'string');
  assert.ok(Array.isArray(list.unsupported) && list.unsupported.length > 0);
});

test('config set/get/validate/reset', () => {
  assert.equal(nexus(['config', 'set', 'collaboration.maxTurns', '12']).code, 0);
  assert.equal(nexus(['config', 'get', 'collaboration.maxTurns']).out.trim(), '12');
  const bad = nexus(['config', 'set', 'concurrency.maxAgents', '0']);
  assert.notEqual(bad.code, 0);
  assert.equal(nexus(['config', 'validate']).code, 0);
  assert.equal(nexus(['config', 'reset', '--yes']).code, 0);
  assert.equal(nexus(['config', 'get', 'collaboration.maxTurns']).out.trim(), '40');
});

test('nexus init creates project config', () => {
  const d = tmpDir();
  const r = nexus(['init'], { cwd: d });
  assert.equal(r.code, 0, r.err);
  assert.ok(fs.existsSync(path.join(d, '.nexus', 'config.json')));
});

test('end-to-end plain team run with the mock provider, then history/status', () => {
  const d = tmpDir();
  const r = nexus(['team', 'Create a greeting file', '--provider', 'mock', '--plain', '--yes'], { cwd: d });
  assert.ok([0, 3].includes(r.code ?? -1), `exit ${r.code}\n${r.out}\n${r.err}`);
  assert.match(r.out, /MOCK/);
  assert.match(r.out, /same underlying model/);
  const h = nexus(['history', '--json']);
  assert.equal(h.code, 0, h.err);
  const sessions = JSON.parse(h.out);
  assert.ok(sessions.length >= 1);
  const show = nexus(['history', 'show', sessions[0].id.split('-').pop()]);
  assert.equal(show.code, 0, show.err);
  assert.match(show.out, /Create a greeting file/);
  const amb = nexus(['history', 'show', sessions[0].id.slice(0, 8)]);
  if (sessions.length > 1 && sessions[1].id.startsWith(sessions[0].id.slice(0, 8))) assert.match(amb.err, /more than one session/);
  const st = nexus(['status']);
  assert.equal(st.code, 0, st.err);
});

test('without --yes a piped run declines approvals and writes nothing', () => {
  const d = tmpDir();
  const r = nexus(['Create hello.txt', '--provider', 'mock', '--agent', 'developer', '--plain'], { cwd: d });
  assert.ok(r.code !== null);
  assert.equal(fs.existsSync(path.join(d, 'hello.txt')), false);
});

test('no usable provider exits with code 2 and guidance', () => {
  const r = nexus(['team', 'anything', '--plain'], { env: { NEXUS_ENABLE_MOCK: '0', PATH: '/usr/bin:/bin' } });
  assert.equal(r.code, 2, r.out + r.err);
  assert.match(r.err + r.out, /nexus providers/);
});
