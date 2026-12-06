import * as fs from 'node:fs';
import * as path from 'node:path';
import { loadConfig, NexusConfig, ProviderId } from '../core/config';
import { Mind } from '../core/mind';
import { ensureHomeDirs, homePaths } from '../core/paths';
import { createRunner, ProcessRunner } from '../core/runner';
import { Caps, detectCaps } from '../interface/ansi';
import { detectAll } from '../providers/registry';
import type { ProviderStatus } from '../providers/types';

export interface AppContext {
  config: NexusConfig;
  configSources: string[];
  runner: ProcessRunner;
  mind: Mind;
  providers: ProviderStatus[];
  caps: Caps;
  projectDir: string;
  warnings: string[];
  close(): Promise<void>;
}

export interface ContextOptions {
  projectDir: string;
  detect?: boolean;
  onlyProviders?: ProviderId[];
  configOverrides?: (c: NexusConfig) => void;
  plain?: boolean;
}

/** Start the Rust core and Python service and detect providers. */
export async function createContext(opts: ContextOptions): Promise<AppContext> {
  ensureHomeDirs();
  const projectDir = path.resolve(opts.projectDir);
  const { config, sources } = loadConfig(fs.existsSync(projectDir) ? projectDir : undefined);
  opts.configOverrides?.(config);
  const warnings: string[] = [];
  const runner = await createRunner(config.concurrency.maxAgents, (w) => warnings.push(w));
  let mind: Mind;
  try {
    mind = await new Mind(homePaths().memoryDb).start();
  } catch (e: any) {
    await runner.close();
    throw new Error(`the Python intelligence service could not start (${e.message}). Run \`nexus doctor\`.`);
  }
  const providers = opts.detect === false ? [] : await detectAll(runner, config, opts.onlyProviders);
  const caps = detectCaps(process.env, !!process.stdout.isTTY && !opts.plain, config.theme);
  if (config.memory.enabled) mind.pruneSessions(config.memory.retainSessions).catch(() => undefined);
  return {
    config, configSources: sources, runner, mind, providers, caps, projectDir, warnings,
    async close() {
      await Promise.allSettled([runner.cancelAll()]);
      await Promise.allSettled([mind.close(), runner.close()]);
    },
  };
}

/** Pidfiles let `nexus status` and `nexus stop` find running sessions. */
export function writePidfile(info: Record<string, unknown>): () => void {
  const file = path.join(homePaths().run, `${process.pid}.json`);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, startedAt: Date.now(), ...info }));
  } catch { /* non-fatal */ }
  const remove = () => { try { fs.rmSync(file, { force: true }); } catch { /* ignore */ } };
  process.on('exit', remove);
  return remove;
}

export function runningInstances(): { pid: number; startedAt: number; mode?: string; sessionId?: string; projectDir?: string; command?: string }[] {
  const dir = homePaths().run;
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    try {
      const info = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      process.kill(info.pid, 0); // throws if not running
      out.push(info);
    } catch {
      fs.rmSync(path.join(dir, f), { force: true }); // stale
    }
  }
  return out;
}
