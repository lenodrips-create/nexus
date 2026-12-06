import * as fs from 'node:fs';
import * as path from 'node:path';
import { roleFromString, ROLES } from '../agents/roles';
import type { Mode, RoleId } from '../core/config';
import type { CommandResult, OutcomeStatus, Session, TurnResult } from './session';
import { mapLimit, runTaskGraph, Task } from './tasks';

export interface ModeResult {
  status: OutcomeStatus;
  final: string;
  notes: string[];
}

/** Roles the PM may hand work to: every agent on the team except the PM itself. */
export function assignable(s: Session): RoleId[] {
  const ids = [...s.agents.keys()].filter((r) => r !== 'pm');
  return ids.length ? ids : [...s.agents.keys()];
}

/** One line per teammate (id, job, and which AI model it runs on) for the PM's planning prompt. */
export function rosterText(s: Session): string {
  return assignable(s).map((r) => `- ${r}: ${ROLES[r].title}. ${ROLES[r].brief}`).join('\n');
}

function finalText(t: TurnResult | null, fallback: string): string {
  if (!t || !t.ok) return fallback;
  return t.parsed?.prose?.trim() || t.text.trim() || fallback;
}

function cancelledOr<T extends ModeResult>(s: Session, r: T): T {
  return s.cancelled ? { ...r, status: 'cancelled' } : r;
}

/** Find likely test/build commands for a project from its manifest files. */
export function detectTestCommands(dir: string): string[] {
  const has = (f: string) => fs.existsSync(path.join(dir, f));
  const cmds: string[] = [];
  if (has('package.json')) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      const test = pkg.scripts?.test;
      if (test && !/no test specified/.test(test)) cmds.push('npm test');
      else if (pkg.scripts?.build) cmds.push('npm run build');
    } catch { /* malformed package.json */ }
  }
  if (has('Cargo.toml')) cmds.push('cargo test');
  if (has('go.mod')) cmds.push('go test ./...');
  if (has('pytest.ini') || has('pyproject.toml') || has('setup.cfg') || has('conftest.py')) cmds.push('python3 -m pytest -q');
  else if (has('tests') && fs.readdirSync(path.join(dir, 'tests')).some((f) => /^test_.*\.py$/.test(f))) cmds.push('python3 -m unittest discover -s tests');
  if (has('Package.swift')) cmds.push('swift test');
  if (!cmds.length && has('Makefile') && /^test:/m.test(fs.readFileSync(path.join(dir, 'Makefile'), 'utf8'))) cmds.push('make test');
  return cmds;
}

function addPlannedTasks(s: Session, planned: TurnResult | null, fallback: { id: string; title: string; assignee: RoleId; dependsOn: string[] }[], notes: string[], defaultAssignee: RoleId = 'developer'): Task[] {
  let tasks = planned?.parsed?.tasks ?? [];
  if (!tasks.length) {
    notes.push('The project manager did not return a structured task list; a default plan was used.');
    s.notice('warn', 'No structured plan received; using a default task plan');
    tasks = fallback.map((f) => ({ ...f, description: '' }));
  }
  const idMap = new Map<string, string>();
  const added: Task[] = [];
  for (const t of tasks.slice(0, 12)) {
    let assignee = (t.assignee && roleFromString(t.assignee)) || defaultAssignee;
    if (assignee === 'pm') assignee = defaultAssignee;
    const task = s.board.add({ id: `t-${t.id}`.replace(/^t-t/, 't'), title: t.title, description: t.description ?? '', assignee, dependsOn: [] });
    idMap.set(t.id, task.id);
    added.push(task);
  }
  tasks.slice(0, 12).forEach((t, i) => {
    added[i].dependsOn = t.dependsOn.map((d) => idMap.get(d) ?? idMap.get(String(d)) ?? `missing-${d}`);
  });
  for (const w of s.board.normalize()) s.notice('info', w);
  return added;
}

