import './helpers';
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { MessageBus, TurnLimitError, validateMessage } from '../src/orchestrator/messages';
import { mapLimit, runTaskGraph, TaskBoard } from '../src/orchestrator/tasks';

test('messages carry sender, recipient, task id, timestamp, status and content', () => {
  const bus = new MessageBus(10, ['architect', 'developer', 'user']);
  const m = bus.post({ sender: 'architect', recipient: 'Developer', taskId: 't1', type: 'question', content: 'Which framework?' });
  assert.equal(m.recipient, 'developer');
  assert.equal(m.status, 'sent');
  assert.ok(m.id && m.timestamp > 0);
  assert.deepEqual(validateMessage(m), []);
});

test('invalid messages are rejected', () => {
  const bus = new MessageBus(10, ['architect']);
  assert.throws(() => bus.post({ sender: 'architect', recipient: 'ghost', taskId: 't', type: 'question', content: 'x' }), /unknown recipient/);
  assert.throws(() => bus.post({ sender: 'architect', recipient: 'all', taskId: '', type: 'question', content: 'x' }), /taskId/);
  assert.throws(() => bus.post({ sender: 'architect', recipient: 'all', taskId: 't', type: 'gossip' as any, content: 'x' }), /type/);
});

test('pending replies and status transitions', () => {
  const bus = new MessageBus(10, ['architect', 'developer']);
  const q = bus.post({ sender: 'architect', recipient: 'developer', taskId: 't', type: 'question', content: '?' });
  bus.post({ sender: 'architect', recipient: 'developer', taskId: 't', type: 'progress', content: 'fyi' });
  assert.equal(bus.pendingFor('developer').length, 1);
  bus.setStatus(q.id, 'answered');
  assert.equal(bus.allPending().length, 0);
});

test('turn limit stops endless agent conversation', () => {
  const bus = new MessageBus(3, []);
  bus.consumeTurn(); bus.consumeTurn(); bus.consumeTurn();
  assert.throws(() => bus.consumeTurn(), TurnLimitError);
  assert.equal(bus.turnsRemaining, 0);
});

test('task assignment respects dependencies and concurrency', async () => {
  const board = new TaskBoard();
  board.add({ id: 'a', title: 'A', description: '', assignee: 'architect', dependsOn: [] });
  board.add({ id: 'b', title: 'B', description: '', assignee: 'developer', dependsOn: [] });
  board.add({ id: 'c', title: 'C', description: '', assignee: 'developer', dependsOn: [] });
  board.add({ id: 'd', title: 'D', description: '', assignee: 'reviewer', dependsOn: ['a', 'b', 'c'] });
  let active = 0;
  let peak = 0;
  const order: string[] = [];
  await runTaskGraph(board, 2, async (t) => {
    active++; peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 30));
    order.push(t.id);
    active--;
    return { ok: true, result: `${t.id} done` };
  }, new AbortController().signal);
  assert.equal(peak, 2);
  assert.equal(order[order.length - 1], 'd');
  assert.ok(board.done());
  assert.equal(board.counts().completed, 4);
});

test('failed tasks skip their dependants and are never marked completed', async () => {
  const board = new TaskBoard();
  board.add({ id: 'a', title: 'A', description: '', assignee: 'developer', dependsOn: [] });
  board.add({ id: 'b', title: 'B', description: '', assignee: 'reviewer', dependsOn: ['a'] });
  await runTaskGraph(board, 2, async (t) => (t.id === 'a' ? { ok: false, error: 'compile error' } : { ok: true }), new AbortController().signal);
  assert.equal(board.get('a')!.status, 'failed');
  assert.equal(board.get('b')!.status, 'skipped');
});

test('cycles and unknown dependencies are repaired', () => {
  const board = new TaskBoard();
  board.add({ id: 'a', title: 'A', description: '', assignee: 'developer', dependsOn: ['b'] });
  board.add({ id: 'b', title: 'B', description: '', assignee: 'developer', dependsOn: ['a', 'zzz'] });
  const w = board.normalize();
  assert.ok(w.some((x) => x.includes('cycle')));
  assert.ok(w.some((x) => x.includes('zzz')));
  assert.equal(board.ready().length, 1);
});

test('cancellation stops the graph and marks remaining tasks cancelled', async () => {
  const board = new TaskBoard();
  board.add({ id: 'a', title: 'A', description: '', assignee: 'developer', dependsOn: [] });
  board.add({ id: 'b', title: 'B', description: '', assignee: 'developer', dependsOn: ['a'] });
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 30);
  await runTaskGraph(board, 1, (t, signal) => new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ ok: true }), 5000);
    signal.addEventListener('abort', () => { clearTimeout(timer); resolve({ ok: false, error: 'cancelled' }); });
  }), ac.signal);
  assert.equal(board.get('a')!.status, 'cancelled');
  assert.equal(board.get('b')!.status, 'cancelled');
});

test('mapLimit keeps order and bounds concurrency', async () => {
  let active = 0;
  let peak = 0;
  const r = await mapLimit([5, 1, 3, 2], 2, async (x) => {
    active++; peak = Math.max(peak, active);
    await new Promise((res) => setTimeout(res, x * 5));
    active--;
    return x * 10;
  });
  assert.deepEqual(r, [50, 10, 30, 20]);
  assert.equal(peak, 2);
});
