import type { NexusConfig, RoleId } from '../core/config';
import type { ProcessRunner } from '../core/runner';
import { runProvider, ProviderRunResult } from '../providers/registry';
import type { Provider, ProviderStatus, StreamEvent } from '../providers/types';
import { RoleDef, systemPrompt } from './roles';

export type AgentState = 'idle' | 'queued' | 'working' | 'waiting' | 'stalled' | 'limited' | 'error' | 'done' | 'disabled';

export interface AgentCallbacks {
  onText?(delta: string): void;
  onUsage?(ev: Extract<StreamEvent, { type: 'usage' }>): void;
  onState?(state: AgentState, activity: string): void;
}

/**
 * One team member: a role bound to a provider (and optionally a model).
 * Several agents may share the same underlying model; `identity` and
 * `modelKey` make that explicit so the UI never presents role-prompted
 * instances of one model as independent models.
 */
export class Agent {
  state: AgentState = 'idle';
  activity = 'Idle';
  limitedReason: string | null = null;
  lastModel: string | null = null;
  turns = 0;
  /** Ids of every agent in the session, so the prompt names real teammates. */
  team: string[] = [];

  constructor(
    readonly role: RoleDef,
    readonly provider: Provider,
    readonly status: ProviderStatus,
    readonly model: string | null,
  ) {}

  get id(): RoleId {
    return this.role.id;
  }

  /** e.g. "claude:default" — agents with equal keys are the same underlying model. */
  get modelKey(): string {
    return `${this.provider.id}:${this.model ?? this.status.model ?? 'default'}`;
  }

  get identity(): string {
    return `${this.role.title} via ${this.status.name}${this.model ? ` (${this.model})` : ''}`;
  }

  get available(): boolean {
    return this.state !== 'limited' && this.state !== 'disabled' && this.status.usable;
  }

  setState(state: AgentState, activity: string, cb?: AgentCallbacks): void {
    this.state = state;
    this.activity = activity;
    cb?.onState?.(state, activity);
  }

  async ask(prompt: string, cwd: string, runner: ProcessRunner, config: NexusConfig, signal: AbortSignal, cb: AgentCallbacks = {}, activity?: string): Promise<ProviderRunResult> {
    if (!this.available) throw new Error(`${this.role.title} is unavailable: ${this.limitedReason ?? this.status.reason}`);
    this.turns++;
    this.setState('working', activity ?? this.role.verb, cb);
    try {
      const res = await runProvider(this.provider, this.status, runner, config, {
        systemPrompt: systemPrompt(this.role, this.identity, this.team.length ? this.team : undefined), prompt, cwd, model: this.model,
      }, {
        timeoutMs: config.timeouts.agentTurnSeconds * 1000,
        stallMs: config.timeouts.stallSeconds * 1000,
        signal,
        onText: cb.onText,
        onUsage: (ev) => cb.onUsage?.(ev),
        onQueued: () => this.setState('queued', 'Waiting for a free slot', cb),
        onStarted: () => this.setState('working', activity ?? this.role.verb, cb),
        onStalled: (ms) => this.setState('stalled', `No output for ${Math.round(ms / 1000)}s`, cb),
      });
      if (res.model) this.lastModel = res.model;
      if (res.limited) {
        this.limitedReason = res.limitMessage ?? 'usage limit reached';
        this.setState('limited', 'Usage limit reached', cb);
      } else if (!res.ok) {
        this.setState(signal.aborted ? 'idle' : 'error', signal.aborted ? 'Cancelled' : 'Error', cb);
      } else {
        this.setState('idle', 'Idle', cb);
      }
      return res;
    } catch (e) {
      this.setState('error', 'Error', cb);
      throw e;
    }
  }
}
