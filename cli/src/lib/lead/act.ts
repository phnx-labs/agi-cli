import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { findAutoAction, readAutoActions, settleAutoAction } from './auto.js';
import { ConfirmError, claimConfirm, isEditable, type ConfirmRecord } from './confirm.js';
import { removeLeadDraft } from './drafts.js';
import { summarize, type LeadEvent, type LeadRef } from './events.js';
import { agentsCliLaunch, workerEnv, type Launch } from './harness.js';
import { ensureLeadDir, leadRoot, type LeadPaths } from './paths.js';
import { LeadToolError, answerArgv, assertHeldArgv, sendArgv, sendDevice } from './shapes.js';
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

export function spawnLeadWorker(paths: LeadPaths, argv: string[], launch: (args: string[]) => Launch): { log: string; pid: number | undefined } {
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
  return { log, pid: child.pid };
}

const CONFIRM_LABEL_WORDS: Record<ConfirmRecord['action'], number> = { stop: 2, answer: 2, send: 1, start: 1, dispatch: 1, pr: 3, review: 1 };

interface Outcome { ok: boolean; text: string }

async function perform(record: ConfirmRecord, paths: LeadPaths, launch: (args: string[]) => Launch): Promise<Outcome> {
  const failed = (err: unknown) => ({ ok: false, text: `Could not ${record.label.charAt(0).toLowerCase()}${record.label.slice(1)}: ${err instanceof Error ? err.message : String(err)}` });
  if (record.action === 'start' || record.action === 'dispatch' || record.action === 'review') {
    try {
      if (record.linearArgv) await runLinear(record.linearArgv);
      const { log } = spawnLeadWorker(paths, record.argv, launch);
      if (record.action === 'review') return { ok: true, text: `Started a reviewer (${record.argv[1]}) on ${record.label.replace(/^Review\s+/, '')}. Log: ${log}` };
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
  if (record.action === 'stop') return { ok: true, text: `Stopped ${record.label.replace(/^Stop\s+/, '')}.` };
  return { ok: true, text: `Done: ${record.label}.` };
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
    if (!auto || auto.state === 'pending') throw err;
    if (auto.state === 'cancelled') throw new LeadToolError(`Already undone: ${auto.label}, at ${auto.at}.`);
    const ran = auto.state === 'done' ? `it already ran at ${auto.at}` : `it already ran and failed at ${auto.at}`;
    throw new LeadToolError(`${choice.cancel ? 'Too late to undo' : 'Already run'}: ${auto.label}: ${ran}.`);
  }
}

export async function runConfirm(
  token: string,
  emit: (e: LeadEvent) => void,
  launch: (args: string[]) => Launch = agentsCliLaunch,
  choice: ConfirmChoice = {},
): Promise<boolean> {
  if ([choice.skip, choice.cancel, choice.text !== undefined].filter(Boolean).length > 1) throw new LeadToolError('Choose one of --text, --skip or --cancel.');
  const record = claimOrExplain(token, choice);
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
    outcome = { ok: true, text: `Undone: ${record.label}. Nothing was sent${record.action === 'answer' ? '; the draft stays on the card' : ''}.` };
  } else {
    emit({ type: 'tool', id: toolId, label, cmd, state: 'run' });
    outcome = await perform(record, paths, launch);
    secs = Math.round((Date.now() - startedAt) / 10) / 100;
    emit({ type: 'tool', id: toolId, label, state: outcome.ok ? 'ok' : 'fail', secs });
    if (outcome.ok && choice.text !== undefined) outcome = { ok: true, text: `${outcome.text.replace(/\.$/, '')}, with your edit.` };
  }
  settle(dropped ? 'cancelled' : outcome.ok ? 'done' : 'failed', outcome.ok ? undefined : outcome.text);
  if (!outcome.ok) {
    emit({ type: 'error', message: outcome.text });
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
    ask: `${choice.skip ? 'skip' : choice.cancel ? 'undo' : choice.auto ? 'auto' : 'confirm'} ${record.token}: ${record.label}`,
    text: outcome.text,
    summary,
    refs,
    tools: dropped ? [] : [{ label, cmd, state: 'ok', secs }],
    session: record.sessionId ?? '',
    timing,
  });
  return true;
}
