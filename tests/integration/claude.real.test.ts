import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { defaultConfig } from '../../src/core/config';
import { createRunner } from '../../src/core/runner';
import { ClaudeProvider } from '../../src/providers/claude';
import { runProvider } from '../../src/providers/registry';
import { systemPrompt, ROLES } from '../../src/agents/roles';

// REAL integration test: calls the locally installed, logged-in Claude Code CLI using the
// user's own subscription. It is skipped unless NEXUS_REAL_TEST=1 (run: npm run test:real).
const enabled = process.env.NEXUS_REAL_TEST === '1';

test('real Claude Code CLI answers through the Nexus provider adapter', { skip: !enabled && 'set NEXUS_REAL_TEST=1 to run' }, async () => {
  const config = defaultConfig();
  const runner = await createRunner(2);
  try {
    const provider = new ClaudeProvider();
    const status = await provider.detect(runner, config);
    if (!status.usable) {
      assert.fail(`Claude Code is not usable here: ${status.reason}`);
    }
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-real-'));
    let streamed = '';
    const res = await runProvider(provider, status, runner, config, {
      systemPrompt: systemPrompt(ROLES.developer, 'Developer'),
      prompt: 'Reply with the single word PONG in your prose, then the nexus control block with status "done" and summary "pong".',
      cwd,
    }, { timeoutMs: 180000, stallMs: 120000, onText: (t: string) => { streamed += t; } } as any);
    assert.equal(res.ok, true, res.error ?? '');
    assert.match(res.text, /PONG/i);
    assert.ok(streamed.length > 0, 'text was streamed incrementally');
    assert.ok(res.text.includes('```nexus'), 'agent followed the response protocol');
  } finally {
    await runner.close();
  }
});
