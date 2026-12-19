
import * as fs from 'fs';
import * as path from 'path';
import { getSystemAgentsDir } from '../state.js';
import { isAlive, captureProcessStartTime } from '../platform/process.js';
import { SSH_CONN_FAILURE_CODE } from '../ssh-exec.js';
import { upsertSession } from '../session/db.js';
import type { SessionMeta, SessionAgentId } from '@phnx-labs/sessions-cli/reader';
import { isSessionTrackedAgent } from '@phnx-labs/sessions-cli/reader';
import { localLogPath, updateTask, type HostTask } from './tasks.js';
import { parseSessionIdMarker } from './session-marker.js';
import { deriveShortId } from '../text/short-id.js';
import { normalizeHost } from '../machine-id.js';
import { writePidSessionEntry } from '../session/pid-registry.js';
import { launchIdentityEnv, launchOrigin } from '../launch-identity.js';
import { resolveActor } from '../actor.js';

interface HostSessionContext {
  cwd: string;
  prompt: string;
}

export function hostSessionMeta(task: HostTask, ctx: HostSessionContext): SessionMeta | null {

  const id = task.sessionId;
  if (!id) return null;
  if (!isSessionTrackedAgent(task.agent)) return null;

  return {
    id,
    shortId: deriveShortId(id),
    agent: task.agent as SessionAgentId,
    timestamp: task.createdAt,
    cwd: ctx.cwd,
    filePath: '',
    machine: normalizeHost(task.host),
    topic: ctx.prompt.split('\n')[0]?.slice(0, 120) || undefined,
    label: task.name || `[host/${task.host}]`,
  };
}

export function registerHostSession(task: HostTask, ctx: HostSessionContext): void {
  const meta = hostSessionMeta(task, ctx);
  if (!meta) return;
  try {
    upsertSession(meta, '');
  } catch {
  }
}

export function captureRemoteSessionId(task: HostTask): HostTask | null {
  if (task.sessionId) return null;
  let text: string;
  try {
    text = fs.readFileSync(localLogPath(task.id), 'utf8');
  } catch {
    return null;
  }
  const captured = parseSessionIdMarker(text);
  if (!captured) return null;
  return updateTask(task.id, { sessionId: captured });
}

interface InteractiveHostSessionContext {
  cwd: string;
  host: string;
  agent: string;
  sessionId: string;
  name?: string;
  createdAt?: string;
}

export function registerInteractiveHostSession(ctx: InteractiveHostSessionContext): void {

  if (!isSessionTrackedAgent(ctx.agent)) return;
  try {
    upsertSession(
      {
        id: ctx.sessionId,
        shortId: deriveShortId(ctx.sessionId),
        agent: ctx.agent as SessionAgentId,
        timestamp: ctx.createdAt ?? new Date().toISOString(),
        cwd: ctx.cwd,
        filePath: '',
        machine: normalizeHost(ctx.host),
        label: ctx.name || `[host/${ctx.host}]`,
      },
      '',
    );
  } catch {
  }
}

// A `--device` tab shows a session another machine runs, so it must never bind a local transcript.
export function recordRelayedLaunch(ctx: { host: string; agent: string; cwd: string; sessionId?: string; launchId?: string }): void {
  const actor = resolveActor();
  writePidSessionEntry({
    pid: process.pid,
    agent: ctx.agent,
    sessionId: ctx.sessionId,
    cwd: ctx.cwd,
    actor: actor.id,
    initiatedBy: actor.kind,
    launchId: ctx.launchId,
    terminalId: launchIdentityEnv().AGENT_TERMINAL_ID,
    originTerminal: launchOrigin(),
    machine: normalizeHost(ctx.host),
    startedAtMs: Date.now(),
  });
}

interface RemoteAttach {
  sessionId: string;
  host: string;
  agent?: string;
  cwd: string;
  pid: number;
  pidStartTime: string | null;
  attachedAtMs: number;
  reconnectingSinceMs?: number;
  endedAtMs?: number;
}

const DROPPED_MAX_AGE_MS = 30 * 24 * 3_600_000;

export function remoteAttachDir(): string {
  return path.join(getSystemAgentsDir(), 'remote-attach');
}

function remoteAttachPath(sessionId: string, pid: number): string {
  return path.join(remoteAttachDir(), `${sessionId}.${pid}.json`);
}

export function recordRemoteAttach(ctx: { sessionId: string; host: string; agent?: string; cwd: string }): void {
  const rec: RemoteAttach = {
    ...ctx,
    pid: process.pid,
    pidStartTime: captureProcessStartTime(process.pid),
    attachedAtMs: Date.now(),
  };
  writeRemoteAttach(rec);
}

function writeRemoteAttach(rec: RemoteAttach): void {
  const file = remoteAttachPath(rec.sessionId, rec.pid);
  try {
    fs.mkdirSync(remoteAttachDir(), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(rec));
    fs.renameSync(`${file}.tmp`, file);
  } catch {
  }
}

function updateOwnRemoteAttach(sessionId: string, patch: (rec: RemoteAttach) => RemoteAttach): void {
  const rec = readRemoteAttaches().find((r) => r.sessionId === sessionId && r.pid === process.pid);
  if (rec) writeRemoteAttach(patch(rec));
}

export function markRemoteAttachReconnecting(sessionId: string, sinceMs: number | null): void {
  updateOwnRemoteAttach(sessionId, ({ reconnectingSinceMs: _was, ...rec }) => (sinceMs === null ? rec : { ...rec, reconnectingSinceMs: sinceMs }));
}