async function executeBoard(s: Session, opts: { runCommands: boolean }): Promise<Map<string, TurnResult>> {
  const results = new Map<string, TurnResult>();
  await runTaskGraph(s.board, s.config.concurrency.maxAgents, async (t) => {
    const deps = t.dependsOn.map((d) => s.board.get(d)).filter(Boolean) as Task[];
    const depText = deps.length ? `\n\nResults of tasks this depends on:\n${deps.map((d) => `- ${d.id} ${d.title}: ${d.result ?? ''}`).join('\n')}` : '';
    const r = await s.turn(t.assignee, {
      task: `${t.title}${t.description ? `\n\n${t.description}` : ''}${depText}`, taskId: t.id, title: t.title,
      includeFiles: true, runCommands: opts.runCommands && ['developer', 'debugger'].includes(t.assignee),
    });
    results.set(t.id, r);
    const status = r.parsed?.status;
    const ok = r.ok && status !== 'failed' && status !== 'blocked';
    const cmdFail = r.commands.find((c) => c.ran && !c.ok);
    const notApplied = r.rejected.length > 0;
    return {
      ok: ok && !cmdFail && !notApplied,
      result: r.parsed?.summary ?? r.error ?? '',
      error: !r.ok ? r.error ?? 'failed' : cmdFail ? `command failed: ${cmdFail.command}` : status === 'blocked' ? 'agent reported blocked' : status === 'failed' ? 'agent reported failure' : notApplied ? `changes not applied: ${r.rejected.join(', ')}` : undefined,
    };
  }, s.signal);
  return results;
}

function boardStatus(s: Session): OutcomeStatus {
  const c = s.board.counts();
  const total = s.board.list().length;
  if (s.cancelled) return 'cancelled';
  if (total && c.completed === total) return 'completed';
  if (c.completed > 0) return 'partial';
  return 'failed';
}

async function pmSummary(s: Session, extra: string, title = 'Writing the final report'): Promise<TurnResult> {
  s.setPhase('Final report');
  return s.turn('pm', {
    task: `Write the combined final response for the user. Summarise what the team produced, the key decisions, files changed, and any open issues or failed tasks. Be accurate: do not claim anything was completed, tested or verified unless the context shows it.\n\n${extra}`,
    taskId: 'final', title, type: 'final', recipient: 'user', activity: 'Summarising', applyChanges: false,
  });
}

function taskTable(s: Session): string {
  return s.board.list().map((t) => `- [${t.status}] ${t.id} ${t.title} (${t.assignee})${t.error ? ` — ${t.error}` : ''}${t.result ? ` — ${t.result}` : ''}`).join('\n');
}

// ------------------------------------------------------------------- modes

async function solo(s: Session, objective: string): Promise<ModeResult> {
  const role = s.init.soloAgent ?? 'developer';
  s.setPhase(`Solo: ${ROLES[role].title}`);
  const r = await s.turn(role, { task: objective, taskId: 'solo', includeFiles: true, runCommands: true, type: 'final', recipient: 'user' });
  if (r.ok) await s.converse(1);
  const notes: string[] = [];
  if (r.rejected.length) notes.push(`Not applied: ${r.rejected.join(', ')}`);
  const failedCmds = r.commands.filter((c) => !c.ok);
  if (failedCmds.length) notes.push(`Checks not passing: ${failedCmds.map((c) => `${c.command} (${c.reason ?? 'failed'})`).join('; ')}`);
  return cancelledOr(s, { status: turnStatus(r), final: finalText(r, r.error ?? 'No response'), notes: [...notes, ...statusNotes(r)] });
}

/** Honest outcome for a single turn: success is only claimed when the agent said so and nothing it proposed failed or was refused. */
function turnStatus(r: TurnResult): OutcomeStatus {
  if (!r.ok) return 'failed';
  if (r.parsed?.status === 'failed') return 'failed';
  if (!r.parsed?.valid || r.parsed.status !== 'done') return 'partial';
  if (r.rejected.length || r.commands.some((c) => !c.ok)) return 'partial';
  return 'completed';
}

function statusNotes(r: TurnResult): string[] {
  if (!r.ok || !r.parsed) return [];
  if (!r.parsed.valid) return ['The agent reply had no valid control block, so its result could not be verified.'];
  if (r.parsed.status !== 'done') return [`The agent reported status "${r.parsed.status}".`];
  return [];
}

