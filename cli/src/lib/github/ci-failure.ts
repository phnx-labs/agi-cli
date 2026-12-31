
import { ghExec, type GhExec } from './pr-mergeable.js';
import { FAILING_CONCLUSIONS, FAILING_STATES, ghFailure, type ProjectPr } from './project-prs.js';
import { rollupForSha, type RollupItem } from './rest.js';

export const EXCERPT_LIMIT = 12;
export const DEFAULT_PR_WAIT_TIMEOUT_SEC = 600;
export const MAX_PR_WAIT_TIMEOUT_SEC = 3600;
export const DEFAULT_PR_WAIT_INTERVAL_MS = 15_000;

export interface FailingCheck {
  name: string;
  url: string | null;
  runId: number | null;
  jobId: number | null;
  conclusion: string;
  excerpt: string[];
  excerptError: string | null;
}

export interface CiFailureReport {
  repo: string;
  sha: string;
  checks: FailingCheck[];
  error: string | null;
}

export interface RerunResult {
  repo: string;
  runId: number;
  requested: boolean;
  message: string;
}

// Fork-controlled logs are hostile terminal input: strip CSI/OSC/DCS/APC/PM and C0/C1 controls.
const TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/;
// eslint-disable-next-line no-control-regex
const ESCAPES = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[\]P^_][\s\S]*?(?:\x07|\x1b\\|$)|\x1b[@-Z\\-_]|\x9b[0-9;?]*[ -/]*[@-~]/g;
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
const ERRORISH = /error|fail|exit(?:ed|ing)? (?:with )?code|✗|×/i;
const ALL_CLEAR = /(?:^|\W)0 (?:failed|failures?|errors?)\b|\b(?:failed|failures?|errors?):? 0\b/i;
const NOISE = /^(?:##\[(?:group|endgroup)\]|\[command\]|shell: |env:$)/;
const CLEANUP = /^Post job cleanup\.?$/;

function cleanLine(raw: string): string {
  return raw.replace(TIMESTAMP, '').replace(ESCAPES, '').replace(CONTROLS, '').replace(/^##\[(?:error|warning)\]/, '').trimEnd();
}

export function excerptFromLog(log: string): string[] {
  const lines: string[] = [];
  for (const raw of log.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = cleanLine(raw);
    if (CLEANUP.test(line.trim())) break;
    lines.push(line);
  }
  const usable = (i: number) => i >= 0 && i < lines.length && lines[i].trim() !== '' && !NOISE.test(lines[i]);
  const keep = new Set<number>();
  lines.forEach((line, i) => {
    if (!usable(i) || !ERRORISH.test(line) || ALL_CLEAR.test(line)) return;
    for (const j of [i - 1, i, i + 1]) if (usable(j)) keep.add(j);
  });
  const picked: string[] = [];
  for (const i of [...keep].sort((a, b) => a - b)) {
    if (picked.at(-1) !== lines[i]) picked.push(lines[i]);
  }
  if (picked.length <= EXCERPT_LIMIT) return picked;
  return [...picked.slice(0, 7), '…', ...picked.slice(-4)];
}

export function actionsIds(url: string | null): { runId: number | null; jobId: number | null } {
  const m = url?.match(/\/actions\/runs\/(\d+)\/jobs?\/(\d+)/);
  return m ? { runId: Number(m[1]), jobId: Number(m[2]) } : { runId: null, jobId: null };
}

async function readJobLog(repo: string, jobId: number, gh: GhExec): Promise<string> {
  return gh(['api', '--allow-escape-sequences', `repos/${repo}/actions/jobs/${jobId}/logs`]);
}

function logFailure(err: unknown): string {
  const raw = `${String((err as { stderr?: unknown })?.stderr ?? '')} ${err instanceof Error ? err.message : String(err)}`;
  if (/unknown flag: --allow-escape-sequences/.test(raw)) return 'This gh is too old to read job logs (it lacks --allow-escape-sequences); upgrade gh.';
  if (/maxBuffer/i.test(raw)) return 'The job log is larger than 8 MB; open it on GitHub.';
  if ((err as { killed?: boolean })?.killed) return 'The job log did not download within 30 s; open it on GitHub.';
  return ghFailure(err);
}

const isFailing = (item: RollupItem) => (item.state === undefined
  ? FAILING_CONCLUSIONS.has(item.conclusion ?? '')
  : FAILING_STATES.has(item.state));

export async function readCiFailure(repo: string, sha: string, gh: GhExec = ghExec): Promise<CiFailureReport> {
  let items: RollupItem[];
  try {
    items = await rollupForSha(repo, sha, gh);
  } catch (err) {
    return { repo, sha, checks: [], error: ghFailure(err) };
  }
  const checks = await Promise.all(items.filter(isFailing).map(async (item): Promise<FailingCheck> => {
    const url = item.link || null;
    const check = { name: item.name, url, ...actionsIds(url), conclusion: (item.conclusion ?? item.state ?? '') };
    if (check.jobId === null) {
      return { ...check, excerpt: [], excerptError: 'Not a GitHub Actions job: open the check for its log.' };
    }
    try {
      return { ...check, excerpt: excerptFromLog(await readJobLog(repo, check.jobId, gh)), excerptError: null };
    } catch (err) {
      return { ...check, excerpt: [], excerptError: logFailure(err) };
    }
  }));
  return { repo, sha, checks, error: null };
}

export async function rerunFailedJobs(repo: string, runId: number, gh: GhExec = ghExec): Promise<RerunResult> {
  try {
    await gh(['api', '-X', 'POST', `repos/${repo}/actions/runs/${runId}/rerun-failed-jobs`]);
  } catch (err) {
    return { repo, runId, requested: false, message: ghFailure(err) };
  }
  return { repo, runId, requested: true, message: 'Re-run of the failed jobs requested' };
}

export interface PrWaitOptions {
  failFast?: boolean;
  timeoutSec?: number;
  intervalMs?: number;
}

export interface PrWaitResult<T> {
  envelope: T;
  timedOut: boolean;
  pendingChecks: string[];
  failed: boolean;
  failure: CiFailureReport | null;
}

export function parsePrWaitTimeoutSec(raw: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`--timeout expects a positive integer in seconds (1-${MAX_PR_WAIT_TIMEOUT_SEC}), got ${JSON.stringify(raw)}.`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_PR_WAIT_TIMEOUT_SEC) {
    throw new Error(`--timeout must be between 1 and ${MAX_PR_WAIT_TIMEOUT_SEC} seconds, got ${raw}.`);
  }
  return value;
}

export function pendingCheckNames(items: readonly RollupItem[]): string[] {
  const names: string[] = [];
  for (const item of items) {
    const isPending = item.state === undefined
      ? item.status !== 'COMPLETED'
      : item.state === 'PENDING' || item.state === 'EXPECTED';
    if (isPending) names.push(item.name);
  }
  return names;
}

export async function waitForPrChecks<T>(
  fetch: () => Promise<T>,
  extractPr: (envelope: T) => { repo: string; pr: ProjectPr } | null,
  opts: PrWaitOptions = {},
  deps: {
    finalize?: (envelope: T) => Promise<T>;
    readFailure?: (repo: string, sha: string) => Promise<CiFailureReport>;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  } = {},
): Promise<PrWaitResult<T>> {
  const timeoutSec = opts.timeoutSec ?? DEFAULT_PR_WAIT_TIMEOUT_SEC;
  const intervalMs = opts.intervalMs ?? DEFAULT_PR_WAIT_INTERVAL_MS;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const readFailure = deps.readFailure ?? ((repo: string, sha: string) => readCiFailure(repo, sha));
  const finish = async (env: T): Promise<T> => (deps.finalize ? deps.finalize(env) : env);
  const deadline = now() + timeoutSec * 1000;

  while (true) {
    const envelope = await fetch();
    const target = extractPr(envelope);
    if (!target) {
      return { envelope, timedOut: false, pendingChecks: [], failed: false, failure: null };
    }
    if (target.pr.state !== 'OPEN') {
      return { envelope: await finish(envelope), timedOut: false, pendingChecks: [], failed: false, failure: null };
    }
    const pendingChecks = pendingCheckNames(target.pr.checks ?? []);
    const stillPending = pendingChecks.length > 0 || (target.pr.checks === null && target.pr.ciState === 'PENDING');
    const hasFailure =
      target.pr.ciState === 'FAILURE' ||
      target.pr.ciState === 'ERROR' ||
      target.pr.failingChecks.length > 0;

    if (hasFailure && (opts.failFast || !stillPending)) {
      const [finalEnvelope, failure] = await Promise.all([finish(envelope), readFailure(target.repo, target.pr.headSha)]);
      return { envelope: finalEnvelope, timedOut: false, pendingChecks, failed: true, failure };
    }
    if (!stillPending) {
      return { envelope: await finish(envelope), timedOut: false, pendingChecks: [], failed: false, failure: null };
    }
    const remainingMs = deadline - now();
    if (remainingMs <= 0) {
      const [finalEnvelope, failure] = await Promise.all([
        finish(envelope),
        hasFailure ? readFailure(target.repo, target.pr.headSha) : Promise.resolve(null),
      ]);
      return { envelope: finalEnvelope, timedOut: true, pendingChecks, failed: hasFailure, failure };
    }
    await sleep(Math.min(intervalMs, remainingMs));
  }
}
