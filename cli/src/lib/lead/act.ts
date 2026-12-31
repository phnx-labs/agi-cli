import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { findAutoAction, handBackAutoAction, noteAutoRunning, readAutoActions, recordAutoAction, settleAutoAction } from './auto.js';
import { ConfirmError, claimConfirm, isEditable, type ConfirmRecord } from './confirm.js';
import { markLeadDraft, removeLeadDraft } from './drafts.js';
import { atomicWriteJsonSync, ensureLockTarget, withFileLock } from '../fs-atomic.js';
import { summarize, type LeadEvent, type LeadRef } from './events.js';
import { agentsCliLaunch, reviewerEnv, workerEnv, type Launch } from './harness.js';
import { ensureLeadDir, leadPaths, leadRoot, listLeadProjects, type LeadPaths } from './paths.js';
import { LeadToolError, REVIEW_BEGIN, REVIEW_END, answerArgv, assertHeldArgv, reviewArgv, reviewerArgv, sendArgv, sendDevice } from './shapes.js';
import { appendHistory } from './store.js';

const LINEAR_TIMEOUT_MS = 20_000;
const AGENTS_TIMEOUT_MS = 60_000;

function lastLine(text: string, fallback: string): string {
  return text.trim().split('\n').pop()?.trim() || fallback;
}

export function runLinear(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('linear', args, { timeout: LINEAR_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new LeadToolError(`linear ${args[0]} failed: ${lastLine(String(stderr || err.message), 'no output')}`));
      else resolve(stdout);
    });
  });
}

export function runAgents(args: string[], launch: (args: string[]) => Launch = agentsCliLaunch): Promise<string> {
  const l = launch(args);
  return new Promise((resolve, reject) => {
    execFile(l.command, l.args, { timeout: AGENTS_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new LeadToolError(`agents ${args.slice(0, 3).join(' ')} failed: ${lastLine(String(stderr || stdout || err.message), 'no output')}`));
      else resolve(stdout);
    });
  });
}

export function spawnLeadWorker(paths: LeadPaths, argv: string[], launch: (args: string[]) => Launch): { log: string; pid: number | undefined; exit: Promise<number | null> } {
  fs.mkdirSync(paths.runs, { recursive: true, mode: 0o700 });
  const log = path.join(paths.runs, `${new Date().toISOString().replace(/[:.]/g, '-')}-${argv[1]}.log`);
  const fd = fs.openSync(log, 'a');
  const l = launch(argv);
  const child = spawn(l.command, l.args, {
    detached: true,
    stdio: ['ignore', fd, fd],
    env: workerEnv(process.env, leadRoot()),
    cwd: os.homedir(),
  });
  fs.closeSync(fd);
  child.unref();
  const exit = new Promise<number | null>((resolve) => {
    child.once('error', () => resolve(-1));
    child.once('exit', (code) => resolve(code));
  });
  return { log, pid: child.pid, exit };
}

