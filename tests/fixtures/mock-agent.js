#!/usr/bin/env node
/*
 * MOCK AGENT — A DETERMINISTIC TEST DOUBLE. NOT AN AI.
 *
 * Used only by the automated test-suite through the "mock" provider, which is
 * registered only when NEXUS_ENABLE_MOCK=1. It reads {system, prompt} JSON on
 * stdin, works out which Nexus role is speaking, and prints a fixed reply in the
 * agent response protocol so the orchestration, parsing, permission and
 * persistence code paths can be exercised without calling a real provider.
 *
 * MOCK_SCENARIO: default | invalid | slow | limit | fail | ask-user
 */
'use strict';

const scenario = process.env.MOCK_SCENARIO || 'default';
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (input += d));
// Fake token counts (clearly fake: derived from character counts) so usage reporting can be tested.
process.stdin.on('end', () => main().then(() => {
  if (process.env.MOCK_TOKENS !== '0') process.stdout.write(`@@TOKENS ${Math.ceil(input.length / 4)} ${Math.ceil(written / 4)}\n`);
}));
let written = 0;

function block(obj) {
  return '\n```nexus\n' + JSON.stringify(obj, null, 1) + '\n```\n';
}

async function emit(text, delay = 2) {
  for (const line of text.split('\n')) {
    process.stdout.write(line + '\n');
    written += line.length + 1;
    if (delay) await new Promise((r) => setTimeout(r, delay));
  }
}

function roleOf(system) {
  const m = /You are the ([A-Za-z ]+?) agent/.exec(system);
  const t = (m ? m[1] : '').toLowerCase();
  if (t.includes('project')) return 'pm';
  if (t.includes('security')) return 'security';
  return t.split(' ')[0] || 'developer';
}

async function main() {
  let req;
  try {
    req = JSON.parse(input);
  } catch {
    process.stderr.write('mock-agent: bad input\n');
    process.exit(2);
  }
  const role = roleOf(req.system);
  const p = req.prompt;
  const task = (/# Your current task \[[^\]]*\]\n([\s\S]*?)\n\n# Mode/.exec(p) || [, p])[1];

  if (scenario === 'fail') {
    process.stderr.write('mock-agent: simulated provider crash\n');
    process.exit(3);
  }
  if (scenario === 'limit' && role !== 'pm') {
    await emit('@@LIMIT MOCK usage limit reached (resets in 5h)');
    process.exit(1);
  }
  if (scenario === 'slow') {
    await emit('[MOCK] thinking slowly...');
    await new Promise((r) => setTimeout(r, 30000));
  }
  if (scenario === 'invalid') {
    await emit('[MOCK] This reply deliberately has no control block and a broken one below.\n```nexus\n{not json\n```');
    return;
  }
  if (scenario === 'ask-user' && role === 'researcher' && !p.includes('(answer)') && !p.includes('from user')) {
    await emit('[MOCK] I need to know the target audience.' + block({ status: 'needs_input', summary: 'asked the user', messages: [{ to: 'user', type: 'info_request', content: 'Who is the target audience?' }] }));
    return;
  }

  // Replies to teammates
  if (/Reply to the messages addressed to you/.test(task)) {
    await emit(`[MOCK ${role}] Answering teammates: the API layer should stay in src/api.` + block({ status: 'done', summary: `${role} answered teammate questions` }));
    return;
  }

  // Debate
  if (/Debate question/.test(task)) {
    const pos = role === 'developer' ? 'Python' : 'Rust';
    if (/Critique the other positions/.test(task)) {
      await emit(`[MOCK ${role}] Critique: the other side underestimates its weaknesses. I keep ${pos}.` + block({ status: 'done', summary: `${role} keeps ${pos}`, vote: { option: pos, reason: 'mock reasoning' } }));
    } else {
      await emit(`POSITION: ${pos}\n[MOCK ${role}] ${pos} is the better fit because of performance and safety tradeoffs.` + block({ status: 'done', summary: `${role} argues for ${pos}`, vote: { option: pos, reason: 'mock' } }));
    }
    return;
  }

  switch (role) {
    case 'pm': {
      if (/Plan how the team|Split the objective|Turn the architect/.test(task)) {
        const parallel = /Split the objective/.test(task);
        const tasks = parallel
          ? [
              { id: 't1', title: 'Write the greeting file', assignee: 'developer', depends_on: [] },
              { id: 't2', title: 'Research greeting conventions', assignee: 'researcher', depends_on: [] },
              { id: 't3', title: 'Write the greeting file again', assignee: 'developer', depends_on: [] },
            ]
          : /Turn the architect/.test(task)
            ? [{ id: 't1', title: 'Implement hello.txt', assignee: 'developer', depends_on: [] }]
            : [
                { id: 't1', title: 'Design the greeting', assignee: 'architect', depends_on: [] },
                { id: 't2', title: 'Implement hello.txt', assignee: 'developer', depends_on: ['t1'] },
                { id: 't3', title: 'Review hello.txt', assignee: 'reviewer', depends_on: ['t2'] },
              ];
        await emit(`[MOCK pm] Plan with ${tasks.length} tasks.` + block({ status: 'done', summary: `planned ${tasks.length} tasks`, tasks }));
      } else {
        await emit('[MOCK pm] FINAL REPORT: the team created hello.txt and reviewed it.' + block({ status: 'done', summary: 'final report written', vote: { option: 'Rust', reason: 'consensus' } }));
      }
      return;
    }
    case 'architect':
      await emit('[MOCK architect] Design: a single text file hello.txt containing a greeting.' + block({ status: 'done', summary: 'designed hello.txt', messages: [{ to: 'developer', type: 'question', content: 'Should the greeting end with a newline?' }] }));
      return;
    case 'developer':
    case 'debugger': {
      const content = /Fix these problems|corrected fix|Investigate/.test(task) ? 'hello, fixed world' : 'hello, world';
      await emit(`[MOCK ${role}] Implementing.\n\`\`\`file:hello.txt\n${content}\n\`\`\`` + block({ status: 'done', summary: `wrote hello.txt (${content})`, commands: ['test -f hello.txt'] }));
      return;
    }
    case 'reviewer':
      await emit('[MOCK reviewer] Looks correct.' + block({ status: 'done', summary: 'approved', verdict: 'approve', issues: [{ severity: 'low', file: 'hello.txt', line: 1, description: 'consider punctuation' }] }));
      return;
    case 'security':
      await emit('[MOCK security] No security issues in a static text file.' + block({ status: 'done', summary: 'no findings', issues: [] }));
      return;
    case 'researcher':
      await emit('[MOCK researcher] Requirements:\nREQ: create hello.txt\nREQ: content is a greeting' + block({ status: 'done', summary: 'two requirements' }));
      return;
    default:
      await emit(`[MOCK ${role}] done.` + block({ status: 'done', summary: `${role} done` }));
  }
}