export function endRemoteAttach(sessionId: string, exitCode: number): void {
  if (REMOTE_ATTACH_KEEP_CODES.has(exitCode)) {
    updateOwnRemoteAttach(sessionId, ({ reconnectingSinceMs: _was, ...rec }) => ({ ...rec, endedAtMs: Date.now() }));
    return;
  }
  forgetRemoteAttach(sessionId);
}

const REMOTE_ATTACH_KEEP_CODES = new Set([SSH_CONN_FAILURE_CODE, 254, 130]);

export function forgetRemoteAttach(sessionId: string, pid?: number): void {
  for (const rec of readRemoteAttaches()) {
    if (rec.sessionId !== sessionId || (pid !== undefined && rec.pid !== pid)) continue;
    try {
      fs.rmSync(remoteAttachPath(rec.sessionId, rec.pid));
    } catch {
    }
  }
}

function readRemoteAttaches(): RemoteAttach[] {
  let names: string[];
  try {
    names = fs.readdirSync(remoteAttachDir());
  } catch {
    return [];
  }
  return names.filter((name) => name.endsWith('.json')).flatMap((name) => {
    try {
      return [JSON.parse(fs.readFileSync(path.join(remoteAttachDir(), name), 'utf8')) as RemoteAttach];
    } catch {
      return [];
    }
  });
}

function attachProcessAlive(rec: RemoteAttach): boolean {
  if (!isAlive(rec.pid)) return false;
  if (rec.pidStartTime === null) return true;
  const now = captureProcessStartTime(rec.pid, { fresh: true });
  return now === null || now === rec.pidStartTime;
}

export interface DroppedRemoteSession {
  sessionId: string;
  host: string;
  agent?: string;
  cwd: string;
  droppedSinceMs: number;
}

export function droppedRemoteSessions(nowMs = Date.now()): DroppedRemoteSession[] {
  return droppedAttaches(readRemoteAttaches(), nowMs, attachProcessAlive)
    .map((r) => ({ sessionId: r.sessionId, host: r.host, agent: r.agent, cwd: r.cwd, droppedSinceMs: r.attachedAtMs }));
}

function droppedAttaches(all: RemoteAttach[], nowMs: number, alive: (rec: RemoteAttach) => boolean): RemoteAttach[] {
  const recs = all.filter((r) => nowMs - r.attachedAtMs < DROPPED_MAX_AGE_MS);
  const attachedNow = new Set(recs.filter(alive).map((r) => r.sessionId));
  const latest = new Map<string, RemoteAttach>();
  for (const r of recs) {
    if (attachedNow.has(r.sessionId)) continue;
    const prev = latest.get(r.sessionId);
    if (!prev || r.attachedAtMs > prev.attachedAtMs) latest.set(r.sessionId, r);
  }
  return [...latest.values()].sort((a, b) => b.attachedAtMs - a.attachedAtMs);
}

export interface TabConnection {
  state: 'reconnecting' | 'dropped';
  host: string;
  sinceMs?: number;
}

const START_TIME_RECHECK_MS = 60_000;
const startTimeCheckedAt = new Map<number, number>();

function attachProcessAliveCached(rec: RemoteAttach, nowMs: number): boolean {
  if (!isAlive(rec.pid)) {
    startTimeCheckedAt.delete(rec.pid);
    return false;
  }
  if (rec.pidStartTime === null) return true;
  const checked = startTimeCheckedAt.get(rec.pid);
  const fresh = checked === undefined || nowMs - checked >= START_TIME_RECHECK_MS;
  if (fresh) startTimeCheckedAt.set(rec.pid, nowMs);
  const now = captureProcessStartTime(rec.pid, { fresh });
  return now === null || now === rec.pidStartTime;
}

export function remoteTabConnections(nowMs = Date.now()): Map<string, TabConnection> {
  const recs = readRemoteAttaches();
  for (const r of recs) {
    if (nowMs - r.attachedAtMs < DROPPED_MAX_AGE_MS || isAlive(r.pid)) continue;
    try { fs.rmSync(remoteAttachPath(r.sessionId, r.pid)); } catch {}
  }
  const alive = (rec: RemoteAttach) => attachProcessAliveCached(rec, nowMs);
  const out = new Map<string, TabConnection>();
  for (const r of droppedAttaches(recs, nowMs, alive)) {
    out.set(r.sessionId, { state: 'dropped', host: r.host, ...(r.endedAtMs !== undefined ? { sinceMs: r.endedAtMs } : {}) });
  }
  for (const r of recs) {
    if (r.reconnectingSinceMs !== undefined && alive(r)) out.set(r.sessionId, { state: 'reconnecting', host: r.host, sinceMs: r.reconnectingSinceMs });
  }
  return out;
}

const TAB_SWEEP_MS = 5_000;
const TAB_WATCH_SETTLE_MS = 250;

export function watchRemoteTabConnections(signal: AbortSignal, onChange: (tabs: Map<string, TabConnection>) => void): void {
  let last = '';
  const sweep = () => {
    const tabs = remoteTabConnections();
    const key = JSON.stringify([...tabs].sort(([a], [b]) => a.localeCompare(b)));
    if (key === last) return;
    last = key;
    onChange(tabs);
  };
  let watcher: fs.FSWatcher | undefined;
  let pending: NodeJS.Timeout | undefined;
  const soon = () => { pending ??= setTimeout(() => { pending = undefined; sweep(); }, TAB_WATCH_SETTLE_MS); };
  try {
    fs.mkdirSync(remoteAttachDir(), { recursive: true });
    watcher = fs.watch(remoteAttachDir(), soon);
    watcher.on('error', () => watcher?.close());
  } catch {
  }
  const timer = setInterval(sweep, TAB_SWEEP_MS);
  timer.unref?.();
  signal.addEventListener('abort', () => { clearInterval(timer); clearTimeout(pending); watcher?.close(); }, { once: true });
  sweep();
}

