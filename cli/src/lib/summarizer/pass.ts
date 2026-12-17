
import * as fs from 'node:fs';

import type { ActiveSession } from '../session/active.js';
import type { SessionCheckpoint } from '@phnx-labs/sessions-cli/reader';
import {
  readSessionSummary,
  readSessionSummaryAny,
  writeSessionSummary,
  type SessionSummaryEntry,
} from '../session/db.js';
import {
  isActiveSessionsJournalReaderRecent,
  readActiveSessionsCache,
} from '../session/session-cache.js';
import { resolveSummarizerConfig, isSummarizerPassRunnable, isSummarizerRunnable, type SummarizerConfig } from './config.js';
import { readSessionDigest } from './digest.js';
import { labelSessionDigest } from './session-models.js';
import { summarize as defaultSummarize } from './summarize.js';

const SUMMARIZER_MAX_PER_TICK = 8;

const SUMMARIZER_STEP_INPUT = 12;

const LABEL_RETRY_MS = 10 * 60_000;

interface SummarizerPassOptions {
  now?: number;
  config?: SummarizerConfig;
  sessions?: ActiveSession[];
  summarizeImpl?: typeof defaultSummarize;
  labelImpl?: typeof labelSessionDigest;
  signal?: AbortSignal;
  maxPerTick?: number;
  statFile?: (p: string) => { mtimeMs: number; size: number };
  requireReader?: boolean;
}

interface SummarizerPassResult {
  disabled: boolean;
  computed: number;
  reused: number;
  skipped: number;
  labeled: number;
}

function stampCheckpoints(
  texts: string[],
  prior: SessionCheckpoint[] | undefined,
  nowIso: string,
): SessionCheckpoint[] {
  const priorAt = new Map((prior ?? []).map((c) => [c.text, c.at]));
  return texts.map((text) => ({ text, at: priorAt.get(text) ?? nowIso }));
}

export async function runSummarizerPass(opts: SummarizerPassOptions = {}): Promise<SummarizerPassResult> {
  const now = opts.now ?? Date.now();
  const config = opts.config ?? resolveSummarizerConfig();
  const result: SummarizerPassResult = { disabled: false, computed: 0, reused: 0, skipped: 0, labeled: 0 };
  if (!isSummarizerPassRunnable(config)) {
    result.disabled = true;
    return result;
  }
  const goalOn = isSummarizerRunnable(config);

  let sessions = opts.sessions;
  if (!sessions) {
    if (opts.requireReader !== false && !isActiveSessionsJournalReaderRecent(now)) return result;
    sessions = readActiveSessionsCache('local')?.sessions ?? [];
  }

  const stat = opts.statFile ?? ((p: string) => {
    const s = fs.statSync(p);
    return { mtimeMs: s.mtimeMs, size: s.size };
  });
  const runSummarize = opts.summarizeImpl ?? defaultSummarize;
  const runLabel = opts.labelImpl ?? labelSessionDigest;
  const maxPerTick = opts.maxPerTick ?? SUMMARIZER_MAX_PER_TICK;
  const nowIso = new Date(now).toISOString();

  let budget = maxPerTick;
  for (const s of sessions) {
    if (opts.signal?.aborted) break;
    if (budget <= 0) break;
    const id = s.sessionId;
    const file = s.sessionFile;
    if (!id || !file) continue;

    let stamp: { fileMtimeMs: number; fileSize: number };
    try {
      const st = stat(file);
      stamp = { fileMtimeMs: Math.round(st.mtimeMs), fileSize: st.size };
    } catch {
      continue;
    }

    const stored = readSessionSummary(id, stamp);
    const goalDue = goalOn && !(stored && stored.goalAttempted !== false);
    const stopped = s.phase !== undefined && s.phase !== 'running';
    const labelsDue = Boolean(config.sessionModelsUrl) && stopped && !stored?.outcome && !stored?.labelsSkipped
      && !(stored?.labelsFailedAt && now - Date.parse(stored.labelsFailedAt) < LABEL_RETRY_MS);
    if (!goalDue && !labelsDue) {
      if (stored) result.reused++;
      continue;
    }

    budget--;
    const entry: SessionSummaryEntry = stored ? { ...stored } : { summaryState: 'skipped', goalAttempted: false };
    if (goalDue) {
      const goal = await summarizeGoal(s, readSessionSummaryAny(id), config, runSummarize, nowIso, opts.signal);
      delete entry.goalAttempted;
      Object.assign(entry, goal);
      if (goal.summaryState === 'ready') result.computed++;
      else result.skipped++;
    }
    if (labelsDue) await labelEntry(entry, file, s.kind, nowIso, config.sessionModelsUrl!, runLabel, result, opts.signal);
    writeSessionSummary({ id, ...stamp, summary: entry });
  }

  return result;
}

async function labelEntry(
  entry: SessionSummaryEntry,
  file: string,
  agent: string,
  nowIso: string,
  url: string,
  runLabel: typeof labelSessionDigest,
  result: SummarizerPassResult,
  signal: AbortSignal | undefined,
): Promise<void> {
  let digest;
  try {
    digest = readSessionDigest(file, agent);
  } catch {
    digest = undefined;
  }
  if (!digest) {
    entry.labelsSkipped = true;
    return;
  }
  const labels = await runLabel(digest, agent, nowIso, { url, ...(signal ? { signal } : {}) });
  if (!labels.outcome) {
    if (signal?.aborted) return;
    entry.labelsFailedAt = nowIso;
    result.skipped++;
    return;
  }
  entry.outcome = labels.outcome;
  if (labels.recap) entry.recap = labels.recap;
  delete entry.labelsFailedAt;
  result.labeled++;
}

async function summarizeGoal(
  s: ActiveSession,
  prior: SessionSummaryEntry | undefined,
  config: SummarizerConfig,
  runSummarize: typeof defaultSummarize,
  nowIso: string,
  signal: AbortSignal | undefined,
): Promise<SessionSummaryEntry> {
  const prompt = (s.firstUserMessage ?? s.topic ?? '').trim();
  if (!prompt) return { summaryState: 'skipped' };
  let computed;
  try {
    computed = await runSummarize(
      prompt,
      {
        todos: s.todos,
        plan: s.plan,
        phase: s.phase,
        ...(s.timeline?.steps.length
          ? { steps: s.timeline.steps.slice(-SUMMARIZER_STEP_INPUT).map((step) => step.text) }
          : {}),
      },
      { baseUrl: config.baseUrl!, model: config.model!, ...(signal ? { signal } : {}) },
    );
  } catch {
    computed = undefined;
  }
  if (!computed) return { summaryState: 'skipped' };
  return {
    goal: prior?.goal ?? computed.goal,
    checkpoints: stampCheckpoints(computed.checkpoints, prior?.checkpoints, nowIso),
    summaryChecklist: computed.checklist,
    summaryState: 'ready',
  };
}
