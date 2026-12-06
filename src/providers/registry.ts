import type { NexusConfig, ProviderId } from '../core/config';
import type { ProcessRunner, RunResult } from '../core/runner';
import { ClaudeProvider } from './claude';
import { CodexProvider } from './codex';
import { GeminiProvider } from './gemini';
import { CopilotProvider, MockProvider, OllamaProvider } from './others';
import type { Provider, ProviderRequest, ProviderStatus, StreamEvent } from './types';

/** Preference order when no default provider is configured. */
export const PROVIDER_PRIORITY: ProviderId[] = ['claude', 'codex', 'gemini', 'copilot', 'ollama'];

/**
 * Model names each CLI documents itself, checked against its --help:
 *   claude --help: "Use an alias for the latest model (e.g. 'fable', 'opus', or 'sonnet') or a model's full name."
 *   copilot --help: "--model <model>  Set the AI model to use (use 'auto' to let Copilot pick automatically)"
 * Codex and Gemini list no names in their help, so none are invented here; type one, or add your own
 * with `nexus models add <provider> <model>`. Ollama's list is the models actually installed.
 */
export const DOCUMENTED_MODELS: Partial<Record<ProviderId, string[]>> = {
  claude: ['opus', 'sonnet', 'fable'],
  copilot: ['auto'],
  mock: ['mock-a', 'mock-b'],
};

/** Every model worth offering for a provider: installed (Ollama), documented aliases, then your own list. */
export function knownModels(id: string, config: NexusConfig, status?: ProviderStatus): string[] {
  const own = (config.providers as any)[id]?.models ?? [];
  return [...new Set<string>([...(status?.models ?? []), ...(DOCUMENTED_MODELS[id as ProviderId] ?? []), ...own])];
}

export function mockEnabled(): boolean {
  return process.env.NEXUS_ENABLE_MOCK === '1';
}

export function allProviders(): Provider[] {
  const list: Provider[] = [new ClaudeProvider(), new CodexProvider(), new GeminiProvider(), new CopilotProvider(), new OllamaProvider()];
  if (mockEnabled()) list.push(new MockProvider());
  return list;
}

export function getProvider(id: ProviderId): Provider | undefined {
  return allProviders().find((p) => p.id === id);
}

export async function detectAll(runner: ProcessRunner, config: NexusConfig, only?: ProviderId[]): Promise<ProviderStatus[]> {
  const list = allProviders().filter((p) => !only || only.includes(p.id));
  return Promise.all(
    list.map(async (p) => {
      try {
        return await p.detect(runner, config);
      } catch (e: any) {
        return {
          id: p.id, name: p.name, installed: false, binary: null, version: null, auth: 'unknown', billing: 'unknown',
          usable: false, reason: `detection failed: ${e.message}`, verification: 'flags-verified',
        } as ProviderStatus;
      }
    }),
  );
}

export function pickDefault(statuses: ProviderStatus[], config: NexusConfig): ProviderStatus | null {
  const usable = statuses.filter((s) => s.usable);
  if (config.defaultProvider) {
    const d = usable.find((s) => s.id === config.defaultProvider);
    if (d) return d;
  }
  if (mockEnabled()) {
    const m = usable.find((s) => s.id === 'mock');
    if (m) return m;
  }
  for (const id of PROVIDER_PRIORITY) {
    const s = usable.find((x) => x.id === id);
    if (s) return s;
  }
  return null;
}

export interface ProviderRunResult {
  text: string;
  ok: boolean;
  error: string | null;
  limited: boolean;
  limitMessage: string | null;
  model: string | null;
  /** Token counts reported by the CLI, or null when it reports none. */
  tokens: { input: number | null; output: number | null; cached: number | null; costUsd: number | null } | null;
  durationMs: number;
  exit: RunResult;
  stderrTail: string[];
}

export interface ProviderRunOptions {
  timeoutMs: number;
  stallMs: number;
  signal?: AbortSignal;
  onText?(delta: string): void;
  onUsage?(ev: Extract<StreamEvent, { type: 'usage' }>): void;
  onStalled?(idleMs: number): void;
  onQueued?(): void;
  onStarted?(pid: number): void;
}

/** Execute one request through a provider's official CLI, streaming text as it arrives. */
export async function runProvider(provider: Provider, status: ProviderStatus, runner: ProcessRunner, config: NexusConfig, req: ProviderRequest, opts: ProviderRunOptions): Promise<ProviderRunResult> {
  if (!status.usable || !status.binary) {
    throw new Error(`${provider.name} is not available: ${status.reason}`);
  }
  const inv = provider.invocation(req, status.binary, config);
  const parse = provider.parser();
  let text = '';
  let finalText: string | undefined;
  let error: string | null = null;
  let limited = false;
  let limitMessage: string | null = null;
  // the model the CLI reports wins; until then, the one requested (role, then provider setting), then the detected default
  let model: string | null = req.model ?? (config.providers as any)[provider.id]?.model ?? status.model ?? null;
  const stderrTail: string[] = [];
  let tokens: ProviderRunResult['tokens'] = null;
  const started = Date.now();
  const handle = (events: StreamEvent[]) => {
    for (const ev of events) {
      switch (ev.type) {
        case 'text': text += ev.text; opts.onText?.(ev.text); break;
        case 'model': model = ev.model; break;
        case 'usage':
          if (ev.status === 'limited') { limited = true; limitMessage = ev.message; }
          opts.onUsage?.(ev);
          break;
        case 'tokens': {
          const t = tokens ?? { input: null, output: null, cached: null, costUsd: null };
          const add = (a: number | null, b: number | undefined) => (b === undefined ? a : (a ?? 0) + b);
          tokens = { input: add(t.input, ev.input), output: add(t.output, ev.output), cached: add(t.cached, ev.cached), costUsd: add(t.costUsd, ev.costUsd) };
          break;
        }
        case 'error': error = ev.message; break;
        case 'final': if (ev.text) finalText = ev.text; break;
      }
    }
  };
  const exit = await runner.run(
    {
      cmd: inv.cmd, args: inv.args, cwd: req.cwd, env: inv.env, stdin: inv.stdin,
      timeoutMs: opts.timeoutMs, stallMs: opts.stallMs, stallKillMs: Math.max(opts.stallMs * 3, opts.stallMs + 60000),
      maxOutputBytes: 32 * 1024 * 1024,
    },
    {
      onStdout: (l) => handle(parse(l, 'stdout')),
      onStderr: (l) => {
        stderrTail.push(l);
        if (stderrTail.length > 15) stderrTail.shift();
        handle(parse(l, 'stderr'));
      },
      onStalled: opts.onStalled,
      onQueued: opts.onQueued,
      onStarted: opts.onStarted,
    },
    opts.signal,
  );
  if (!text.trim() && finalText) text = finalText;
  let ok = exit.code === 0 && !error && !exit.timedOut && !exit.cancelled && text.trim().length > 0;
  if (!ok && !error) {
    if (exit.error) error = exit.error;
    else if (exit.cancelled) error = 'cancelled';
    else if (exit.timedOut) error = `timed out after ${Math.round(opts.timeoutMs / 1000)}s`;
    else if (exit.stalled) error = 'stopped: no output for too long (stalled)';
    else if (exit.code !== 0) error = `exited with code ${exit.code}${stderrTail.length ? `: ${stderrTail.slice(-3).join(' | ').slice(0, 400)}` : ''}`;
    else error = 'returned an empty response';
  }
  if (limited) ok = false;
  return { text, ok, error, limited, limitMessage, model, tokens, durationMs: Date.now() - started, exit, stderrTail };
}