interface RunningReview { pid: number; log: string; at: string; argv: string }

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readReviews(paths: LeadPaths): Record<string, RunningReview> {
  try {
    const raw = fs.readFileSync(paths.reviews, 'utf-8');
    return raw.trim() ? JSON.parse(raw) as Record<string, RunningReview> : {};
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
}

export const REVIEWER_START_CHECK_MS = 1_500;
const MAX_REVIEW_CHARS = 60_000;

export type ReviewerStart = { started: true; log: string; pid: number } | { started: false; reason: 'already-running' | 'failed'; log: string; error?: string };

export async function spawnReviewer(paths: LeadPaths, project: string, key: string, prUrl: string, token: string, launch: (args: string[]) => Launch): Promise<ReviewerStart> {
  const argv = [...reviewArgv(prUrl, project), '--token', token, '--key', key];
  ensureLockTarget(paths.reviews, '{}');
  const claim = withFileLock(paths.reviews, (): ReviewerStart | { log: string; pid: number; exit: Promise<number | null> } => {
    const reviews = Object.fromEntries(Object.entries(readReviews(paths)).filter(([, r]) => pidAlive(r.pid)));
    const running = reviews[key] ?? Object.values(reviews).find((r) => r.argv === prUrl);
    if (running) return { started: false, reason: 'already-running', log: running.log };
    const spawned = spawnLeadWorker(paths, argv, launch);
    if (spawned.pid === undefined) return { started: false, reason: 'failed', log: spawned.log, error: 'the reviewer process did not start' };
    atomicWriteJsonSync(paths.reviews, { ...reviews, [key]: { pid: spawned.pid, log: spawned.log, at: new Date().toISOString(), argv: prUrl } });
    return { log: spawned.log, pid: spawned.pid, exit: spawned.exit };
  });
  if ('started' in claim) return claim;
  const { log, pid, exit } = claim;
  const early = await Promise.race([exit, new Promise<'running'>((r) => setTimeout(() => r('running'), REVIEWER_START_CHECK_MS).unref())]);
  if (early !== 'running' && early !== 0) {
    return { started: false, reason: 'failed', log, error: `the reviewer exited ${early} at once: ${lastLine(fs.readFileSync(log, 'utf-8'), 'no output')}` };
  }
  return { started: true, log, pid };
}

export function extractReview(output: string): string | undefined {
  const lines = output.split('\n');
  const end = lines.map((l) => l.trim()).lastIndexOf(REVIEW_END);
  if (end === -1) return undefined;
  const begin = lines.slice(0, end).map((l) => l.trim()).lastIndexOf(REVIEW_BEGIN);
  if (begin === -1) return undefined;
  const review = lines.slice(begin + 1, end).join('\n').trim();
  return review ? review.slice(0, MAX_REVIEW_CHARS) : undefined;
}

export const REVIEW_TIMEOUT_MS = 15 * 60 * 1000;
export const REVIEW_HEADER = 'Automated review started by the Lead (agents-cli); not a human review.';
const PR_FETCH_CAPS = { view: 50_000, diff: 200_000, checks: 20_000 } as const;

function runCaptured(l: Launch, cwd: string, input: string, timeoutMs: number): Promise<{ code: number; output: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(l.command, l.args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: reviewerEnv(process.env), detached: true });
    let output = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }, timeoutMs);
    child.stdin!.on('error', () => undefined);
    child.stdin!.end(input);
    child.stdout!.on('data', (d: Buffer) => { output += d.toString(); process.stdout.write(d); });
    child.stderr!.on('data', (d: Buffer) => { output += d.toString(); process.stderr.write(d); });
    child.on('error', (err) => { clearTimeout(timer); resolve({ code: -1, output: err.message, timedOut }); });
    child.on('exit', (c) => { clearTimeout(timer); resolve({ code: c ?? -1, output, timedOut }); });
  });
}

function ghRun(gh: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    execFile(gh, args, { timeout: AGENTS_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024, env: workerEnv(process.env, leadRoot()) },
      (err, stdout, stderr) => resolve({ ok: !err, out: String(err ? stderr || err.message : stdout) }));
  });
}

