import './helpers';
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { NEXUS_ROOT } from '../src/core/paths';
import { childEnv } from '../src/providers/base';
import { ClaudeProvider } from '../src/providers/claude';
import { CodexProvider } from '../src/providers/codex';
import { GeminiProvider } from '../src/providers/gemini';
import { OllamaProvider } from '../src/providers/others';
import { allProviders, pickDefault, runProvider } from '../src/providers/registry';
import type { ProviderStatus, StreamEvent } from '../src/providers/types';
import { makeRunner, testConfig, tmpDir } from './helpers';

function feed(parser: (l: string, s: 'stdout' | 'stderr') => StreamEvent[], lines: string[]): StreamEvent[] {
  return lines.flatMap((l) => parser(l, 'stdout'));
}

/** Create a fake CLI on PATH so detection logic can be tested without real accounts. */
function fakeBin(dir: string, name: string, script: string) {
  fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
}

async function withPath<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const old = process.env.PATH;
  process.env.PATH = `${dir}:/usr/bin:/bin`;
  try { return await fn(); } finally { process.env.PATH = old; }
}

test('claude parser handles a real recorded stream-json session', () => {
  const lines = fs.readFileSync(path.join(NEXUS_ROOT, 'tests', 'fixtures', 'claude-stream.jsonl'), 'utf8').trim().split('\n');
  const evs = feed(new ClaudeProvider().parser(), lines);
  const text = evs.filter((e) => e.type === 'text').map((e: any) => e.text).join('');
  assert.equal(text, 'hello from nexus');
  assert.ok(evs.some((e) => e.type === 'model'));
  const usage = evs.find((e) => e.type === 'usage') as any;
  assert.equal(usage.status, 'warning');
  assert.match(usage.message, /seven-day usage at 83%/);
  assert.ok(evs.some((e) => e.type === 'final'));
});

test('claude parser: rejected rate limit and error results', () => {
  const p = new ClaudeProvider().parser();
  const lim = p(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1 } }), 'stdout');
  assert.equal((lim[0] as any).status, 'limited');
  const err = p(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'Claude AI usage limit reached' }), 'stdout');
  assert.ok(err.some((e) => e.type === 'usage'));
  assert.ok(err.some((e) => e.type === 'error'));
  assert.deepEqual(p('not json but text', 'stdout'), [{ type: 'text', text: 'not json but text\n' }]);
});

test('codex parser turns item events into text deltas', () => {
  const p = new CodexProvider().parser();
  const evs = feed(p, [
    JSON.stringify({ type: 'thread.started', thread_id: 'x' }),
    JSON.stringify({ type: 'item.updated', item: { id: 'i1', type: 'agent_message', text: 'Hel' } }),
    JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'Hello' } }),
    JSON.stringify({ type: 'item.completed', item: { id: 'i2', type: 'reasoning', text: 'secret thoughts' } }),
    JSON.stringify({ type: 'turn.failed', error: { message: "You've hit your usage limit." } }),
  ]);
  assert.equal(evs.filter((e) => e.type === 'text').map((e: any) => e.text).join(''), 'Hello\n');
  assert.ok(evs.some((e) => e.type === 'usage' && (e as any).status === 'limited'));
});

test('gemini parser handles assistant deltas and errors', () => {
  const p = new GeminiProvider().parser();
  const evs = feed(p, [
    JSON.stringify({ type: 'init', model: 'gemini-x' }),
    JSON.stringify({ type: 'message', role: 'user', content: 'ignored' }),
    JSON.stringify({ type: 'message', role: 'assistant', content: 'Hi ', delta: true }),
    JSON.stringify({ type: 'message', role: 'assistant', content: 'there', delta: true }),
    JSON.stringify({ type: 'result', status: 'error', error: { message: 'Quota exceeded for requests' } }),
  ]);
  assert.equal(evs.filter((e) => e.type === 'text').map((e: any) => e.text).join(''), 'Hi there');
  assert.ok(evs.some((e) => e.type === 'usage'));
});

test('paid API key variables are stripped unless explicitly allowed', () => {
  process.env.ANTHROPIC_API_KEY = 'sk-ant-test';
  process.env.OPENAI_API_KEY = 'sk-test';
  try {
    const env = childEnv(testConfig());
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.equal(env.OPENAI_API_KEY, undefined);
    const allowed = childEnv(testConfig((c) => { c.providers.allowPaidApiKeys = true; }));
    assert.equal(allowed.ANTHROPIC_API_KEY, 'sk-ant-test');
  } finally {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.OPENAI_API_KEY;
  }
});

