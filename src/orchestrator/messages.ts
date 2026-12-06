import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';

export const MESSAGE_TYPES = [
  'task', 'question', 'answer', 'challenge', 'review', 'proposal', 'alternative', 'delegate', 'share_files',
  'progress', 'conflict', 'info_request', 'vote', 'final', 'report', 'system',
] as const;
export type MessageType = (typeof MESSAGE_TYPES)[number];

export const MESSAGE_STATUSES = ['sent', 'delivered', 'answered', 'done', 'in_progress', 'needs_input', 'blocked', 'failed', 'unanswered'] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];

/** Types that expect a reply from the recipient. */
export const NEEDS_REPLY: MessageType[] = ['question', 'challenge', 'info_request', 'delegate', 'conflict', 'alternative'];

export interface AgentMessage {
  id: string;
  sender: string; // role id, 'user' or 'nexus'
  recipient: string; // role id, 'user' or 'all'
  taskId: string;
  timestamp: number; // ms since epoch
  status: MessageStatus;
  type: MessageType;
  content: string;
  files?: string[];
  inReplyTo?: string;
  meta?: Record<string, unknown>;
}

export function validateMessage(m: Partial<AgentMessage>, knownParticipants?: Set<string>): string[] {
  const errs: string[] = [];
  if (!m.sender || typeof m.sender !== 'string') errs.push('sender is required');
  if (!m.recipient || typeof m.recipient !== 'string') errs.push('recipient is required');
  if (!m.taskId || typeof m.taskId !== 'string') errs.push('taskId is required');
  if (typeof m.timestamp !== 'number' || !Number.isFinite(m.timestamp)) errs.push('timestamp must be a number');
  if (!m.status || !MESSAGE_STATUSES.includes(m.status)) errs.push(`status must be one of ${MESSAGE_STATUSES.join(', ')}`);
  if (!m.type || !MESSAGE_TYPES.includes(m.type)) errs.push(`type must be one of ${MESSAGE_TYPES.join(', ')}`);
  if (typeof m.content !== 'string') errs.push('content must be a string');
  if (knownParticipants && m.recipient && !['all', 'user', 'nexus'].includes(m.recipient) && !knownParticipants.has(m.recipient)) {
    errs.push(`unknown recipient "${m.recipient}"`);
  }
  return errs;
}

export class TurnLimitError extends Error {
  constructor(readonly limit: number) {
    super(`collaboration turn limit reached (${limit} agent turns); stopping further agent conversation`);
  }
}

/**
 * Structured message exchange between agents. Enforces the configurable turn
 * limit so agents can never talk to each other indefinitely.
 */
export class MessageBus extends EventEmitter {
  private log: AgentMessage[] = [];
  private turns = 0;
  readonly participants: Set<string>;

  constructor(readonly maxTurns: number, participants: Iterable<string>) {
    super();
    this.participants = new Set(participants);
  }

  get turnCount(): number {
    return this.turns;
  }

  get turnsRemaining(): number {
    return Math.max(0, this.maxTurns - this.turns);
  }

  /** Called before every agent turn; throws once the limit is exhausted. */
  consumeTurn(): void {
    if (this.turns >= this.maxTurns) throw new TurnLimitError(this.maxTurns);
    this.turns++;
  }

  post(input: Omit<AgentMessage, 'id' | 'timestamp' | 'status'> & Partial<Pick<AgentMessage, 'id' | 'timestamp' | 'status'>>): AgentMessage {
    const msg: AgentMessage = {
      ...input,
      id: input.id ?? randomUUID(),
      timestamp: input.timestamp ?? Date.now(),
      status: input.status ?? 'sent',
      recipient: input.recipient.toLowerCase(),
    };
    const errs = validateMessage(msg, this.participants);
    if (errs.length) throw new Error(`invalid message from ${msg.sender}: ${errs.join('; ')}`);
    this.log.push(msg);
    this.emit('message', msg);
    return msg;
  }

  /** Load messages from a resumed session without re-emitting them as new. */
  restore(msgs: AgentMessage[]): void {
    this.log.push(...msgs);
  }

  /** Messages addressed to `recipient` (or broadcast) that still need a reply. */
  pendingFor(recipient: string): AgentMessage[] {
    return this.log.filter((m) => m.recipient === recipient && NEEDS_REPLY.includes(m.type) && (m.status === 'sent' || m.status === 'delivered'));
  }

  allPending(): AgentMessage[] {
    return this.log.filter((m) => NEEDS_REPLY.includes(m.type) && (m.status === 'sent' || m.status === 'delivered'));
  }

  setStatus(id: string, status: MessageStatus): void {
    const m = this.log.find((x) => x.id === id);
    if (m) {
      m.status = status;
      this.emit('status', m);
    }
  }

  history(filter?: (m: AgentMessage) => boolean): AgentMessage[] {
    return filter ? this.log.filter(filter) : [...this.log];
  }
}
