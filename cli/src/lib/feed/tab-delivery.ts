import fs from 'node:fs';
import path from 'node:path';
import { getFeedDir } from '../state.js';
import { emit } from './events.js';

export interface TabDelivery {
  id: string;
  sessionId: string;
  text: string;
  enter: boolean;
  at: string;
}

export const TAB_DELIVERY_TTL_MS = 15_000;
const POLL_MS = 250;

function deliveryDir(root?: string): string {
  return path.join(root ?? getFeedDir(), 'deliveries');
}

function deliveryPath(sessionId: string, root?: string): string {
  return path.join(deliveryDir(root), `${sessionId.replace(/[^A-Za-z0-9._-]/g, '-')}.json`);
}

export function tabDeliveryDir(root?: string): string {
  return deliveryDir(root);
}

export function readTabDelivery(sessionId: string, root?: string, nowMs: number = Date.now()): TabDelivery | undefined {
  try {
    const d = JSON.parse(fs.readFileSync(deliveryPath(sessionId, root), 'utf8')) as TabDelivery;
    if (!d || d.sessionId !== sessionId || typeof d.text !== 'string') return undefined;
    return nowMs - Date.parse(d.at) <= TAB_DELIVERY_TTL_MS ? d : undefined;
  } catch {
    return undefined;
  }
}

function removeTabDelivery(d: TabDelivery, root?: string): void {
  const current = readTabDelivery(d.sessionId, root, Number.NEGATIVE_INFINITY);
  if (current && current.id !== d.id) return;
  try { fs.unlinkSync(deliveryPath(d.sessionId, root)); } catch { }
}

function sizeOf(file: string | undefined): number {
  if (!file) return 0;
  try { return fs.statSync(file).size; } catch { return 0; }
}

function appendedSince(file: string, from: number): string {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (size <= from) return '';
    const buf = Buffer.alloc(size - from);
    fs.readSync(fd, buf, 0, buf.length, from);
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function received(appended: string, text: string): boolean {
  if (!appended) return false;
  const probe = Array.from(text.trim()).slice(0, 60).join('');
  if (probe.length <= 1) return appended.includes('"tool_result"');
  return appended.includes(JSON.stringify(probe).slice(1, -1));
}

export type TabDeliveryResult =
  | { delivered: true; id: string }
  | { delivered: false; id: string; reason: string; touched: boolean };

const EDITOR_TAKES_MS = TAB_DELIVERY_TTL_MS + 60_000;
const UNCONFIRMED_KEEP_MS = 10 * 60_000;
const unconfirmed = new Map<string, { id: string; at: number; transcript: string; from: number }>();

function priorAttempt(sessionId: string, text: string, transcript: string, nowMs: number) {
  for (const [key, p] of unconfirmed) if (nowMs - p.at > UNCONFIRMED_KEEP_MS) unconfirmed.delete(key);
  const key = `${sessionId}\0${text}`;
  const prior = unconfirmed.get(key);
  if (!prior || prior.transcript !== transcript || Array.from(text.trim()).length <= 1) return { key };
  const landed = appendedSince(transcript, prior.from).includes(JSON.stringify(text.trim()).slice(1, -1));
  return { key, prior, landed };
}

export async function deliverToTab(input: {
  sessionId: string;
  text: string;
  enter?: boolean;
  transcript?: string;
  root?: string;
  timeoutMs?: number;
}): Promise<TabDeliveryResult> {
  if (!input.transcript) {
    emit('tab.delivery', { phase: 'refused', toSession: input.sessionId, reason: 'no_transcript' });
    return { delivered: false, id: '', touched: false, reason: 'This session has no transcript to confirm a delivery, so nothing was sent.' };
  }
  const at = new Date();
  const { key, prior, landed } = priorAttempt(input.sessionId, input.text, input.transcript, at.getTime());
  unconfirmed.delete(key);
  if (prior && landed) {
    emit('tab.delivery', { phase: 'received_late', toSession: input.sessionId, deliveryId: prior.id, chars: input.text.length });
    return { delivered: true, id: prior.id };
  }
  const reoffer = prior && at.getTime() - prior.at <= EDITOR_TAKES_MS ? prior : undefined;
  const delivery: TabDelivery = {
    id: reoffer?.id ?? `tab-${input.sessionId.slice(0, 8)}-${at.getTime()}`,
    sessionId: input.sessionId,
    text: input.text,
    enter: input.enter !== false,
    at: at.toISOString(),
  };
  const from = sizeOf(input.transcript);
  fs.mkdirSync(deliveryDir(input.root), { recursive: true, mode: 0o700 });
  const file = deliveryPath(input.sessionId, input.root);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(delivery), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
  const line = { toSession: input.sessionId, deliveryId: delivery.id, enter: delivery.enter, chars: input.text.length };
  emit('tab.delivery', { phase: 'sent', ...line });
  const deadline = at.getTime() + Math.min(input.timeoutMs ?? TAB_DELIVERY_TTL_MS, TAB_DELIVERY_TTL_MS);
  try {
    while (Date.now() < deadline) {
      if (input.transcript && received(appendedSince(input.transcript, from), input.text)) {
        emit('tab.delivery', { phase: 'received', ...line, ms: Date.now() - at.getTime() });
        return { delivered: true, id: delivery.id };
      }
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
    const touched = sizeOf(input.transcript) > from;
    if (!touched) unconfirmed.set(key, { id: delivery.id, at: at.getTime(), transcript: input.transcript, from: reoffer?.from ?? from });
    emit('tab.delivery', { phase: 'no_receipt', ...line, ms: Date.now() - at.getTime(), touched });
    return {
      delivered: false,
      id: delivery.id,
      touched,
      reason: `No editor window holding this session's tab typed it within ${Math.round(TAB_DELIVERY_TTL_MS / 1000)} seconds.`,
    };
  } finally {
    removeTabDelivery(delivery, input.root);
  }
}