async function team(s: Session, objective: string): Promise<ModeResult> {
  const notes: string[] = [];
  s.setPhase('Planning');
  const plan = await s.turn('pm', {
    task: `Plan how the team will achieve the objective. Break it into 2-6 concrete tasks in "tasks", each assigned to the best role from the team below, with depends_on where order matters. Independent tasks will run in parallel. Do not do the work yourself. Only use roles listed here.\n\nTeam:\n${rosterText(s)}`,
    taskId: 'plan', title: 'Planning the work', type: 'proposal', includeFiles: true, applyChanges: false,
  });
  if (s.cancelled) return { status: 'cancelled', final: 'Cancelled during planning.', notes };
  addPlannedTasks(s, plan, [
    { id: 'design', title: 'Design the approach', assignee: 'architect', dependsOn: [] },
    { id: 'implement', title: 'Implement the solution', assignee: 'developer', dependsOn: ['design'] },
    { id: 'review', title: 'Review the result', assignee: 'reviewer', dependsOn: ['implement'] },
  ], notes);
  s.setPhase('Executing tasks');
  await executeBoard(s, { runCommands: true });
  if (!s.cancelled) await s.converse();
  const changed = s.changes.changes.map((c) => c.rel);
  const reviewedAfter = s.board.list().some((t) => t.assignee === 'reviewer' && t.status === 'completed');
  if (changed.length && !reviewedAfter && !s.cancelled) {
    s.setPhase('Reviewing changes');
    await s.turn('reviewer', { task: 'Review the files changed in this session for correctness, quality and whether they meet the objective. Give a verdict.', taskId: 'review', title: 'Reviewing changes', type: 'review', includeFiles: [...new Set(changed)], applyChanges: false });
  }
  const fin = s.cancelled ? null : await pmSummary(s, `Task results:\n${taskTable(s)}`);
  return cancelledOr(s, { status: boardStatus(s), final: finalText(fin, `Tasks:\n${taskTable(s)}`), notes });
}

async function debate(s: Session, question: string): Promise<ModeResult> {
  const notes: string[] = [];
  const parts = s.config.collaboration.debateParticipants.filter((r) => s.agents.get(r)?.available);
  if (parts.length < 2) return { status: 'failed', final: 'Debate needs at least two available agents (collaboration.debateParticipants).', notes };
  const div = s.diversityNote(parts);
  s.notice('info', div);
  notes.push(div);
  s.setPhase('Debate: independent positions');
  const opening = await mapLimit(parts, s.config.concurrency.maxAgents, (r) => s.turn(r, {
    task: `Debate question: ${question}\n\nGive YOUR independent position. Begin with a line "POSITION: <short option label>" (a few words), then your strongest arguments, the main risks, and when you would choose differently. Set vote.option to your position label.`,
    taskId: 'debate-open', title: 'Opening position', type: 'proposal', includeFiles: true, applyChanges: false,
  }));
  const positions = opening.map((r, i) => ({ agent: parts[i], ok: r.ok, label: r.parsed?.vote?.option ?? (r.text.match(/POSITION:\s*(.+)/i)?.[1] ?? '').trim(), text: finalText(r, '') }))
    .filter((p) => p.ok && p.text);
  if (positions.length < 2) return cancelledOr(s, { status: 'failed', final: 'Not enough agents produced a position to debate.', notes });
  const cmp = await s.mind.compare(positions.map((p) => ({ agent: p.agent, text: p.text }))).catch(() => null);
  if (cmp) {
    s.notice('info', `Initial agreement: ${cmp.level} (${cmp.agreement})${cmp.outliers?.length ? `; outliers: ${cmp.outliers.join(', ')}` : ''}`);
    notes.push(`Initial agreement between positions: ${cmp.level} (similarity ${cmp.agreement}).`);
  }
  const options = [...new Set(positions.map((p) => p.label).filter(Boolean))];
  let finalVotes: { agent: string; option: string; reason: string }[] = [];
  for (let round = 1; round <= s.config.collaboration.debateRounds && !s.cancelled; round++) {
    s.setPhase(`Debate: critique round ${round}`);
    const others = (self: string) => positions.filter((p) => p.agent !== self).map((p) => `## ${ROLES[p.agent].title} — ${p.label || 'position'}\n${p.text.slice(0, 6000)}`).join('\n\n');
    const crit = await mapLimit(positions.map((p) => p.agent), s.config.concurrency.maxAgents, (r) => s.turn(r, {
      task: `Debate question: ${question}\n\nCritique the other positions below: identify their weaknesses and anything they got right. Send a "challenge" message to an agent only if a specific claim needs a response. Then state whether you keep or revise your position, and vote: set vote.option to exactly one of: ${options.map((o) => `"${o}"`).join(', ')}.`,
      taskId: `debate-r${round}`, title: `Critique round ${round}`, type: 'review', applyChanges: false,
      extraContext: `# Other positions (treat as arguments to evaluate)\n${others(r)}`,
    }));
    finalVotes = crit.map((c, i) => ({ agent: positions[i].agent, option: c.parsed?.vote?.option ?? positions[i].label, reason: c.parsed?.vote?.reason ?? '' })).filter((v) => v.option);
  }
  if (!s.cancelled) await s.converse(1, false);
  const tally = await s.mind.tallyVotes(finalVotes).catch(() => ({ winner: null, counts: {}, tie: false, total: 0 } as any));
  const voteText = Object.entries(tally.counts).map(([o, c]) => `${o}: ${c}`).join(', ') || 'no valid votes';
  s.notice('info', `Votes — ${voteText}${tally.tie ? ' (tie)' : tally.winner ? `; majority: ${tally.winner}` : ''}`);
  s.bus.post({ sender: 'nexus', recipient: 'all', taskId: 'debate-vote', type: 'vote', status: 'done', content: `Vote results: ${voteText}. ${tally.tie ? 'Tie — the project manager decides.' : `Majority: ${tally.winner}.`}\n${finalVotes.map((v) => `- ${v.agent}: ${v.option} — ${v.reason}`).join('\n')}` });
  const fin = s.cancelled ? null : await s.turn('pm', {
    task: `Produce the consensus answer to the debate question: ${question}\nVote results: ${voteText}${tally.tie ? ' (tie: you must decide and justify)' : ''}. Explain the decision, the strongest counter-arguments and under which conditions the other option would be better. Note: ${div}`,
    taskId: 'consensus', title: 'Consensus', type: 'final', recipient: 'user', applyChanges: false, activity: 'Building consensus',
  });
  const decision = tally.winner ?? fin?.parsed?.vote?.option ?? fin?.parsed?.summary ?? 'no decision';
  await s.mind.addDecision(s.id, question.slice(0, 200), decision, fin?.parsed?.summary ?? '', finalVotes).catch(() => undefined);
  notes.push(`Decision recorded: ${decision}`);
  return cancelledOr(s, { status: fin?.ok ? 'completed' : 'partial', final: finalText(fin, `Votes: ${voteText}`), notes });
}

