import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { NexusConfig } from '../core/config';
import { NEXUS_ROOT } from '../core/paths';
import { capture, ProcessRunner } from '../core/runner';
import { childEnv, detectLimit, locate, plainTextParser, versionFrom } from './base';
import type { Invocation, LineParser, Provider, ProviderRequest, ProviderStatus, StreamEvent } from './types';

/**
 * Ollama (`ollama`): free, local models. No account or subscription involved.
 * `ollama list` enumerates installed models; `ollama run <model> --nowordwrap`
 * reads the prompt from stdin and streams plain text.
 */
export class OllamaProvider implements Provider {
  readonly id = 'ollama' as const;
  readonly name = 'Ollama (local)';
  readonly binaryName = 'ollama';

  async detect(runner: ProcessRunner, config: NexusConfig): Promise<ProviderStatus> {
    const base: ProviderStatus = {
      id: this.id, name: this.name, installed: false, binary: null, version: null, auth: 'local',
      billing: 'free-local', usable: false, reason: '', verification: 'flags-verified', model: config.providers.ollama.model,
    };
    const bin = locate(this.binaryName);
    if (!bin) return { ...base, reason: 'not installed (optional) — brew install ollama, then `ollama pull llama3.2`' };
    base.installed = true;
    base.binary = bin;
    const env = childEnv(config);
    const v = await capture(runner, bin, ['--version'], { env, timeoutMs: 15000 });
    base.version = versionFrom(v.stdout + v.stderr);
    const list = await capture(runner, bin, ['list'], { env, timeoutMs: 15000 });
    if (list.result.code !== 0) return { ...base, reason: 'installed but the Ollama server is not running — start the Ollama app or `ollama serve`' };
    const models = list.stdout.split('\n').slice(1).map((l) => l.split(/\s+/)[0]).filter(Boolean);
    base.models = models;
    if (!models.length) return { ...base, reason: 'no local models — run `ollama pull llama3.2`' };
    const wanted = config.providers.ollama.model;
    if (wanted && !models.some((m) => m === wanted || m.split(':')[0] === wanted)) {
      return { ...base, reason: `configured model "${wanted}" is not installed (have: ${models.join(', ')})` };
    }
    base.model = wanted ?? models[0];
    return { ...base, usable: config.providers.ollama.enabled, reason: config.providers.ollama.enabled ? `${models.length} local model(s); using ${base.model}` : 'disabled in config' };
  }

  invocation(req: ProviderRequest, binary: string, config: NexusConfig): Invocation {
    const model = req.model ?? config.providers.ollama.model ?? 'llama3.2';
    return {
      cmd: binary,
      args: ['run', model, '--nowordwrap', ...config.providers.ollama.extraArgs],
      stdin: `${req.systemPrompt}\n\n---\n\n${req.prompt}\n`,
      env: childEnv(config),
    };
  }

  parser(): LineParser {
    return plainTextParser();
  }
}

/**
 * GitHub Copilot CLI (`copilot`), using a GitHub Copilot subscription.
 * Verified against Copilot CLI 1.0.x `--help`: `copilot -p <prompt> -s --no-color
 * --no-ask-user` prints only the agent response. No tool permissions are granted,
 * so it cannot modify files or run commands on its own.
 * There is no documented non-interactive auth-status command, so login is
 * confirmed by the first request; detection reports what it can.
 */
export class CopilotProvider implements Provider {
  readonly id = 'copilot' as const;
  readonly name = 'GitHub Copilot CLI';
  readonly binaryName = 'copilot';

  async detect(runner: ProcessRunner, config: NexusConfig): Promise<ProviderStatus> {
    const base: ProviderStatus = {
      id: this.id, name: this.name, installed: false, binary: null, version: null, auth: 'unknown',
      billing: 'subscription', usable: false, reason: '', verification: 'flags-verified', model: config.providers.copilot.model,
    };
    const bin = locate(this.binaryName);
    if (!bin) return { ...base, reason: 'not installed (optional) — npm install -g @github/copilot, then run `copilot` and /login' };
    base.installed = true;
    base.binary = bin;
    const v = await capture(runner, bin, ['--version'], { env: childEnv(config), timeoutMs: 20000 });
    base.version = versionFrom(v.stdout + v.stderr);
    const cfgDir = path.join(os.homedir(), '.copilot');
    const hasLogin = fs.existsSync(path.join(cfgDir, 'config.json')) || !!process.env.GH_TOKEN || !!process.env.GITHUB_TOKEN;
    if (!hasLogin) return { ...base, auth: 'not-logged-in', reason: 'no Copilot login found — run `copilot` and use /login' };
    const enabled = config.providers.copilot.enabled;
    return { ...base, usable: enabled, reason: enabled ? 'login found (confirmed on first request; uses Copilot premium requests)' : 'disabled in config' };
  }

  invocation(req: ProviderRequest, binary: string, config: NexusConfig): Invocation {
    const model = req.model ?? config.providers.copilot.model;
    const args = ['-p', `${req.systemPrompt}\n\n---\n\n${req.prompt}`, '-s', '--no-color', '--no-ask-user', '--no-auto-update'];
    if (model) args.push('--model', model);
    args.push(...config.providers.copilot.extraArgs);
    return { cmd: binary, args, env: childEnv(config) };
  }

  parser(): LineParser {
    return plainTextParser();
  }
}

/**
 * MOCK PROVIDER — FOR AUTOMATED TESTS ONLY.
 * Runs tests/fixtures/mock-agent.js, a deterministic script that is NOT an AI.
 * It is only registered when NEXUS_ENABLE_MOCK=1 and is always labelled "MOCK"
 * in every UI so its output can never be mistaken for a real model's.
 */
export class MockProvider implements Provider {
  readonly id = 'mock' as const;
  readonly name = 'MOCK (test double — not an AI)';
  readonly binaryName = process.execPath;

  async detect(): Promise<ProviderStatus> {
    return {
      id: this.id, name: this.name, installed: true, binary: process.execPath, version: 'test', auth: 'local',
      billing: 'free-local', usable: true, reason: 'test double enabled by NEXUS_ENABLE_MOCK=1', verification: 'test-double', model: 'mock',
    };
  }

  invocation(req: ProviderRequest, binary: string, config: NexusConfig): Invocation {
    return {
      cmd: binary,
      args: [path.join(NEXUS_ROOT, 'tests', 'fixtures', 'mock-agent.js')],
      stdin: JSON.stringify({ system: req.systemPrompt, prompt: req.prompt }),
      env: childEnv(config, { MOCK_SCENARIO: process.env.MOCK_SCENARIO ?? 'default' }),
    };
  }

  parser(): LineParser {
    const plain = plainTextParser();
    return (line, stream): StreamEvent[] => {
      if (stream === 'stdout' && line.startsWith('@@LIMIT ')) return [{ type: 'usage', status: 'limited', message: line.slice(8) }];
      if (stream === 'stdout' && line.startsWith('@@TOKENS ')) {
        const [i, o] = line.slice(9).split(' ').map(Number);
        return [{ type: 'tokens', input: i, output: o }];
      }
      if (stream === 'stderr') {
        const lim = detectLimit(line);
        return lim ? [lim] : [{ type: 'error', message: line }];
      }
      return plain(line, stream);
    };
  }
}
