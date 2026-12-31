import * as fs from 'node:fs';
import { atomicWriteFileSync, atomicWriteJsonSync } from '../fs-atomic.js';
import type { LeadEngine, LeadRef, LeadTiming } from './events.js';
import type { LeadPaths } from './paths.js';
import type { RosterSnapshot } from './roster.js';

export interface LeadSessionState {
  sessionId: string;
  model: string;
  account?: string;
  startedAtMs: number;
  turns: number;
  briefed: boolean;
  brief: string[];
  rules?: string;
  contextTokens?: number;
  contextWindow?: number;
  lastTurnAtMs?: number;
  lastEngine?: LeadEngine;
  rotatedFrom?: string;
  roster?: RosterSnapshot;
}

export interface LeadHistoryTool {
  label: string;
  cmd: string;
  state: 'ok' | 'fail' | 'run';
  secs: number;
}

export const DRAFT_TURN_PREFIX = '[New asks]';

export const HISTORY_TRIGGERS = ['asks', 'confirm', 'auto', 'skip', 'undo'] as const;
export type LeadHistoryTrigger = typeof HISTORY_TRIGGERS[number];
export type ConfirmTrigger = Exclude<LeadHistoryTrigger, 'asks'>;
const CONFIRM_ASK_RE = /^(confirm|auto|skip|undo) ([cr]_[0-9a-f]{16}): /;

export interface LeadHistoryTurn {
  turn: string;
  at: string;
  ask: string;
  trigger?: LeadHistoryTrigger;
  token?: string;
  voice?: number;
  text: string;
  summary: string;
  refs: LeadRef[];
  tools?: LeadHistoryTool[];
  session: string;
  timing: LeadTiming;
}

export function readSessionState(paths: LeadPaths): LeadSessionState | null {
  try {
    return JSON.parse(fs.readFileSync(paths.session, 'utf-8')) as LeadSessionState;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

export function writeSessionState(paths: LeadPaths, state: LeadSessionState): void {
  atomicWriteJsonSync(paths.session, state);
}

export function clearSessionState(paths: LeadPaths): void {
  fs.rmSync(paths.session, { force: true });
}

export function readMemory(paths: LeadPaths): string {
  try {
    return fs.readFileSync(paths.memory, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw err;
  }
}

const OWNER_RULE_PREFIXES = ['Reply rule:', 'Banned phrase:', 'Tool choice:'] as const;
export const ALLOW_PREFIX = 'Allowed phrase:';
export const FORGET_PREFIX = 'Forget rule:';
export const DEFAULT_BANNED_PHRASES = ['let me check', "I'll add that", "I'll look into it"];

const ALL_PREFIXES = ['Reply rule:', 'Banned phrase:', 'Tool choice:', 'Allowed phrase:', 'Forget rule:'];

export function normalizeNote(note: string): string {
  const flat = note.replace(/\s+/g, ' ').trim().replace(/^[\s\-*•·–—"“”'‘’]+/, '');
  for (const p of ALL_PREFIXES) {
    const m = new RegExp(`^${p.slice(0, -1).replace(' ', ' ?')} ?:`, 'i').exec(flat);
    if (m) return `${p} ${flat.slice(m[0].length).trim()}`.trim();
  }
  return flat;
}

function noteText(line: string): string {
  return normalizeNote(line);
}

function startsWithPrefix(line: string, prefix: string): boolean {
  return noteText(line).toLowerCase().startsWith(prefix.toLowerCase());
}

export function isOwnerRule(line: string): boolean {
  return OWNER_RULE_PREFIXES.some((p) => startsWithPrefix(line, p));
}

export function isRuleChange(note: string): boolean {
  return isOwnerRule(note) || startsWithPrefix(note, ALLOW_PREFIX) || startsWithPrefix(note, FORGET_PREFIX);
}

export function phraseAfter(prefix: string, line: string): string | undefined {
  if (!startsWithPrefix(line, prefix)) return undefined;
  const rest = noteText(line).slice(prefix.length).trim();
  const quoted = /^["“](.+?)["”]/.exec(rest) ?? /^['‘](.+)['’](?=\s|$|\()/.exec(rest);
  const phrase = (quoted ? quoted[1] : rest.replace(/\s*\([^)]*\)\s*$/, '')).replace(/[.!?;,]+$/, '');
  return phrase.trim() || undefined;
}

export function samePhrase(a: string, b: string): boolean {
  const norm = (t: string) => t.toLowerCase().replace(/[‘’ʼ`]/g, "'").replace(/\s+/g, ' ').trim();
  return norm(a) === norm(b);
}

export function bannedPhrases(memory: string): string[] {
  const saved = memory.split('\n').flatMap((line) => phraseAfter('Banned phrase:', line) ?? []);
  return [...DEFAULT_BANNED_PHRASES, ...saved].filter((p, i, all) => all.findIndex((q) => samePhrase(p, q)) === i);
}

export function keepOwnerRules(previous: string, next: string): string {
  const rules = previous.split('\n').filter(isOwnerRule);
  const notes = next.split('\n').filter((l) => l.trim().length > 0 && !isRuleChange(l));
  return [...rules, ...notes].join('\n');
}

export function writeMemory(paths: LeadPaths, text: string): void {
  atomicWriteFileSync(paths.memory, text.endsWith('\n') ? text : `${text}\n`);
}

export const HISTORY_MAX_BYTES = 5 * 1024 * 1024;
export const LOG_MAX_BYTES = 2 * 1024 * 1024;

export function rotateIfLarge(file: string, maxBytes: number): void {
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  if (size >= maxBytes) fs.renameSync(file, `${file}.1`);
}

export function appendHistory(paths: LeadPaths, turn: LeadHistoryTurn, maxBytes = HISTORY_MAX_BYTES): void {
  rotateIfLarge(paths.history, maxBytes);
  fs.appendFileSync(paths.history, `${JSON.stringify(turn)}\n`);
}

export function appendLog(paths: LeadPaths, line: string, maxBytes = LOG_MAX_BYTES): void {
  rotateIfLarge(paths.log, maxBytes);
  fs.appendFileSync(paths.log, `${line}\n`);
}

function withTrigger(turn: LeadHistoryTurn): LeadHistoryTurn {
  if (turn.trigger) return turn;
  if (turn.ask.startsWith(DRAFT_TURN_PREFIX)) return { ...turn, ask: '', trigger: 'asks' };
  const confirm = CONFIRM_ASK_RE.exec(turn.ask);
  return confirm ? { ...turn, ask: '', trigger: confirm[1] as ConfirmTrigger, token: confirm[2] } : turn;
}

export function readHistory(paths: LeadPaths, limit?: number): LeadHistoryTurn[] {
  let raw: string;
  try {
    raw = fs.readFileSync(paths.history, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const turns: LeadHistoryTurn[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const turn = JSON.parse(line) as LeadHistoryTurn;
      turns.push(withTrigger(turn));
    } catch {
      continue;
    }
  }
  return limit === undefined ? turns : turns.slice(-limit);
}