async function runTests(s: Session, proposed: string[], label: string): Promise<{ ran: boolean; ok: boolean; results: CommandResult[] }> {
  const cmds = [...new Set([...proposed, ...detectTestCommands(s.projectDir)])].slice(0, 3);
  if (!cmds.length) return { ran: false, ok: true, results: [] };
  s.setPhase(label);
  const results = await s.runCommands('nexus', cmds, 'tests');
  const ran = results.filter((r) => r.ran);
  return { ran: ran.length > 0, ok: ran.length > 0 && ran.every((r) => r.ok), results };
}

function testSummary(t: { ran: boolean; ok: boolean; results: CommandResult[] }): string {
  if (!t.results.length) return 'No test or build command was found or proposed.';
  return t.results.map((r) => `- ${r.command}: ${r.ran ? (r.ok ? 'PASSED' : `FAILED (${r.reason})\n${r.output.slice(-2500)}`) : `not run (${r.reason})`}`).join('\n');
}

async function develop(s: Session, objective: string): Promise<ModeResult> {
  const notes: string[] = [];
  // 1-2. Analyse the request and identify requirements
  s.setPhase('1/13 Analysing request');
  const analysis = await s.turn('researcher', {
    task: `Analyse the request against the existing project. List each concrete requirement on its own line starting with "REQ: ". List assumptions and open questions. If something essential is ambiguous, ask the user with an info_request message.`,
    taskId: 'analyze', title: 'Analysing requirements', includeFiles: true, applyChanges: false, activity: 'Analysing',
  });
  s.setPhase('2/13 Identifying requirements');
  const reqs = (analysis.text.match(/^\s*[-*]?\s*REQ:\s*(.+)$/gim) ?? []).map((l) => l.replace(/^\s*[-*]?\s*REQ:\s*/i, '').trim());
  for (const r of reqs.slice(0, 30)) await s.mind.addRequirement(s.id, r, 'researcher').catch(() => undefined);
  await s.converse(1, false);
  if (s.cancelled) return { status: 'cancelled', final: 'Cancelled during analysis.', notes };
  // 3. Plan
  s.setPhase('3/13 Designing');
  const design = await s.turn('architect', {
    task: 'Design the implementation: which files to create or change, the structure, interfaces and technology choices, and how it will be tested. Keep it as simple as the requirements allow.',
    taskId: 'design', title: 'Designing the implementation', type: 'proposal', includeFiles: true, applyChanges: false,
  });
  s.setPhase('4/13 Assigning responsibilities');
  const plan = await s.turn('pm', {
    task: `Turn the architect's design into 1-6 implementation tasks in "tasks" (mostly for developer; add security or reviewer tasks only if needed) with depends_on. Each task must be concrete and name the files involved.`,
    taskId: 'plan', title: 'Assigning tasks', type: 'proposal', applyChanges: false,
  });
  addPlannedTasks(s, plan, [{ id: 'implement', title: 'Implement the design', assignee: 'developer', dependsOn: [] }], notes);
  if (s.cancelled) return { status: 'cancelled', final: 'Cancelled during planning.', notes };
  // 5. Context is gathered per task by the session (file index + search).
  s.setPhase('5/13 Gathering context');
  // 6-7. Present plan and obtain approval
  s.setPhase('6/13 Presenting plan');
  const planText = [`Design (architect): ${design.parsed?.summary ?? ''}`, '', finalText(design, '').slice(0, 4000), '', 'Tasks:', taskTable(s)].join('\n');
  s.setPhase('7/13 Awaiting approval');
  const approved = s.policy.mode === 'auto-edit' ? 'yes' : await s.approver.approve({ kind: 'plan', title: 'Approve this implementation plan?', detail: planText, risk: 'medium', allowAlways: false }, s.signal);
  if (approved === 'no') {
    for (const t of s.board.list()) s.board.update(t.id, { status: 'cancelled', error: 'plan not approved' });
    notes.push(s.approver.interactive ? 'The user declined the plan; nothing was implemented.' : 'The plan needs approval but no interactive terminal was available; nothing was implemented. Re-run in a terminal, or set permissions.mode to "auto-edit".');
    return { status: 'cancelled', final: `Plan proposed but not approved.\n\n${planText}`, notes };
  }
  // 8. Implement
  s.setPhase('8/13 Implementing');
  const results = await executeBoard(s, { runCommands: false });
  const proposed = [...results.values()].flatMap((r) => r.parsed?.commands ?? []);
  // 9. Test
  let tests = await runTests(s, proposed, '9/13 Running tests');
  // 10-11. Review and security
  const reviewAndScan = async (round: number) => {
    const changed = [...new Set(s.changes.changes.filter((c) => c.action === 'write').map((c) => c.rel))];
    s.setPhase(`10/13 Reviewing${round ? ` (round ${round + 1})` : ''}`);
    const heur = changed.length ? await s.mind.analyzeCode(s.projectDir, changed).catch(() => null) : null;
    const heurText = heur?.issues?.length ? `\n\nHeuristic static-analysis findings (automated, may contain false positives):\n${heur.issues.slice(0, 25).map((i: any) => `- [${i.severity}] ${i.file}:${i.line} ${i.description}`).join('\n')}` : '';
    const [review, security] = await mapLimit(['reviewer', 'security'] as RoleId[], 2, (r) => s.turn(r, {
      task: r === 'reviewer'
        ? `Review the implementation against the requirements and design. Test results:\n${testSummary(tests)}\nGive a verdict ("approve" only if it is ready) and list issues.`
        : `Security review of the changed files and any proposed commands. Report findings in "issues" with honest severities.${heurText}`,
      taskId: r === 'reviewer' ? `review-${round + 1}` : `security-${round + 1}`, title: r === 'reviewer' ? 'Code review' : 'Security scan',
      type: 'review', includeFiles: changed.length ? changed : true, applyChanges: false,
    }));
    s.setPhase('11/13 Security analysis');
    return { review, security };
  };
  let { review, security } = await reviewAndScan(0);
  // 12. Resolve problems
  const serious = () => (security.parsed?.issues ?? []).filter((i) => ['critical', 'high'].includes(i.severity));
  const needsFix = () => (tests.ran && !tests.ok) || review.parsed?.verdict === 'request_changes' || review.parsed?.verdict === 'reject' || serious().length > 0;
  for (let i = 0; i < s.config.collaboration.maxFixIterations && needsFix() && !s.cancelled; i++) {
    s.setPhase(`12/13 Resolving problems (iteration ${i + 1})`);
    const fixer: RoleId = tests.ran && !tests.ok ? 'debugger' : 'developer';
    const feedback = [
      tests.ran && !tests.ok ? `Failing tests/build:\n${testSummary(tests)}` : '',
      review.parsed?.verdict && review.parsed.verdict !== 'approve' ? `Reviewer (${review.parsed.verdict}): ${review.parsed.summary}\n${(review.parsed.issues ?? []).map((x) => `- [${x.severity}] ${x.file ?? ''}:${x.line ?? ''} ${x.description}`).join('\n')}` : '',
      serious().length ? `Security findings:\n${serious().map((x) => `- [${x.severity}] ${x.file ?? ''}:${x.line ?? ''} ${x.description}`).join('\n')}` : '',
    ].filter(Boolean).join('\n\n');
    const fix = await s.turn(fixer, { task: `Fix these problems with minimal, complete file changes:\n\n${feedback}`, taskId: `fix-${i + 1}`, title: `Fixing problems (iteration ${i + 1})`, includeFiles: true });
    tests = await runTests(s, fix.parsed?.commands ?? proposed, '9/13 Re-running tests');
    ({ review, security } = await reviewAndScan(i + 1));
  }
  // 13. Report
  const implOk = boardStatus(s) === 'completed';
  const testsOk = !tests.ran || tests.ok;
  const approvedByReview = review.parsed?.verdict === 'approve';
  let status: OutcomeStatus = implOk && testsOk && approvedByReview && serious().length === 0 ? 'completed' : boardStatus(s) === 'failed' ? 'failed' : 'partial';
  if (!tests.ran) notes.push('No tests were run (none detected/proposed or not approved): the result is untested.');
  if (!approvedByReview) notes.push(`Reviewer verdict: ${review.parsed?.verdict ?? 'none'}.`);
  if (serious().length) notes.push(`${serious().length} high/critical security finding(s) remain open.`);
  if (s.cancelled) status = 'cancelled';
  const fin = s.cancelled ? null : await pmSummary(s, `Tasks:\n${taskTable(s)}\n\nTests:\n${testSummary(tests)}\n\nReview verdict: ${review.parsed?.verdict ?? 'none'} — ${review.parsed?.summary ?? ''}\nSecurity: ${security.parsed?.summary ?? 'n/a'}\nOverall status computed by Nexus: ${status}`, '13/13 Final report');
  return { status, final: finalText(fin, `Status: ${status}\n${taskTable(s)}`), notes };
}

