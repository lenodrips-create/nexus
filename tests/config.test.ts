import './helpers';
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { deepMerge, defaultConfig, getPath, loadConfig, parseJsonc, parseValue, projectConfigPath, saveConfig, setPath, validateConfig, ConfigError } from '../src/core/config';
import { homePaths } from '../src/core/paths';
import { tmpDir } from './helpers';

test('default configuration is valid', () => {
  assert.deepEqual(validateConfig(defaultConfig()), []);
});

test('validation reports each bad field', () => {
  const c: any = defaultConfig();
  c.defaultMode = 'chaos';
  c.concurrency.maxAgents = 0;
  c.collaboration.maxTurns = 'many';
  c.agents.wizard = { enabled: true, provider: null, model: null };
  c.permissions.mode = 'yolo';
  c.permissions.commandAllowlist.push('sudo rm -rf /');
  c.providers.claude.extraArgs = ['--dangerously-skip-permissions'];
  const errs = validateConfig(c);
  for (const frag of ['defaultMode', 'concurrency.maxAgents', 'collaboration.maxTurns', 'agents.wizard', 'permissions.mode', 'sudo', 'safety controls']) {
    assert.ok(errs.some((e) => e.includes(frag)), `expected an error mentioning ${frag}: ${errs.join(' | ')}`);
  }
});

test('JSON with comments and trailing commas parses; strings keep // and /*', () => {
  const v: any = parseJsonc('{\n // comment\n "a": "http://x/*y*/", /* block */ "b": [1,2,],\n}');
  assert.equal(v.a, 'http://x/*y*/');
  assert.deepEqual(v.b, [1, 2]);
});

test('get/set dotted paths and value parsing', () => {
  const o = setPath({}, 'collaboration.maxTurns', parseValue('12'));
  assert.equal(getPath(o, 'collaboration.maxTurns'), 12);
  assert.equal(parseValue('true'), true);
  assert.equal(parseValue('claude'), 'claude');
  assert.deepEqual(parseValue('["a"]'), ['a']);
});

test('deepMerge replaces arrays and merges objects', () => {
  const m = deepMerge({ a: { b: 1, c: 2 }, l: [1, 2] }, { a: { c: 3 }, l: [9] });
  assert.deepEqual(m, { a: { b: 1, c: 3 }, l: [9] });
});

test('user and project config layer and invalid files raise ConfigError', () => {
  const proj = tmpDir();
  saveConfig(homePaths().config, { concurrency: { maxAgents: 5 } });
  fs.mkdirSync(path.join(proj, '.nexus'));
  fs.writeFileSync(projectConfigPath(proj), '// project\n{ "defaultMode": "review" }');
  const { config, sources } = loadConfig(proj);
  assert.equal(config.concurrency.maxAgents, 5);
  assert.equal(config.defaultMode, 'review');
  assert.equal(sources.length, 2);
  fs.writeFileSync(projectConfigPath(proj), '{ "concurrency": { "maxAgents": 99 } }');
  assert.throws(() => loadConfig(proj), ConfigError);
  fs.writeFileSync(projectConfigPath(proj), '{ nope');
  assert.throws(() => loadConfig(proj), /cannot parse/);
  fs.rmSync(homePaths().config);
});
