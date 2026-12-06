import { JsonlClient } from './jsonl';
import { homePaths, pythonBinary, pythonService } from './paths';

export interface ParsedResponse {
  valid: boolean;
  errors: string[];
  status: 'done' | 'in_progress' | 'needs_input' | 'blocked' | 'failed';
  summary: string;
  prose: string;
  messages: { to: string; type: string; content: string; files: string[] }[];
  files: { path: string; content: string }[];
  deletes: string[];
  commands: string[];
  vote: { option: string; reason: string } | null;
  verdict: 'approve' | 'request_changes' | 'reject' | null;
  tasks: { id: string; title: string; description: string; assignee: string | null; dependsOn: string[] }[];
  issues: { severity: string; file: string | null; line: number | null; description: string }[];
  confidence: number | null;
  has_control_block: boolean;
}

export interface SessionRecord {
  id: string;
  name: string;
  mode: string;
  project_dir: string;
  objective: string;
  status: string;
  summary: string;
  providers: string[];
  created_at: number;
  updated_at: number;
  message_count?: number;
  messages?: any[];
  tasks?: any[];
  decisions?: any[];
  requirements?: any[];
  discoveries?: any[];
  file_refs?: any[];
}

export interface UsageRow {
  session_id: string;
  mode: string;
  role: string;
  provider: string;
  model: string;
  ok: boolean;
  limited: boolean;
  duration_ms: number;
  prompt_chars: number;
  reply_chars: number;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_tokens: number | null;
  cost_usd: number | null;
}

export interface UsageGroup {
  key: string;
  turns: number; ok: number; failed: number; limited: number;
  duration_ms: number; prompt_chars: number; reply_chars: number;
  input_tokens: number; output_tokens: number; cached_tokens: number; tokens: number;
  tokens_known: number; estimated_tokens: number; cost_usd: number; cost_known: number;
  share: number; success_rate: number; avg_seconds: number;
}

export interface UsageReport {
  days: number | null;
  since: number | null;
  totals: UsageGroup;
  by_model: UsageGroup[];
  by_provider: UsageGroup[];
  by_role: UsageGroup[];
  by_day: UsageGroup[];
  by_session: UsageGroup[];
  limits: { provider: string; status: string; message: string; utilization: number | null; resets_at: number | null; created_at: number }[];
  findings: string[];
}

/** Typed client for the Python intelligence service (python/service.py). */
export class Mind {
  private client: JsonlClient;

  constructor(dbPath = homePaths().memoryDb) {
    this.client = new JsonlClient('nexus-mind', pythonBinary(), [pythonService(), '--db', dbPath], {
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' },
    });
  }

  async start(): Promise<this> {
    await this.client.start(20000);
    return this;
  }

  get pid() {
    return this.client.pid;
  }

  call<T = any>(method: string, params: unknown = {}, timeoutMs = 60000): Promise<T> {
    return this.client.request<T>(method, params, timeoutMs);
  }

  ping() { return this.call('ping', {}, 10000); }
  createSession(p: { name: string; mode: string; project_dir: string; objective: string; providers: string[] }) {
    return this.call<SessionRecord>('session.create', p);
  }
  updateSession(id: string, fields: Partial<Pick<SessionRecord, 'status' | 'summary' | 'mode' | 'objective' | 'name'>>) {
    return this.call<SessionRecord>('session.update', { id, ...fields });
  }
  getSession(id: string, includeMessages = true) { return this.call<SessionRecord | null>('session.get', { id, include_messages: includeMessages }); }
  listSessions(limit = 50, query?: string) { return this.call<SessionRecord[]>('session.list', { limit, query }); }
  deleteSession(id: string) { return this.call<{ deleted: boolean }>('session.delete', { id }); }
  exportSession(id: string, format: 'md' | 'json', path?: string) { return this.call<{ path?: string; text?: string; bytes?: number }>('session.export', { id, format, path }); }
  pruneSessions(keep: number) { return this.call<{ pruned: number }>('session.prune', { keep }); }
  addMessage(sessionId: string, message: unknown) { return this.call('message.add', { session_id: sessionId, message }); }
  upsertTask(sessionId: string, task: unknown) { return this.call('task.upsert', { session_id: sessionId, task }); }
  addDecision(sessionId: string, title: string, decision: string, rationale = '', votes?: unknown) {
    return this.call('decision.add', { session_id: sessionId, title, decision, rationale, votes });
  }
  addRequirement(sessionId: string, text: string, source = 'user') { return this.call('requirement.add', { session_id: sessionId, text, source }); }
  addDiscovery(sessionId: string, kind: string, content: string, file?: string) { return this.call('discovery.add', { session_id: sessionId, kind, content, file }); }
  addFileRef(sessionId: string, path: string, action: string, note = '') { return this.call('file_ref.add', { session_id: sessionId, path, action, note }); }
  recordUsage(row: UsageRow) { return this.call('usage.record', { row }); }
  recordLimit(provider: string, status: string, message: string, utilization?: number, resetsAt?: number) {
    return this.call('usage.limit', { provider, status, message, utilization, resets_at: resetsAt });
  }
  usageReport(opts: { days?: number; sessionId?: string; projectDir?: string; names?: Record<string, string> } = {}) {
    return this.call<UsageReport>('usage.report', { days: opts.days, session_id: opts.sessionId, project_dir: opts.projectDir, names: opts.names });
  }
  clearUsage() { return this.call<{ deleted: number }>('usage.clear'); }
  search(query: string, limit = 20) { return this.call<any[]>('memory.search', { query, limit }); }
  stats() { return this.call('memory.stats'); }
  preferences() { return this.call<Record<string, unknown>>('preference.list'); }
  setPreference(key: string, value: unknown) { return this.call('preference.set', { key, value }); }
  contextBuild(sessionId: string, budgetChars: number, recent: number) {
    return this.call<{ text: string; original_chars: number; compressed_chars: number; ratio: number }>('context.build', { session_id: sessionId, budget_chars: budgetChars, recent });
  }
  analyzeResponse(text: string) { return this.call<ParsedResponse>('analyze.response', { text }); }
  compare(proposals: { agent: string; text: string }[]) { return this.call('analyze.compare', { proposals }); }
  tallyVotes(votes: { agent: string; option: string }[]) {
    return this.call<{ winner: string | null; counts: Record<string, number>; tie: boolean; leaders?: string[]; total: number }>('analyze.votes', { votes });
  }
  duplicates(items: { id: string; text: string }[], threshold = 0.6) { return this.call<{ pairs: { a: string; b: string; similarity: number }[] }>('analyze.duplicates', { items, threshold }); }
  analyzeCode(root: string, paths?: string[]) { return this.call('analyze.code', { root, paths }, 120000); }
  indexUpdate(root: string) { return this.call('index.update', { root }, 120000); }
  indexQuery(root: string, query: string, limit = 12) { return this.call<{ path: string; score: number; lines: number; symbols: string[] }[]>('index.query', { root, query, limit }); }
  overview(root: string) { return this.call<{ text: string; files: number; languages: Record<string, number> }>('index.overview', { root }, 120000); }
  summarize(text: string, maxSentences = 4) { return this.call<{ summary: string }>('summarize', { text, max_sentences: maxSentences }); }

  async close(): Promise<void> {
    await this.client.close(3000);
  }
}