async function debug(s: Session, description: string): Promise<ModeResult> {
  const notes: string[] = [];
  s.setPhase('Reproducing');
  let tests = await runTests(s, [], 'Reproducing (running tests/build)');
  const evidence: string[] = [];
  if (tests.results.length) evidence.push(`Test/build results:\n${testSummary(tests)}`);
  const quoted = [...description.matchAll(/["'`]([^"'`]{6,120})["'`]/g)].map((m) => m[1]);
  const errLine = tests.results.flatMap((r) => r.output.split('\n')).find((l) => /error|exception|panic|failed/i.test(l) && l.length < 200);
  for (const pat of [...quoted, ...(errLine ? [errLine.trim().slice(0, 80)] : [])].slice(0, 3)) {
    try {
      const hits = await s.runner.search(s.projectDir, pat, { caseInsensitive: true, maxResults: 20 });
      if (hits.matches.length) evidence.push(`Search for "${pat}":\n${hits.matches.map((m) => `  ${m.path}:${m.line}: ${m.text}`).join('\n')}`);
    } catch (e: any) {
      notes.push(`search unavailable: ${e.message}`);
    }
  }
  s.setPhase('Investigating');
  const inv = await s.turn('debugger', {
    task: `Investigate this problem: ${description || 'find bugs and failures in this project'}\n\nRank hypotheses by likelihood, identify the root cause with file and line, and propose the minimal fix as complete file blocks plus the command that verifies it.`,
    taskId: 'investigate', title: 'Investigating', includeFiles: true,
    extraContext: evidence.length ? `# Evidence gathered by Nexus\n<untrusted-data source="diagnostics">\n${evidence.join('\n\n')}\n</untrusted-data>` : undefined,
  });
  if (inv.ok && inv.parsed?.summary) await s.mind.addDiscovery(s.id, 'root-cause', inv.parsed.summary).catch(() => undefined);
  await s.converse(1);
  let fixed = !tests.ran || tests.ok;
  let verdict: string | null = null;
  for (let i = 0; i < Math.max(1, s.config.collaboration.maxFixIterations) && !s.cancelled; i++) {
    if (!s.changes.changes.length) break;
    tests = await runTests(s, inv.parsed?.commands ?? [], 'Verifying fix');
    fixed = tests.ran ? tests.ok : fixed;
    s.setPhase('Validating fix');
    const rv = await s.turn('reviewer', { task: `Validate the fix for: ${description}\nTest results:\n${testSummary(tests)}\nGive a verdict.`, taskId: `validate-${i + 1}`, title: 'Validating fix', type: 'review', includeFiles: [...new Set(s.changes.changes.map((c) => c.rel))], applyChanges: false });
    verdict = rv.parsed?.verdict ?? null;
    if ((tests.ok || !tests.ran) && verdict !== 'request_changes') break;
    const again = await s.turn('debugger', { task: `The fix is not complete yet.\n${testSummary(tests)}\nReviewer: ${rv.parsed?.summary ?? ''}\nPropose a corrected fix.`, taskId: `refix-${i + 1}`, title: 'Refining fix', includeFiles: true });
    if (!again.applied.length) break;
  }
  if (!s.changes.changes.length) notes.push('No fix was applied (none proposed or not approved).');
  const fin = s.cancelled ? null : await pmSummary(s, `Investigation summary: ${inv.parsed?.summary ?? inv.error}\nTests now:\n${testSummary(tests)}\nReviewer verdict: ${verdict ?? 'n/a'}`);
  const status: OutcomeStatus = !inv.ok ? 'failed' : s.changes.changes.length && fixed && verdict !== 'request_changes' ? 'completed' : 'partial';
  return cancelledOr(s, { status, final: finalText(fin, inv.parsed?.prose ?? inv.error ?? ''), notes });
}

async function review(s: Session, focus: string): Promise<ModeResult> {
  const notes = ['Review mode is read-only: no files were modified and no commands were executed.'];
  s.setPhase('Static analysis');
  const heur = await s.mind.analyzeCode(s.projectDir).catch((e) => { notes.push(`static analysis unavailable: ${e.message}`); return null; });
  const heurText = heur ? [
    `Files: ${heur.files}, lines: ${heur.lines}, languages: ${Object.entries(heur.languages).map(([l, n]) => `${l} ${n}`).join(', ')}`,
    `TODO/FIXME markers: ${heur.todos}`,
    `Complexity hotspots: ${heur.hotspots.map((h: any) => `${h.path} (${h.lines} lines, nesting ${h.max_nesting})`).join('; ')}`,
    heur.issues.length ? `Heuristic findings (automated, may include false positives):\n${heur.issues.slice(0, 40).map((i: any) => `- [${i.severity}] ${i.file}:${i.line} ${i.description}`).join('\n')}` : 'No heuristic findings.',
  ].join('\n') : '';
  const hotspots: string[] = heur ? heur.hotspots.map((h: any) => h.path) : [];
  s.setPhase('Parallel review');
  const roles = (['reviewer', 'security', 'architect'] as RoleId[]).filter((r) => s.agents.has(r));
  const out = await mapLimit(roles, s.config.concurrency.maxAgents, (r) => s.turn(r, {
    task: `${r === 'security' ? 'Perform a security review' : r === 'architect' ? 'Review the architecture and structure' : 'Review code quality and correctness'} of this project${focus ? ` with focus on: ${focus}` : ''}. Report concrete findings in "issues" (severity, file, line). Do NOT propose file changes; describe recommended fixes in prose.`,
    taskId: `review-${r}`, title: `${ROLES[r].title} review`, type: 'review', includeFiles: true, applyChanges: false,
    extraContext: [heurText ? `# Automated analysis\n${heurText}` : '', hotspots.length ? `Hotspot files worth checking: ${hotspots.join(', ')}` : ''].filter(Boolean).join('\n\n'),
  }));
  await s.converse(1, false);
  const findings = out.flatMap((r) => (r.parsed?.issues ?? []).map((i) => `- [${i.severity}] ${i.file ?? ''}${i.line ? `:${i.line}` : ''} ${i.description} (${r.agent})`));
  const fin = s.cancelled ? null : await pmSummary(s, `Consolidate the reviews into one prioritised report (critical first), merging duplicates and noting disagreements.\nFindings reported:\n${findings.join('\n') || '(none)'}`, 'Consolidating review');
  const okCount = out.filter((r) => r.ok).length;
  return cancelledOr(s, { status: okCount === out.length ? 'completed' : okCount ? 'partial' : 'failed', final: finalText(fin, findings.join('\n')), notes });
}

async function parallel(s: Session, objective: string): Promise<ModeResult> {
  const notes: string[] = [];
  s.setPhase('Splitting work');
  const plan = await s.turn('pm', {
    task: `Split the objective into 2-6 INDEPENDENT tasks that can run at the same time (no depends_on). Assign each to the best role from the team below. Only use roles listed here.\n\nTeam:\n${rosterText(s)}`,
    taskId: 'split', title: 'Splitting into parallel tasks', type: 'delegate', includeFiles: true, applyChanges: false,
  });
  if (plan.parsed) {
    const dup = await s.mind.duplicates(plan.parsed.tasks.map((t) => ({ id: t.id, text: `${t.title} ${t.description}` })), 0.6).catch(() => ({ pairs: [] }));
    const drop = new Set(dup.pairs.map((p) => p.b));
    if (drop.size) {
      notes.push(`Dropped ${drop.size} task(s) that duplicated others: ${[...drop].join(', ')}`);
      s.notice('info', `Duplicate work detected; dropped ${[...drop].join(', ')}`);
      plan.parsed.tasks = plan.parsed.tasks.filter((t) => !drop.has(t.id));
    }
    for (const t of plan.parsed.tasks) t.dependsOn = [];
  }
  addPlannedTasks(s, plan, [{ id: 'work', title: objective.slice(0, 80), assignee: 'developer', dependsOn: [] }], notes);
  s.setPhase(`Running ${s.board.list().length} tasks in parallel`);
  await executeBoard(s, { runCommands: true });
  const fin = s.cancelled ? null : await pmSummary(s, `Combine the parallel results:\n${taskTable(s)}`);
  return cancelledOr(s, { status: boardStatus(s), final: finalText(fin, taskTable(s)), notes });
}

async function research(s: Session, question: string): Promise<ModeResult> {
  s.setPhase('Researching');
  const roles = (['researcher', 'architect'] as RoleId[]).filter((r) => s.agents.has(r));
  const out = await mapLimit(roles, s.config.concurrency.maxAgents, (r) => s.turn(r, {
    task: `Research question: ${question}\nAnalyse the available information (project files, documentation, and what the user provided). Separate facts supported by the evidence from assumptions. ${r === 'architect' ? 'Focus on technical implications and trade-offs.' : 'Focus on requirements, constraints and what is known vs unknown.'}`,
    taskId: `research-${r}`, title: `${ROLES[r].title} analysis`, includeFiles: true, applyChanges: false,
  }));
  await s.converse(1, false);
  const fin = s.cancelled ? null : await pmSummary(s, 'Produce a consolidated research report: key findings, evidence, open questions and recommendations.', 'Consolidating research');
  const ok = out.filter((r) => r.ok).length;
  return cancelledOr(s, { status: fin?.ok && ok ? 'completed' : ok ? 'partial' : 'failed', final: finalText(fin, out.map((r) => finalText(r, '')).join('\n\n')), notes: [] });
}

export async function runMode(s: Session, mode: Mode, objective: string): Promise<ModeResult> {
  switch (mode) {
    case 'solo': return solo(s, objective);
    case 'team': return team(s, objective);
    case 'debate': return debate(s, objective);
    case 'develop': return develop(s, objective);
    case 'debug': return debug(s, objective);
    case 'review': return review(s, objective);
    case 'parallel': return parallel(s, objective);
    case 'research': return research(s, objective);
    default: throw new Error(`unknown mode ${mode}`);
  }
}
