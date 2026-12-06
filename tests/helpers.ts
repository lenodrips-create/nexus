import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { defaultConfig, NexusConfig } from '../src/core/config';
import { Mind } from '../src/core/mind';
import { coreBinary } from '../src/core/paths';
import { NodeRunner, ProcessRunner, RustCore } from '../src/core/runner';
import type { ApprovalAnswer, ApprovalRequest, Approver } from '../src/orchestrator/session';
import { detectAll } from '../src/providers/registry';
import type { ProviderStatus } from '../src/providers/types';

// Tests always use an isolated data directory and the clearly-labelled mock provider.
export const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-test-home-'));
process.env.NEXUS_HOME = TEST_HOME;
process.env.NEXUS_ENABLE_MOCK = '1';

export function tmpDir(prefix = 'nexus-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function testConfig(patch?: (c: NexusConfig) => void): NexusConfig {
  const c = defaultConfig();
  c.defaultProvider = 'mock';
  for (const k of Object.keys(c.providers) as (keyof NexusConfig['providers'])[]) {
    if (typeof c.providers[k] === 'object') (c.providers[k] as any).enabled = false;
  }
  c.timeouts.agentTurnSeconds = 20;
  c.timeouts.stallSeconds = 10;
  c.timeouts.commandSeconds = 20;
  c.memory.contextBudgetChars = 8000;
  patch?.(c);
  return c;
}

export async function makeRunner(kind: 'rust' | 'node' = 'rust', max = 3): Promise<ProcessRunner> {
  if (kind === 'rust') {
    if (!fs.existsSync(coreBinary())) throw new Error(`nexus-core not built at ${coreBinary()} — run npm run build:rust`);
    return new RustCore(coreBinary(), max).start();
  }
  return new NodeRunner(max);
}

export async function makeMind(): Promise<Mind> {
  return new Mind(path.join(tmpDir('nexus-db-'), 'memory.db')).start();
}

export async function mockProviders(runner: ProcessRunner, config: NexusConfig): Promise<ProviderStatus[]> {
  return detectAll(runner, config, ['mock']);
}

/** Approver for tests: answers from a queue (default answer when empty) and records every request. */
export class ScriptedApprover implements Approver {
  readonly interactive: boolean;
  readonly requests: ApprovalRequest[] = [];
  readonly questions: string[] = [];
  constructor(private answers: ApprovalAnswer[] = [], private fallback: ApprovalAnswer = 'yes', interactive = true, private reply: string | null = 'Developers') {
    this.interactive = interactive;
  }
  async approve(req: ApprovalRequest): Promise<ApprovalAnswer> {
    this.requests.push(req);
    return this.answers.shift() ?? this.fallback;
  }
  async ask(q: string): Promise<string | null> {
    this.questions.push(q);
    return this.reply;
  }
}