function capped(label: string, text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n[${label} truncated by the Lead: ${text.length - max} more characters not shown]`;
}

export async function fetchPrForReview(prUrl: string, gh = 'gh'): Promise<string> {
  const view = await ghRun(gh, ['pr', 'view', prUrl, '--json', 'title,body,author,baseRefName,headRefName,files,commits']);
  if (!view.ok) throw new LeadToolError(`gh pr view failed: ${lastLine(view.out, 'no output')}`);
  const diff = await ghRun(gh, ['pr', 'diff', prUrl]);
  if (!diff.ok) throw new LeadToolError(`gh pr diff failed: ${lastLine(diff.out, 'no output')}`);
  const checks = await ghRun(gh, ['pr', 'checks', prUrl]);
  return [
    '## Pull request (gh pr view --json)', capped('details', view.out.trim(), PR_FETCH_CAPS.view), '',
    '## Diff (gh pr diff)', capped('diff', diff.out.trim(), PR_FETCH_CAPS.diff), '',
    '## Checks (gh pr checks)', capped('checks', checks.out.trim() || '(none)', PR_FETCH_CAPS.checks),
  ].join('\n');
}

export function neutralizeInput(text: string): string {
  return text.replace(/@/g, '@\u200d');
}

export function neutralizeReview(review: string): string {
  const body = review
    .replace(/@(?=[\w-])/g, '@\u200d')
    .split('\n')
    .map((line) => (/^\s*\//.test(line) ? `\u200b${line}` : line))
    .join('\n');
  return `${REVIEW_HEADER}\n\n${body}`.slice(0, MAX_REVIEW_CHARS);
}

export interface ReviewRun { project: string; prUrl: string; token: string; launch?: (args: string[]) => Launch; gh?: string; timeoutMs?: number }

export async function runReview(o: ReviewRun): Promise<boolean> {
  const paths = ensureLeadDir(o.project);
  const settle = (state: 'done' | 'failed', fields: { error?: string; commentUrl?: string }) => {
    settleAutoAction(paths, o.token, state, fields.error, Date.now(), fields.commentUrl);
    return state === 'done';
  };
  const gh = o.gh ?? 'gh';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-review-'));
  try {
    const input = neutralizeInput(await fetchPrForReview(o.prUrl, gh));
    const timeoutMs = o.timeoutMs ?? REVIEW_TIMEOUT_MS;
    const { code, output, timedOut } = await runCaptured((o.launch ?? agentsCliLaunch)(reviewerArgv(o.prUrl)), dir, input, timeoutMs);
    if (timedOut) return settle('failed', { error: `the reviewer did not finish within ${Math.round(timeoutMs / 1000)} s` });
    if (code !== 0) return settle('failed', { error: `the reviewer exited ${code}: ${lastLine(output, 'no output')}` });
    const review = extractReview(output);
    if (!review) return settle('failed', { error: `the reviewer printed no review between ${REVIEW_BEGIN} and ${REVIEW_END}` });
    const body = path.join(dir, 'review.md');
    fs.writeFileSync(body, `${neutralizeReview(review)}\n`, { mode: 0o600 });
    const posted = await ghRun(gh, ['pr', 'comment', o.prUrl, '--body-file', body]);
    const commentUrl = /https:\/\/github\.com\/\S+#issuecomment-\d+/.exec(posted.out)?.[0];
    if (!posted.ok || !commentUrl) return settle('failed', { error: `gh pr comment did not post: ${lastLine(posted.out, 'no output')}` });
    process.stdout.write(`posted ${commentUrl}\n`);
    return settle('done', { commentUrl });
  } catch (err) {
    return settle('failed', { error: err instanceof Error ? err.message : String(err) });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function settleDeadReviews(paths: LeadPaths): number {
  const reviews = readReviews(paths);
  let settled = 0;
  for (const a of readAutoActions(paths)) {
    if (a.state !== 'pending' || a.log === undefined) continue;
    const runner = a.key !== undefined ? reviews[a.key] : undefined;
    if (runner && pidAlive(runner.pid)) continue;
    if (settleAutoAction(paths, a.token, 'failed', `The reviewer stopped before it posted; see ${a.log}`)) settled++;
  }
  return settled;
}

const CONFIRM_LABEL_WORDS: Record<ConfirmRecord['action'], number> = { stop: 2, answer: 2, send: 1, start: 1, dispatch: 1, pr: 3, review: 1 };

interface Outcome { ok: boolean; text: string; deferred?: true }

async function perform(record: ConfirmRecord, paths: LeadPaths, launch: (args: string[]) => Launch): Promise<Outcome> {
  const failed = (err: unknown) => ({ ok: false, text: `Could not ${record.label.charAt(0).toLowerCase()}${record.label.slice(1)}: ${err instanceof Error ? err.message : String(err)}` });
  if (record.action === 'start' || record.action === 'dispatch' || record.action === 'review') {
    try {
      if (record.action === 'review') {
        const target = record.label.replace(/^Review\s+/, '');
        const key = record.key ?? record.argv[2];
        if (!readAutoActions(paths).some((a) => a.token === record.token)) {
          recordAutoAction(paths, { token: record.token, action: 'review', label: record.label, key, runAtMs: Date.now(), ...(record.sessionId ? { sessionId: record.sessionId } : {}), ...(record.detail ? { detail: record.detail } : {}) });
        }
        const r = await spawnReviewer(paths, record.project, key, record.argv[2], record.token, launch);
        if (!r.started) {
          return { ok: false, text: r.reason === 'already-running'
            ? `A reviewer for ${target} is still running; nothing new was started. Log: ${r.log}`
            : `Could not start a reviewer on ${target}: ${r.error}. Log: ${r.log}` };
        }
        noteAutoRunning(paths, record.token, r.log);
        return { ok: true, deferred: true, text: `Started a reviewer on ${target}; the Lead posts its review on the PR when it finishes. Log: ${r.log}` };
      }
      if (record.linearArgv) await runLinear(record.linearArgv);
      const { log } = spawnLeadWorker(paths, record.argv, launch);
      const ticket = record.linearArgv ? ` ${record.linearArgv[1]} is In Progress, delegated to ${record.argv[1]}.` : '';
      return { ok: true, text: `Started ${record.argv[1]} on: ${record.argv[2].slice(0, 120)}.${ticket} Log: ${log}` };
    } catch (err) {
      return failed(err);
    }
  }
  const l = launch(record.argv);
  const { code, output } = await new Promise<{ code: number; output: string }>((resolve) => {
    const child = spawn(l.command, l.args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout!.on('data', (d: Buffer) => { output += d.toString(); });
    child.stderr!.on('data', (d: Buffer) => { output += d.toString(); });
    child.on('error', (err) => resolve({ code: -1, output: err.message }));
    child.on('exit', (c) => resolve({ code: c ?? -1, output }));
  });
  if (code !== 0) return failed(new Error(lastLine(output, `exit ${code}`)));
  if (record.action === 'answer') {
    const status = answerStatus(output);
    if (status.status !== 'delivered') return failed(new Error(`feed answer says ${status.status}${status.reason ? `: ${status.reason}` : ''}`));
  }
  if (record.action === 'stop') return { ok: true, text: `Stopped ${record.label.replace(/^Stop\s+/, '')}.` };
  return { ok: true, text: `Done: ${record.label}.` };
}

function answerStatus(output: string): { status: string; reason?: string } {
  const line = output.trim().split('\n').reverse().find((l) => l.trim().startsWith('{'));
  if (!line) return { status: 'unknown', reason: 'feed answer printed no result' };
  try {
    const parsed = JSON.parse(line) as { status?: unknown; reason?: unknown };
    return { status: typeof parsed.status === 'string' ? parsed.status : 'unknown', ...(typeof parsed.reason === 'string' ? { reason: parsed.reason } : {}) };
  } catch {
    return { status: 'unknown', reason: 'feed answer printed no JSON result' };
  }
}

function edited(record: ConfirmRecord, text: string): ConfirmRecord {
  if (!isEditable(record)) throw new LeadToolError(`Only a message or a free-text answer can be edited, not: ${record.label}.`);
  const argv = record.action === 'send' ? sendArgv(record.argv[4], text, sendDevice(record.argv)) : answerArgv(record.argv[2], { text });
  return { ...record, argv, detail: argv[record.action === 'send' ? 6 : 4] };
}

export type ConfirmChoice = { text?: string; skip?: boolean; cancel?: boolean; auto?: boolean };

function claimOrExplain(token: string, choice: ConfirmChoice): ConfirmRecord {
  try {
    return claimConfirm(token, Date.now(), choice.text === undefined ? undefined : (r) => edited(r, choice.text!));
  } catch (err) {
    const auto = err instanceof ConfirmError && err.reason === 'unknown' ? findAutoAction(token) : undefined;
    if (!auto) throw err;
    const lead = choice.cancel ? 'Too late to undo' : 'Already run';
    if (auto.state === 'pending') throw new ConfirmError(`${lead}: ${auto.label}: it is running now.`, 'running');
    if (auto.state === 'cancelled') throw new ConfirmError(`Already undone: ${auto.label}, at ${auto.at}.`, 'already-undone');
    if (auto.state === 'done') throw new ConfirmError(`${lead}: ${auto.label}: it already ran at ${auto.at}.`, 'already-ran');
    throw new ConfirmError(`${lead}: ${auto.label}: it already ran and failed at ${auto.at}.`, 'already-failed');
  }
}

function holdForOwner(token: string, why: string): void {
  const auto = findAutoAction(token);
  if (auto?.state !== 'pending') return;
  for (const project of listLeadProjects()) {
    const paths = leadPaths(project);
    if (!readAutoActions(paths).some((a) => a.token === token)) continue;
    handBackAutoAction(paths, token, 'cancelled', why);
    if (auto.action === 'answer' && auto.key) markLeadDraft(auto.key, 'owner');
  }
}

export async function runConfirm(
  token: string,
  emit: (e: LeadEvent) => void,
  launch: (args: string[]) => Launch = agentsCliLaunch,
  choice: ConfirmChoice = {},
): Promise<boolean> {
  if ([choice.skip, choice.cancel, choice.text !== undefined].filter(Boolean).length > 1) throw new LeadToolError('Choose one of --text, --skip or --cancel.');
  let record: ConfirmRecord;
  try {
    record = claimOrExplain(token, choice);
  } catch (err) {
    if (choice.text !== undefined && !(err instanceof ConfirmError)) holdForOwner(token, `Your edit was refused (${err instanceof Error ? err.message : String(err)}); it waits for your Confirm.`);
    throw err;
  }
  const paths = ensureLeadDir(record.project);
  const settle = (state: 'done' | 'cancelled' | 'failed', error?: string) => {
    if (readAutoActions(paths).some((a) => a.token === record.token)) settleAutoAction(paths, record.token, state, error);
  };
  try {
    if (!Array.isArray(record.argv)) throw new LeadToolError(`Confirm token ${token} was minted by an older agents version; ask the Lead again.`);
    assertHeldArgv(record);
  } catch (err) {
    settle('failed', err instanceof Error ? err.message : String(err));
    throw err;
  }
  const turn = `t_${randomBytes(6).toString('hex')}`;
  const startedAt = Date.now();
  const cmd = `agents ${record.argv.join(' ')}`;
  const label = `agents ${record.argv.slice(0, CONFIRM_LABEL_WORDS[record.action]).join(' ')}`;
  const toolId = `confirm_${record.token}`;
  let outcome: Outcome;
  let secs = 0;
  const dropped = choice.skip || choice.cancel;
  if (choice.skip) {
    if (record.action === 'answer') removeLeadDraft(record.argv[2]);
    outcome = { ok: true, text: `Skipped: ${record.label}. Nothing was sent.` };
  } else if (choice.cancel) {
    if (record.action === 'answer') markLeadDraft(record.argv[2], 'undone');
    outcome = { ok: true, text: `Undone: ${record.label}. Nothing was sent${record.action === 'answer' ? '; the draft stays on the card' : ''}.` };
  } else {
    emit({ type: 'tool', id: toolId, label, cmd, state: 'run' });
    outcome = await perform(record, paths, launch);
    secs = Math.round((Date.now() - startedAt) / 10) / 100;
    emit({ type: 'tool', id: toolId, label, state: outcome.ok ? 'ok' : 'fail', secs });
    if (outcome.ok && choice.text !== undefined) outcome = { ok: true, text: `${outcome.text.replace(/\.$/, '')}, with your edit.` };
  }
  if (!outcome.deferred) settle(dropped ? 'cancelled' : outcome.ok ? 'done' : 'failed', outcome.ok ? undefined : outcome.text);
  if (!outcome.ok) {
    if (choice.auto && record.action === 'answer') markLeadDraft(record.argv[2], 'failed');
    emit({ type: 'error', message: outcome.text, reason: 'failed' });
    return false;
  }
  const quoted = /“([^”]+)”/.exec(record.label)?.[1];
  const refs: LeadRef[] = record.sessionId ? [{ kind: 'session', id: record.sessionId, title: quoted ?? record.sessionId.slice(0, 8) }] : [];
  const timing = { boot: 0, model: 0, tools: secs };
  const summary = summarize(outcome.text);
  emit({ type: 'done', turn, text: outcome.text, summary, refs, timing });
  appendHistory(paths, {
    turn,
    at: new Date(startedAt).toISOString(),
    ask: '',
    trigger: choice.skip ? 'skip' : choice.cancel ? 'undo' : choice.auto ? 'auto' : 'confirm',
    token: record.token,
    text: outcome.text,
    summary,
    refs,
    tools: dropped ? [] : [{ label, cmd, state: 'ok', secs }],
    session: record.sessionId ?? '',
    timing,
  });
  return true;
}