test('claude detection: subscription vs API key vs logged out vs missing', async () => {
  const bin = tmpDir();
  const runner = await makeRunner('rust');
  const cfg = testConfig((c) => { c.providers.claude.enabled = true; });
  try {
    await withPath(bin, async () => {
      const missing = await new ClaudeProvider().detect(runner, cfg);
      assert.equal(missing.installed, false);
      fakeBin(bin, 'claude', `case "$1" in --version) echo "2.1.0 (Claude Code)";; auth) echo '{"loggedIn": true, "authMethod": "claude.ai", "apiProvider": "firstParty"}';; esac`);
      const ok = await new ClaudeProvider().detect(runner, cfg);
      assert.equal(ok.usable, true);
      assert.equal(ok.billing, 'subscription');
      assert.equal(ok.version, '2.1.0');
      fakeBin(bin, 'claude', `case "$1" in --version) echo "2.1.0";; auth) echo '{"loggedIn": true, "authMethod": "api_key", "apiProvider": "firstParty"}';; esac`);
      const key = await new ClaudeProvider().detect(runner, cfg);
      assert.equal(key.usable, false);
      assert.equal(key.billing, 'paid-api');
      fakeBin(bin, 'claude', `case "$1" in --version) echo "2.1.0";; auth) echo '{"loggedIn": false}';; esac`);
      const out = await new ClaudeProvider().detect(runner, cfg);
      assert.equal(out.auth, 'not-logged-in');
    });
  } finally { await runner.close(); }
});

test('codex and ollama detection from CLI output', async () => {
  const bin = tmpDir();
  const runner = await makeRunner('rust');
  const cfg = testConfig((c) => { c.providers.codex.enabled = true; c.providers.ollama.enabled = true; });
  try {
    await withPath(bin, async () => {
      fakeBin(bin, 'codex', `case "$1" in --version) echo "codex-cli 0.174.0";; login) echo "Logged in using ChatGPT";; esac`);
      const c = await new CodexProvider().detect(runner, cfg);
      assert.equal(c.usable, true);
      fakeBin(bin, 'codex', `case "$1" in --version) echo "codex-cli 0.174.0";; login) echo "Logged in using an API key - sk-***";; esac`);
      assert.equal((await new CodexProvider().detect(runner, cfg)).usable, false);
      fakeBin(bin, 'ollama', `case "$1" in --version) echo "ollama version is 0.5.1";; list) printf 'NAME ID SIZE\\nllama3.2:latest abc 2GB\\n';; esac`);
      const o = await new OllamaProvider().detect(runner, cfg);
      assert.equal(o.usable, true);
      assert.equal(o.model, 'llama3.2:latest');
    });
  } finally { await runner.close(); }
});

test('mock provider is only registered for tests and is clearly labelled', () => {
  assert.ok(allProviders().some((p) => p.id === 'mock'));
  const mock = allProviders().find((p) => p.id === 'mock')!;
  assert.match(mock.name, /MOCK/);
  process.env.NEXUS_ENABLE_MOCK = '0';
  assert.ok(!allProviders().some((p) => p.id === 'mock'));
  process.env.NEXUS_ENABLE_MOCK = '1';
});

test('default provider selection prefers config, then priority order', () => {
  const st = (id: any, usable: boolean): ProviderStatus => ({ id, name: id, installed: true, binary: '/x', version: '1', auth: 'subscription', billing: 'subscription', usable, reason: '', verification: 'flags-verified' });
  const list = [st('ollama', true), st('codex', true), st('claude', false)];
  process.env.NEXUS_ENABLE_MOCK = '0';
  try {
    assert.equal(pickDefault(list, testConfig((c) => { c.defaultProvider = null; }))!.id, 'codex');
    assert.equal(pickDefault(list, testConfig((c) => { c.defaultProvider = 'ollama'; }))!.id, 'ollama');
    assert.equal(pickDefault([st('claude', false)], testConfig((c) => { c.defaultProvider = null; })), null);
  } finally { process.env.NEXUS_ENABLE_MOCK = '1'; }
});

test('runProvider reports failures, empty output and usage limits honestly', async () => {
  const runner = await makeRunner('rust');
  const mock = allProviders().find((p) => p.id === 'mock')!;
  const status = await mock.detect(runner, testConfig());
  try {
    const req = { systemPrompt: 'You are the Developer agent in Nexus AI', prompt: 'do it', cwd: tmpDir() };
    const ok = await runProvider(mock, status, runner, testConfig(), req, { timeoutMs: 10000, stallMs: 5000 });
    assert.equal(ok.ok, true);
    assert.match(ok.text, /file:hello.txt/);
    process.env.MOCK_SCENARIO = 'fail';
    const bad = await runProvider(mock, status, runner, testConfig(), req, { timeoutMs: 10000, stallMs: 5000 });
    assert.equal(bad.ok, false);
    assert.match(bad.error ?? '', /simulated provider crash|exited/);
    process.env.MOCK_SCENARIO = 'limit';
    const lim = await runProvider(mock, status, runner, testConfig(), req, { timeoutMs: 10000, stallMs: 5000 });
    assert.equal(lim.limited, true);
    assert.equal(lim.ok, false);
    process.env.MOCK_SCENARIO = 'slow';
    const slow = await runProvider(mock, status, runner, testConfig(), req, { timeoutMs: 600, stallMs: 5000 });
    assert.equal(slow.ok, false);
    assert.match(slow.error ?? '', /timed out/);
  } finally {
    delete process.env.MOCK_SCENARIO;
    await runner.close();
  }
});
