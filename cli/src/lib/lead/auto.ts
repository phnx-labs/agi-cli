import * as fs from 'node:fs';
import { atomicWriteJsonSync, ensureLockTarget, withFileLock } from '../fs-atomic.js';
import { markLeadDraft } from './drafts.js';
import { listLeadProjects, leadPaths, type LeadPaths } from './paths.js';

export const LEAD_MODES = ['ask', 'auto'] as const;
export type LeadMode = typeof LEAD_MODES[number];

export const AUTO_DELAY_MS = 5_000;
export const AUTO_SHOWN = 20;
export const AUTO_KEEP = 500;

export type AutoActionKind = 'answer' | 'review';
export type AutoState = 'pending' | 'done' | 'cancelled' | 'failed';

export interface AutoAction {
  token: string;
  action: AutoActionKind;
  label: string;
  detail?: string;
  sessionId?: string;
  key?: string;
  state: AutoState;
  runAtMs: number;
  at: string;
  error?: string;
  handedBack?: true;
  log?: string;
  commentUrl?: string;
}

export function isLeadMode(value: string): value is LeadMode {
  return (LEAD_MODES as readonly string[]).includes(value);
}

export function readLeadMode(paths: LeadPaths): LeadMode {
  let raw: string;
  try {
    raw = fs.readFileSync(paths.mode, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'ask';
    throw err;
  }
  const mode = (JSON.parse(raw) as { mode?: unknown }).mode;
  if (typeof mode !== 'string' || !isLeadMode(mode)) throw new Error(`${paths.mode} holds mode ${JSON.stringify(mode)}, not one of ${LEAD_MODES.join(', ')}.`);
  return mode;
}

export function writeLeadMode(paths: LeadPaths, mode: LeadMode): void {
  atomicWriteJsonSync(paths.mode, { mode });
}

export function readAutoActions(paths: LeadPaths): AutoAction[] {
  try {
    return JSON.parse(fs.readFileSync(paths.auto, 'utf-8')) as AutoAction[];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

function updateAutoActions(paths: LeadPaths, fn: (list: AutoAction[]) => AutoAction[]): void {
  ensureLockTarget(paths.auto, '[]');
  withFileLock(paths.auto, () => {
    const raw = fs.readFileSync(paths.auto, 'utf-8');
    atomicWriteJsonSync(paths.auto, fn(raw.trim() ? JSON.parse(raw) as AutoAction[] : []).slice(0, AUTO_KEEP));
  });
}

export function recordAutoAction(paths: LeadPaths, action: Omit<AutoAction, 'state' | 'at'>, nowMs = Date.now()): AutoAction {
  const record: AutoAction = { ...action, state: 'pending', at: new Date(nowMs).toISOString() };
  updateAutoActions(paths, (list) => [record, ...list.filter((a) => a.token !== action.token)]);
  return record;
}

export function settleAutoAction(paths: LeadPaths, token: string, state: Exclude<AutoState, 'pending'>, error?: string, nowMs = Date.now(), commentUrl?: string): boolean {
  let moved = false;
  updateAutoActions(paths, (list) => list.map((a) => {
    if (a.token !== token || (a.state !== 'pending' && !a.handedBack)) return a;
    moved = true;
    const { handedBack: _back, error: _error, ...rest } = a;
    return { ...rest, state, at: new Date(nowMs).toISOString(), ...(error !== undefined ? { error } : {}), ...(commentUrl !== undefined ? { commentUrl } : {}) };
  }));
  return moved;
}

export function handBackAutoAction(paths: LeadPaths, token: string, state: 'cancelled' | 'failed', why: string, nowMs = Date.now()): AutoAction | undefined {
  let handed: AutoAction | undefined;
  updateAutoActions(paths, (list) => list.map((a) => {
    if (a.token !== token || a.state !== 'pending') return a;
    handed = { ...a, state, at: new Date(nowMs).toISOString(), error: why, handedBack: true };
    return handed;
  }));
  return handed;
}

export function noteAutoRunning(paths: LeadPaths, token: string, log: string): void {
  updateAutoActions(paths, (list) => list.map((a) => (a.token === token && a.state === 'pending' ? { ...a, log } : a)));
}

export function handBackOverdue(paths: LeadPaths, why: string, nowMs = Date.now()): AutoAction[] {
  const overdue = readAutoActions(paths).filter((a) => a.state === 'pending' && a.runAtMs < nowMs && a.log === undefined);
  for (const a of overdue) {
    handBackAutoAction(paths, a.token, 'failed', why, nowMs);
    if (a.action === 'answer' && a.key) markLeadDraft(a.key, 'failed');
  }
  return overdue;
}

export function alreadyHandled(paths: LeadPaths, key: string | undefined, label: string, action: AutoActionKind): AutoAction | undefined {
  return readAutoActions(paths).find((a) => (key !== undefined && a.key === key) || (action === 'review' && a.action === 'review' && a.label === label));
}

export function findAutoAction(token: string): AutoAction | undefined {
  for (const project of listLeadProjects()) {
    const hit = readAutoActions(leadPaths(project)).find((a) => a.token === token);
    if (hit) return hit;
  }
  return undefined;
}

export const OWNER_ONLY_TERMS: Record<string, RegExp> = {
  money: /[$€£¥₹]|\b\d+(?:[.,]\d+)?\s?(?:usd|eur|gbp|dollars?|euros?|pounds?|bucks)\b|\b(?:money|costs?|costing|buy(?:s|ing)?|bought|purchas(?:e|es|ed|ing)|spend(?:s|ing)?|spent|pay(?:s|ing|ment|ments)?|paid|price[sd]?|pricing|invoices?|billing|billed|refunds?|charges?|subscri(?:be|bed|ption|ptions)|upgrad(?:e|es|ed|ing)|downgrad(?:e|es|ed|ing)|plans?|cancel(?:s|led|ling|lation)?)\b/i,
  publishing: /\b(?:ship(?:s|ped|ping)?|merg(?:e|es|ed|ing)|prod(?:uction)?|go(?:es|ing)?[\s-]live|launch(?:es|ed|ing)?|publish(?:es|ed|ing)?|releas(?:e|es|ed|ing)|deploy(?:s|ed|ing|ment)?|push(?:es|ed|ing)?\s+(?:it\s+)?(?:to\s+)?(?:origin\s+)?(?:main|master))\b/i,
  deleting: /\b(?:delet(?:e|es|ed|ing|ion)|remov(?:e|es|ed|ing|al)|drop(?:s|ped|ping)?|truncat(?:e|es|ed|ing)|purg(?:e|es|ed|ing)|wip(?:e|es|ed|ing)|destroy(?:s|ed|ing)?|eras(?:e|es|ed|ing)|rm|reset\s+--hard|git\s+reset|force[\s-]?push(?:es|ed|ing)?)\b|--force\b|--hard\b|\bpush\b[^\n]*\s-f\b|\s-f\s+origin\b/i,
  credentials: /\b(?:passwords?|credentials?|tokens?|secrets?|api[\s_-]?keys?|sign(?:ing)?[\s-]?in|log(?:ging)?[\s-]?in|login|2fa|two[\s-]factor)\b/i,
  'someone outside': /\b(?:send|sends|sending|sent|email|emails|emailed|e-mail|mail|message|reply|post|dm)\b.{0,40}\b(?:customers?|clients?|users?|externals?|partners?|investors?|vendors?|press|public|everyone)\b/i,
};

export function ownerOnlyReason(...texts: Array<string | undefined>): string | undefined {
  for (const [why, re] of Object.entries(OWNER_ONLY_TERMS)) {
    if (texts.some((t) => t !== undefined && re.test(t))) return why;
  }
  return undefined;
}
