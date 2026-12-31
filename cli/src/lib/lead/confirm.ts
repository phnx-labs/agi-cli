import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { atomicWriteJsonSync } from '../fs-atomic.js';
import { confirmsDir, ensureLeadRoot } from './paths.js';

export const CONFIRM_TTL_MS = 10 * 60 * 1000;

const TOKEN_RE = /^c_[0-9a-f]{16}$/;

export const CONFIRM_ACTIONS = ['stop', 'answer', 'send', 'start', 'dispatch', 'pr', 'review'] as const;
export type ConfirmAction = typeof CONFIRM_ACTIONS[number];

export interface HeldAction {
  project: string;
  action: ConfirmAction;
  argv: string[];
  label: string;
  detail?: string;
  sessionId?: string;
  key?: string;
  linearArgv?: string[];
}

export interface ConfirmRecord extends HeldAction {
  token: string;
  createdAtMs: number;
  expiresAtMs: number;
}

export function isEditable(held: Pick<HeldAction, 'action' | 'argv'>): boolean {
  return Array.isArray(held.argv) && (held.action === 'send' || (held.action === 'answer' && held.argv[3] === '--text'));
}

export class ConfirmError extends Error {
  constructor(message: string, readonly reason: 'invalid' | 'unknown' | 'expired' | 'already-ran' | 'already-failed' | 'already-undone' | 'running') {
    super(message);
  }
}

function tokenPath(token: string): string {
  return path.join(confirmsDir(), `${token}.json`);
}

export function mintConfirm(input: HeldAction, nowMs = Date.now()): ConfirmRecord {
  ensureLeadRoot();
  fs.mkdirSync(confirmsDir(), { recursive: true, mode: 0o700 });
  const record: ConfirmRecord = {
    token: `c_${randomBytes(8).toString('hex')}`,
    ...input,
    createdAtMs: nowMs,
    expiresAtMs: nowMs + CONFIRM_TTL_MS,
  };
  atomicWriteJsonSync(tokenPath(record.token), record);
  return record;
}

export function claimConfirm(token: string, nowMs = Date.now(), edit?: (record: ConfirmRecord) => ConfirmRecord): ConfirmRecord {
  if (!TOKEN_RE.test(token)) throw new ConfirmError(`'${token}' is not a confirm token (expected c_ and 16 hex characters).`, 'invalid');
  const file = tokenPath(token);
  const claimed = `${file}.claimed-${process.pid}`;
  try {
    fs.renameSync(file, claimed);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new ConfirmError(`Confirm token ${token} is unknown or was already used.`, 'unknown');
    }
    throw err;
  }
  const record = JSON.parse(fs.readFileSync(claimed, 'utf-8')) as ConfirmRecord;
  if (nowMs > record.expiresAtMs) {
    fs.unlinkSync(claimed);
    throw new ConfirmError(`Confirm token ${token} expired ${Math.round((nowMs - record.expiresAtMs) / 1000)}s ago; ask the Lead again.`, 'expired');
  }
  let out: ConfirmRecord;
  try {
    out = edit ? edit(record) : record;
  } catch (err) {
    fs.renameSync(claimed, file);
    throw err;
  }
  fs.unlinkSync(claimed);
  return out;
}

export function readConfirm(token: string): ConfirmRecord | undefined {
  if (!TOKEN_RE.test(token)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(tokenPath(token), 'utf-8')) as ConfirmRecord;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

export function sweepExpiredConfirms(nowMs = Date.now()): number {
  let names: string[];
  try {
    names = fs.readdirSync(confirmsDir());
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw err;
  }
  let removed = 0;
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(confirmsDir(), name);
    const record = JSON.parse(fs.readFileSync(file, 'utf-8')) as ConfirmRecord;
    if (nowMs > record.expiresAtMs) {
      fs.rmSync(file, { force: true });
      removed++;
    }
  }
  return removed;
}
