import type { NexusConfig, ProviderId } from '../core/config';
import type { ProcessRunner } from '../core/runner';

/** How using this provider is paid for. Nexus never silently uses a paid API key. */
export type Billing = 'subscription' | 'free-local' | 'paid-api' | 'unknown';

/** What we actually verified about the adapter, reported truthfully by `nexus providers`. */
export type Verification =
  | 'integration-tested' // exercised end-to-end against the real, logged-in CLI
  | 'flags-verified' // flags/event format checked against the real CLI's --help/source; not run logged in
  | 'test-double'; // the mock provider used only by automated tests

export interface ProviderStatus {
  id: ProviderId;
  name: string;
  installed: boolean;
  binary: string | null;
  version: string | null;
  auth: 'subscription' | 'local' | 'api-key' | 'cloud-credentials' | 'not-logged-in' | 'unknown';
  billing: Billing;
  usable: boolean;
  reason: string;
  verification: Verification;
  /** Models this provider is known to accept: installed models (Ollama) or the CLI's documented aliases. */
  models?: string[];
  model?: string | null;
}

export type StreamEvent =
  | { type: 'text'; text: string }
  | { type: 'model'; model: string }
  | { type: 'usage'; status: 'ok' | 'warning' | 'limited'; message: string; resetsAt?: number; utilization?: number }
  /** Token counts exactly as the CLI reported them (never estimated here). costUsd is the CLI's API-equivalent figure. */
  | { type: 'tokens'; input?: number; output?: number; cached?: number; costUsd?: number }
  | { type: 'error'; message: string }
  | { type: 'final'; text?: string; isError?: boolean };

export interface Invocation {
  cmd: string;
  args: string[];
  stdin?: string;
  env: Record<string, string>;
}

export interface ProviderRequest {
  systemPrompt: string;
  prompt: string;
  cwd: string;
  model?: string | null;
}

export interface LineParser {
  (line: string, stream: 'stdout' | 'stderr'): StreamEvent[];
}

export interface Provider {
  readonly id: ProviderId;
  readonly name: string;
  readonly binaryName: string;
  detect(runner: ProcessRunner, config: NexusConfig): Promise<ProviderStatus>;
  invocation(req: ProviderRequest, binary: string, config: NexusConfig): Invocation;
  parser(): LineParser;
}
