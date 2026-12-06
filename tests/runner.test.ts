import './helpers';
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { capture } from '../src/core/runner';
import { makeRunner, tmpDir } from './helpers';

for (const kind of ['rust', 'node'] as const) {
  test(`${kind} runner: streams stdout/stderr lines and exit code`, async () => {
    const r = await makeRunner(kind);
    try {
      const out: string[] = [];
      const err: string[] = [];
      const res = await r.run({ cmd: '/bin/sh', args: ['-c', 'echo a; echo b >&2; echo c; exit 4'] }, { onStdout: (l) => out.push(l), onStderr: (l) => err.push(l) });
      assert.deepEqual(out, ['a', 'c']);
      assert.deepEqual(err, ['b']);
      assert.equal(res.code, 4);
    } finally { await r.close(); }
  });

  test(`${kind} runner: delivers stdin and a replaced environment`, async () => {
    const r = await makeRunner(kind);
    try {
      const c = await capture(r, '/bin/sh', ['-c', 'cat; echo "v=$NEXUS_T"'], { env: { NEXUS_T: 'yes', PATH: '/usr/bin:/bin' } });
      assert.equal(c.stdout, 'v=yes');
      const s = await r.run({ cmd: '/bin/cat', stdin: 'line1\nline2\n' }, {});
      assert.equal(s.code, 0);
    } finally { await r.close(); }
  });

  test(`${kind} runner: timeout kills the process`, async () => {
    const r = await makeRunner(kind);
    try {
      const t = Date.now();
      const res = await r.run({ cmd: '/bin/sh', args: ['-c', 'sleep 20'], timeoutMs: 300 });
      assert.equal(res.timedOut, true);
      assert.ok(Date.now() - t < 5000);
    } finally { await r.close(); }
  });

  test(`${kind} runner: AbortSignal cancels a running job`, async () => {
    const r = await makeRunner(kind);
    try {
      const ac = new AbortController();
      const p = r.run({ cmd: '/bin/sh', args: ['-c', 'echo go; sleep 20'] }, { onStdout: () => ac.abort() }, ac.signal);
      const res = await p;
      assert.equal(res.cancelled, true);
    } finally { await r.close(); }
  });

  test(`${kind} runner: stall detection`, async () => {
    const r = await makeRunner(kind);
    try {
      let stalled = 0;
      const res = await r.run({ cmd: '/bin/sh', args: ['-c', 'echo x; sleep 20'], stallMs: 200, stallKillMs: 700 }, { onStalled: () => stalled++ });
      assert.equal(stalled, 1);
      assert.equal(res.stalled, true);
    } finally { await r.close(); }
  });

  test(`${kind} runner: concurrency limit queues extra jobs`, async () => {
    const r = await makeRunner(kind, 2);
    try {
      let queued = 0;
      const t = Date.now();
      await Promise.all([1, 2, 3, 4].map(() => r.run({ cmd: '/bin/sh', args: ['-c', 'sleep 0.3'] }, { onQueued: () => queued++ })));
      assert.equal(queued, 2);
      assert.ok(Date.now() - t >= 550, 'four 0.3s jobs at concurrency 2 take two rounds');
    } finally { await r.close(); }
  });

  test(`${kind} runner: missing executable is reported, not thrown`, async () => {
    const r = await makeRunner(kind);
    try {
      const res = await r.run({ cmd: '/no/such/binary' });
      assert.ok(res.error || res.code !== 0);
    } finally { await r.close(); }
  });
}

test('rust core: system stats and parallel project search', async () => {
  const r = await makeRunner('rust');
  try {
    const st = await r.stats();
    assert.ok(st && st.mem_total > 0 && st.cpu_count > 0 && st.tracked_rss > 0);
    const root = tmpDir();
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'const x = 1;\nthrow new Error("Boom happened")\n');
    const s = await r.search(root, 'boom HAPPENED', { caseInsensitive: true });
    assert.equal(s.matches.length, 1);
    assert.equal(s.matches[0].path, path.join('src', 'a.ts'));
    assert.equal(s.matches[0].line, 2);
    const w = await r.walk(root);
    assert.equal(w.files.length, 1);
  } finally { await r.close(); }
});
