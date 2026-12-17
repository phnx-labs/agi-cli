import type { SessionRecap } from '../session/title.js';
import { readSessionDigest, sessionTitleModelInput, type SessionDigest } from './digest.js';
import { postMessages } from './summarize.js';

export type SessionOutcomeState = 'done' | 'blocked' | 'in_progress';

export interface SessionOutcome {
  state: SessionOutcomeState;
  confidence: number;
  at: string;
}

const OUTCOME_STATES: ReadonlySet<string> = new Set(['done', 'blocked', 'in_progress']);
const RECAP_MAX_TOKENS = 200;
const TITLE_MAX_TOKENS = 32;

export function toSessionOutcome(state: unknown, confidence: unknown, at: string): SessionOutcome | undefined {
  if (typeof state !== 'string' || !OUTCOME_STATES.has(state)) return undefined;
  if (typeof confidence !== 'number' || !Number.isFinite(confidence)) return undefined;
  return { state: state as SessionOutcomeState, confidence, at };
}

export function parseSessionOutcome(text: string | undefined, at: string): SessionOutcome | undefined {
  if (!text) return undefined;
  let parsed: { outcome?: unknown; confidence?: unknown };
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  return toSessionOutcome(parsed.outcome, parsed.confidence, at);
}

interface SessionModelsOptions {
  url: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

function ask(model: string, input: string, maxTokens: number, opts: SessionModelsOptions, agent?: string) {
  return postMessages(input, {
    baseUrl: opts.url,
    model,
    maxTokens,
    ...(agent ? { metadata: { agent } } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  });
}

export interface SessionLabels {
  recap?: SessionRecap;
  outcome?: SessionOutcome;
}

export async function labelSessionDigest(
  digest: SessionDigest,
  agent: string,
  nowIso: string,
  opts: SessionModelsOptions,
): Promise<SessionLabels> {
  const recap = (await ask('session-recap', digest.digest, RECAP_MAX_TOKENS, opts))?.trim();
  const outcome = parseSessionOutcome(await ask('session-judge', digest.digest, 64, opts, agent), nowIso);
  return { ...(recap ? { recap: { text: recap, at: nowIso } } : {}), ...(outcome ? { outcome } : {}) };
}

export async function titleSessionFile(
  filePath: string,
  agent: string,
  ctx: { project?: string | null; ticketId?: string | null; gitBranch?: string | null },
  opts: SessionModelsOptions,
): Promise<string | undefined> {
  const digest = readSessionDigest(filePath, agent);
  if (!digest) return undefined;
  return (await ask('session-title', sessionTitleModelInput(ctx, digest), TITLE_MAX_TOKENS, opts))?.trim() || undefined;
}
