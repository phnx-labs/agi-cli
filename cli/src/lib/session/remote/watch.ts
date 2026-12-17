import { projectChildMessages } from '../glance-files.js';
import { SessionProjection } from '../projection.js';
import { isLeadCwd } from '../../lead/visibility.js';
import { canonicalProjectName, confirmedProjectForCwd, listProjectDefsCached, type ProjectDef } from '../../projects.js';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { loadDevices, isDialableDevice } from '../../devices/registry.js';
import { resolveDeviceProfile } from '../../devices/resolve-profile.js';
import { machineId, normalizeHost } from '../../machine-id.js';
import { shellQuote } from '../../ssh-exec.js';
import { streamFromPeer } from './peer-stream.js';
import { watchRemoteTabConnections } from '../../hosts/session-index.js';
import { buildWindowsAgentsCommand, remoteShellFor } from '../../hosts/remote-cmd.js';
import { artifactKind, deriveImportantMessage, deriveSessionRecap, isReapableOrphan, prsFromUrls, sessionAccountLabel, type ActiveSession, type WatchSubagent } from '../active.js';
import { loadSessionPreviewDigest, readCachedPreviewDigest } from '../preview-digest.js';
import { indexArtifactSidecars, mergeArtifacts } from '@phnx-labs/sessions-cli/reader';
import { listNativeAccounts } from '../../account-registry.js';
import { readMeta } from '../../state.js';
import { getSessionWorkstream, querySessions, readSessionSummaryAny, readSessionTimelineAny } from '../db.js';
import { linearIssueUrl } from '@phnx-labs/sessions-cli/reader';
import { sessionAgentSupportsResume } from '../recovery.js';
import { presenceFromStore } from '../detached.js';
import { SESSION_AGENTS, type SessionMeta } from '@phnx-labs/sessions-cli/reader';
import {
  activeSessionsJournalPath,
  activeSessionJournalIdentity,
  readActiveSessionsCache,
  noteActiveSessionsJournalReader,
  resolveStreamSummaryState,
  type ActiveSessionsJournalRecord,
} from '../session-cache.js';

const SESSION_WATCH_VERSION = 1 as const;
export const SESSION_WATCH_HEARTBEAT_MS = 15_000;
const SESSION_WATCH_PREVIOUS_LIMIT = 50;

export type SessionWatchScopeStatus = 'available' | 'unavailable';

export type SessionWatchEnvelope =
  | { version: 1; type: 'reset'; streamId: string; sequence: number; capturedAt: number; scope: string; rows: SessionWatchRow[] }
  | { version: 1; type: 'upsert'; streamId: string; sequence: number; capturedAt: number; scope: string; rowKey: string; row: SessionWatchRow }
  | { version: 1; type: 'remove'; streamId: string; sequence: number; capturedAt: number; scope: string; rowKey: string }
  | { version: 1; type: 'scope'; streamId: string; sequence: number; capturedAt: number; scope: string; status: SessionWatchScopeStatus; reason?: string }
  | { version: 1; type: 'heartbeat'; streamId: string; sequence: number; scope: string; capturedAt: number };

export interface SessionWatchRow extends Omit<ActiveSession, 'viewingIn' | 'context'> {
  context: ActiveSession['context'] | 'recent';
  observerTerminals?: {
    device: string; terminalId?: string; launchId?: string; viewingIn: string | null; workspaceDir?: string; provenance?: ActiveSession['provenance'];
    connection?: { state: 'reconnecting' | 'dropped'; sinceMs?: number };
  }[];
  branch?: string;
  rowKey: string;
  sourceDevice: string;
  delivery?: import('../../feed/tab-delivery.js').TabDelivery;
  prFacts?: import('../../feed/pr-facts.js').PrFact[];
  confirmedProject: string | null;
  previous: boolean;
  resumable: boolean;
  unwatched: boolean;
  viewingIn: string | null;
  recovery: { command: 'agents'; args: string[]; cwd?: string } | null;
}

export function sessionWatchRowKey(scope: string, row: ActiveSession): string {
  const identity = activeSessionJournalIdentity(row);
  return createHash('sha256').update(`${scope}\0${identity}`).digest('base64url').slice(0, 22);
}

export function toSessionWatchRow(scope: string, row: ActiveSession): SessionWatchRow {
  const rowKey = sessionWatchRowKey(scope, row);
  const resumable = Boolean(row.sessionId) && !isReapableOrphan(row);
  const previous = row.status === 'closed'
    || row.status === 'crashed'
    || (row.status === 'abandoned' && row.pidAlive === false);
  const viewingIn = row.viewingIn
    ? [row.viewingIn.app, row.viewingIn.tab ? `tab ${row.viewingIn.tab}` : undefined].filter(Boolean).join(' ')
    : null;
  return {
    ...row,
    summaryState: resolveStreamSummaryState(row.summaryState),
    confirmedProject: confirmedProjectForCwd(row.cwd) ?? null,
    rowKey,
    sourceDevice: scope,
    previous,
    resumable,
    unwatched: !viewingIn,
    viewingIn,
    recovery: resumable
      ? { command: 'agents', args: ['ps', 'focus', row.sessionId!], ...(row.cwd ? { cwd: row.cwd } : {}) }
      : null,
  };
}

export function withCanonicalProject<T extends { confirmedProject: string | null }>(row: T, defs: ProjectDef[] = listProjectDefsCached()): T {
  if (!row.confirmedProject) return row;
  const name = canonicalProjectName(row.confirmedProject, defs);
  return name === row.confirmedProject ? row : { ...row, confirmedProject: name };
}

export function canonicalizePeerSessionEnvelope(event: SessionWatchEnvelope): SessionWatchEnvelope {
  if (event.type === 'reset') {
    const defs = listProjectDefsCached();
    return { ...event, rows: event.rows.map((row) => withCanonicalProject(row, defs)) };
  }
  if (event.type === 'upsert') return { ...event, row: withCanonicalProject(event.row) };
  return event;
}

function epochMs(value: string | undefined): number {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

function previousSubagent(agent: WatchSubagent) {
  if (agent.status !== 'running') return agent;
  return {
    ...agent,
    status: 'done' as const,
    ...(agent.messages ? { messages: projectChildMessages(agent.messages, 'done', true) } : {}),
  };
}

function previousSessionWatchRowKey(scope: string, sessionId: string): string {
  return createHash('sha256').update(`${scope}\0previous\0${sessionId}`).digest('base64url').slice(0, 22);
}

function previousRowCard(
  session: SessionMeta,
  request: ActiveSession['request'],
  attachments: ActiveSession['attachments'],
): Pick<ActiveSession, 'title' | 'forkOf' | 'lastAgentLine' | 'request' | 'userPromptClean' | 'userPromptKind' | 'todos' | 'artifacts' | 'importantMessage'> {
  const digest = readCachedPreviewDigest(session);
  const recap = deriveSessionRecap({
    ...session,
    tail: digest?.lastAssistant ? [digest.lastAssistant] : undefined,
    attachments,
    request,
  });
  const sidecars = indexArtifactSidecars().get(session.id) ?? [];
  const artifacts = mergeArtifacts(digest?.producedArtifacts ?? [], sidecars).map((artifact) => ({ ...artifact, kind: artifactKind(artifact.path) }));
  const todos = digest?.todos ?? session.todos;
  const importantMessage = deriveImportantMessage({ status: 'closed', lastAgentLine: recap.lastAgentLine });
  return {
    ...(recap.title ? { title: recap.title } : {}),
    ...(recap.forkOf ? { forkOf: recap.forkOf } : {}),
    ...(recap.lastAgentLine ? { lastAgentLine: recap.lastAgentLine } : {}),
    ...(recap.request ? { request: recap.request } : {}),
    ...(recap.userPromptClean ? { userPromptClean: recap.userPromptClean } : {}),
    ...(recap.userPromptKind ? { userPromptKind: recap.userPromptKind } : {}),
    ...(todos?.total ? { todos } : {}),
    ...(artifacts.length ? { artifacts } : {}),
    ...(importantMessage ? { importantMessage } : {}),
  };
}

export function toPreviousSessionWatchRow(scope: string, session: SessionMeta, accounts = listNativeAccounts(readMeta())): SessionWatchRow {
  const resumable = sessionAgentSupportsResume(session.agent);
  const sourceDevice = normalizeHost(session.machine ?? scope);
  const startedAtMs = epochMs(session.timestamp);
  const lastActivityMs = epochMs(session.lastActivity) || startedAtMs;
  const worktree = session.worktreeSlug && session.cwd
    ? { slug: session.worktreeSlug, path: session.cwd, ...(session.gitBranch ? { branch: session.gitBranch } : {}) }
    : undefined;
  const stored = readSessionSummaryAny(session.id);
  const summary = session.goal !== undefined || session.summaryState !== undefined
    ? {
        goal: session.goal,
        checkpoints: session.checkpoints,
        summaryChecklist: session.summaryChecklist,
        summaryState: session.summaryState,
      }
    : stored;
  const folded = readSessionTimelineAny(session.id);
  const workstream = getSessionWorkstream(session.id);
  const model = folded?.model ?? session.model;
  const card = previousRowCard(session, folded?.request, folded?.attachments);
  const presence = presenceFromStore(session.id);
  return {
    context: 'recent',
    kind: session.agent,
    ...(session.harness ? { harness: session.harness } : {}),
    sessionId: session.id,
    ...(session.cwd ? { cwd: session.cwd } : {}),
    ...(isLeadCwd(session.cwd) ? { lead: true } : {}),
    ...(session.project ? { project: session.project } : {}),
    confirmedProject: confirmedProjectForCwd(session.cwd) ?? null,
    ...(session.label ? { label: session.label } : {}),
    ...(session.generatedTitle ? { generatedTitle: session.generatedTitle } : {}),
    ...(workstream ? { workstream } : {}),
    ...(session.topic ? { topic: session.topic } : {}),
    ...(session.firstUserMessage ? { firstUserMessage: session.firstUserMessage } : {}),
    ...(session.version ? { version: session.version } : {}),
    ...(session.account ? { account: session.account } : {}),
    accountLabel: sessionAccountLabel(session.agent, session, accounts),
    ...(session.prUrl ? { pr: { url: session.prUrl, number: session.prNumber } } : {}),
    ...(session.prUrls ? { prs: prsFromUrls(session.prUrls) } : {}),
    ...(worktree ? { worktree } : {}),
    ...(session.gitBranch ? { branch: session.gitBranch } : {}),
    ...(session.ticketId ? { ticket: { id: session.ticketId, url: linearIssueUrl(session.ticketId) } } : {}),
    ...(session.createdTickets ? { createdTickets: session.createdTickets } : {}),
    ...(session.spawnedTeam ? { spawnedTeam: session.spawnedTeam } : {}),
    ...(session.tokenCount != null ? { tokenCount: session.tokenCount } : {}),
    ...(session.durationMs != null ? { durationMs: session.durationMs } : {}),
    ...(session.subAgentCount != null ? { subAgentCount: session.subAgentCount } : {}),
    ...(summary?.goal ? { goal: summary.goal } : {}),
    ...(summary?.checkpoints ? { checkpoints: summary.checkpoints } : {}),
    ...(summary?.summaryChecklist ? { summaryChecklist: summary.summaryChecklist } : {}),
    summaryState: resolveStreamSummaryState(summary?.summaryState),
    ...(stored?.recap ? { recap: stored.recap } : {}),
    ...(stored?.outcome ? { outcome: stored.outcome } : {}),
    ...card,
    ...(folded?.timeline ? { timeline: folded.timeline } : {}),
    ...(folded?.files ? { files: folded.files } : {}),
    ...(model ? { model } : {}),
    ...(folded?.failures ? { failures: folded.failures } : {}),
    ...(folded?.activityHistogram ? { activityHistogram: folded.activityHistogram } : {}),
    ...(folded?.userTurns ? { userTurns: folded.userTurns } : {}),
    ...(folded?.attachments ? { attachments: folded.attachments } : {}),
    ...(folded?.subagents ? { subagents: folded.subagents.map(previousSubagent), subAgentCount: folded.subagents.length } : {}),
    startedAtMs,
    lastActivityMs,
    status: 'closed',
    phase: 'done',
    pidAlive: false,
    rowKey: previousSessionWatchRowKey(scope, session.id),
    sourceDevice,
    previous: true,
    ...(presence ? { presence } : {}),
    resumable,
    unwatched: true,
    viewingIn: null,
    recovery: resumable
      ? { command: 'agents', args: ['ps', 'focus', session.id], ...(session.cwd ? { cwd: session.cwd } : {}) }
      : null,
  };
}

function demoteWatchRow(scope: string, row: SessionWatchRow): SessionWatchRow | null {
  if (!row.sessionId || row.rowKey === previousSessionWatchRowKey(scope, row.sessionId)) return null;
  const { presence: _livePresence, ...rest } = row;
  const presence = presenceFromStore(row.sessionId);
  return {
    ...rest,
    ...(row.subagents ? { subagents: row.subagents.map(previousSubagent) } : {}),
    ...(presence ? { presence } : {}),
    context: 'recent',
    status: 'closed',
    phase: 'done',
    pidAlive: false,
    rowKey: previousSessionWatchRowKey(scope, row.sessionId),
    previous: true,
    unwatched: true,
    viewingIn: null,
    recovery: row.resumable
      ? { command: 'agents', args: ['ps', 'focus', row.sessionId], ...(row.cwd ? { cwd: row.cwd } : {}) }
      : null,
  };
}

function isDurablePreviousRow(scope: string, row: SessionWatchRow): boolean {
  return Boolean(row.sessionId) && row.rowKey === previousSessionWatchRowKey(scope, row.sessionId!);
}

export function rowRecency(row: Pick<SessionWatchRow, 'lastActivityMs' | 'startedAtMs'>): number {
  return row.lastActivityMs ?? row.startedAtMs ?? 0;
}

function sameRow(a: SessionWatchRow, b: SessionWatchRow): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export class SessionWatchState {
  readonly streamId: string;
  private sequence = 0;
  private readonly rows = new Map<string, Map<string, SessionWatchRow>>();

  constructor(streamId: string = randomUUID()) { this.streamId = streamId; }

  private base<T extends SessionWatchEnvelope['type']>(type: T): { version: 1; type: T; streamId: string; sequence: number; capturedAt: number } {
    return { version: SESSION_WATCH_VERSION, type, streamId: this.streamId, sequence: ++this.sequence, capturedAt: Date.now() };
  }

  private prunePrevious(scope: string, rows: Map<string, SessionWatchRow>): string[] {
    const removed: string[] = [];
    const bySession = new Map<string, SessionWatchRow>();
    for (const row of rows.values()) {
      if (!row.previous || !row.sessionId) continue;
      const existing = bySession.get(row.sessionId);
      if (!existing) {
        bySession.set(row.sessionId, row);
        continue;
      }
      const keepRow = rowRecency(row) > rowRecency(existing)
        || (rowRecency(row) === rowRecency(existing) && isDurablePreviousRow(scope, row));
      const drop = keepRow ? existing : row;
      const keep = keepRow ? row : existing;
      if (rows.delete(drop.rowKey)) removed.push(drop.rowKey);
      bySession.set(row.sessionId, keep);
    }
    const previous = [...bySession.values()].sort((a, b) => rowRecency(b) - rowRecency(a));
    for (const row of previous.slice(SESSION_WATCH_PREVIOUS_LIMIT)) {
      if (rows.delete(row.rowKey)) removed.push(row.rowKey);
    }
    return removed;
  }

  reset(scope: string, sourceRows: ActiveSession[], indexedRows: SessionMeta[] = []): SessionWatchEnvelope {
    const liveRows = sourceRows.map((row) => toSessionWatchRow(scope, row));
    const sourceIds = new Set(liveRows.map((row) => row.sessionId).filter((id): id is string => Boolean(id)));
    const rows = new Map<string, SessionWatchRow>(liveRows.map((row) => [row.rowKey, row]));
    const accounts = indexedRows.length ? listNativeAccounts(readMeta()) : [];
    for (const indexed of indexedRows) {
      if (sourceIds.has(indexed.id)) continue;
      const row = toPreviousSessionWatchRow(scope, indexed, accounts);
      rows.set(row.rowKey, row);
    }
    this.prunePrevious(scope, rows);
    this.rows.set(scope, rows);
    return { ...this.base('reset'), scope, rows: [...rows.values()] };
  }

  update(scope: string, sourceRows: ActiveSession[]): SessionWatchEnvelope[] {
    const previous = this.rows.get(scope) ?? new Map<string, SessionWatchRow>();
    const nextRows = sourceRows.map((row) => toSessionWatchRow(scope, row));
    const activeIds = new Set(nextRows.filter((row) => !row.previous).map((row) => row.sessionId).filter((id): id is string => Boolean(id)));
    const next = new Map(
      [...previous.values()]
        .filter((row) => isDurablePreviousRow(scope, row) && (!row.sessionId || !activeIds.has(row.sessionId)))
        .map((row) => [row.rowKey, row]),
    );
    for (const row of nextRows) next.set(row.rowKey, row);
    const events: SessionWatchEnvelope[] = [];
    for (const [rowKey, row] of next) {
      if (!previous.has(rowKey) || !sameRow(previous.get(rowKey)!, row)) {
        events.push({ ...this.base('upsert'), scope, rowKey, row });
      }
    }
    for (const [rowKey, row] of previous) {
      if (next.has(rowKey)) continue;
      if (isDurablePreviousRow(scope, row) && (!row.sessionId || !activeIds.has(row.sessionId))) continue;
      events.push({ ...this.base('remove'), scope, rowKey });
      const demoted = demoteWatchRow(scope, row);
      if (demoted && (!next.has(demoted.rowKey) || !sameRow(next.get(demoted.rowKey)!, demoted))) {
        next.set(demoted.rowKey, demoted);
        events.push({ ...this.base('upsert'), scope, rowKey: demoted.rowKey, row: demoted });
      }
    }
    for (const rowKey of this.prunePrevious(scope, next)) {
      events.push({ ...this.base('remove'), scope, rowKey });
    }
    this.rows.set(scope, next);
    return events;
  }

  patch(scope: string, upserts: ActiveSession[], removes: string[]): SessionWatchEnvelope[] {
    const current = new Map(this.rows.get(scope) ?? []);
    const events: SessionWatchEnvelope[] = [];
    for (const source of upserts) {
      const row = toSessionWatchRow(scope, source);
      if (!row.previous && row.sessionId) {
        const previousKey = previousSessionWatchRowKey(scope, row.sessionId);
        if (current.delete(previousKey)) events.push({ ...this.base('remove'), scope, rowKey: previousKey });
      }
      if (!current.has(row.rowKey) || !sameRow(current.get(row.rowKey)!, row)) {
        current.set(row.rowKey, row);
        events.push({ ...this.base('upsert'), scope, rowKey: row.rowKey, row });
      }
    }
    for (const identity of removes) {
      const rowKey = createHash('sha256').update(`${scope}\0${identity}`).digest('base64url').slice(0, 22);
      const removed = current.get(rowKey);
      if (!current.delete(rowKey)) continue;
      events.push({ ...this.base('remove'), scope, rowKey });
      const demoted = removed ? demoteWatchRow(scope, removed) : null;
      if (demoted && (!current.has(demoted.rowKey) || !sameRow(current.get(demoted.rowKey)!, demoted))) {
        current.set(demoted.rowKey, demoted);
        events.push({ ...this.base('upsert'), scope, rowKey: demoted.rowKey, row: demoted });
      }
    }
    for (const rowKey of this.prunePrevious(scope, current)) {
      events.push({ ...this.base('remove'), scope, rowKey });
    }
    this.rows.set(scope, current);
    return events;
  }

  refreshPrevious(scope: string, session: SessionMeta, accounts = listNativeAccounts(readMeta())): SessionWatchEnvelope | undefined {
    const rows = this.rows.get(scope);
    const rowKey = previousSessionWatchRowKey(scope, session.id);
    const current = rows?.get(rowKey);
    if (!rows || !current) return undefined;
    const row = toPreviousSessionWatchRow(scope, session, accounts);
    if (sameRow(current, row)) return undefined;
    rows.set(rowKey, row);
    return { ...this.base('upsert'), scope, rowKey, row };
  }

  scope(scope: string, status: SessionWatchScopeStatus, reason?: string): SessionWatchEnvelope {
    return { ...this.base('scope'), scope, status, ...(reason ? { reason } : {}) };
  }

  heartbeat(scope: string, capturedAt: number = Date.now()): SessionWatchEnvelope {
    return { ...this.base('heartbeat'), scope, capturedAt };
  }
}

export interface WatchLocalOptions {
  scope: string;
  signal: AbortSignal;
  emit: (event: SessionWatchEnvelope) => void;
  refreshMs?: number;
  heartbeatMs?: number;
  readCache?: typeof readActiveSessionsCache;
  readPrevious?: (scope: string) => SessionMeta[];
  journalPath?: string;
  journalPollMs?: number;
}

export function readPreviousSessionsForWatch(scope: string): SessionMeta[] {
  try {
    return querySessions({
      machine: normalizeHost(scope),
      agents: SESSION_AGENTS.filter((agent) => agent !== 'openclaw'),
      sinceMs: Date.now() - 7 * 24 * 60 * 60 * 1000,
      excludeTeamOrigin: true,
    })
      .filter((session) => !session.archived && Boolean(session.filePath))
      .slice(0, SESSION_WATCH_PREVIOUS_LIMIT);
  } catch {
    return [];
  }
}

const failedPreviewDigests = new Map<string, string>();
let previewDigestBuilds = 0;

export function previewDigestBuildsForTest(): number {
  return previewDigestBuilds;
}

function transcriptStamp(session: SessionMeta): string {
  try {
    const stat = fs.statSync(session.filePath);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return 'missing';
  }
}

async function fillPreviousCards(state: SessionWatchState, options: WatchLocalOptions, sessions: SessionMeta[]): Promise<void> {
  const accounts = sessions.length ? listNativeAccounts(readMeta()) : [];
  for (const session of sessions) {
    if (options.signal.aborted) return;
    const stamp = transcriptStamp(session);
    if (failedPreviewDigests.get(session.id) === stamp || readCachedPreviewDigest(session)) continue;
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (options.signal.aborted) return;
    try {
      previewDigestBuilds++;
      if (!loadSessionPreviewDigest(session).digest) {
        failedPreviewDigests.set(session.id, stamp);
        continue;
      }
      failedPreviewDigests.delete(session.id);
      const event = state.refreshPrevious(options.scope, session, accounts);
      if (event) options.emit(event);
    } catch {
      failedPreviewDigests.set(session.id, stamp);
    }
  }
}

export async function watchLocalSessions(options: WatchLocalOptions): Promise<void> {
  const state = new SessionWatchState();
  const readCache = options.readCache ?? readActiveSessionsCache;
  const readPrevious = options.readPrevious ?? readPreviousSessionsForWatch;
  const journal = options.journalPath ?? activeSessionsJournalPath();
  const heartbeatMs = options.heartbeatMs ?? SESSION_WATCH_HEARTBEAT_MS;
  let offset = 0;
  try { offset = fs.statSync(journal).size; } catch {  }
  const initial = readCache('local');
  const previous = readPrevious(options.scope);
  options.emit(state.reset(options.scope, initial?.sessions ?? [], previous));
  options.emit(state.scope(options.scope, initial ? 'available' : 'unavailable', initial ? undefined : 'awaiting publisher'));
  if (options.signal.aborted) return;
  void fillPreviousCards(state, options, previous);
  noteActiveSessionsJournalReader();
  await new Promise<void>((resolve) => {
    let partial = '';
    let reading = false;
    const readAppended = () => {
      if (reading || options.signal.aborted) return;
      reading = true;
      try {
        const size = fs.statSync(journal).size;
        if (size < offset) { offset = 0; partial = ''; }
        if (size === offset) return;
        const fd = fs.openSync(journal, 'r');
        try {
          const buffer = Buffer.alloc(size - offset);
          fs.readSync(fd, buffer, 0, buffer.length, offset);
          offset = size;
          const lines = (partial + buffer.toString('utf8')).split('\n');
          partial = lines.pop() ?? '';
          for (const line of lines) {
            if (!line) continue;
            try {
              const record = JSON.parse(line) as ActiveSessionsJournalRecord;
              if (record.version !== 1 || record.scope !== 'local' || !Array.isArray(record.upserts) || !Array.isArray(record.removes)) continue;
              for (const event of state.patch(options.scope, record.upserts, record.removes)) options.emit(event);
              options.emit(state.scope(options.scope, 'available'));
            } catch {  }
          }
        } finally { fs.closeSync(fd); }
      } catch {  }
      finally { reading = false; }
    };
    fs.mkdirSync(path.dirname(journal), { recursive: true });
    const journalListener = () => readAppended();
    fs.watchFile(journal, { interval: options.journalPollMs ?? 250 }, journalListener);
    const heartbeatTimer = setInterval(() => {
      noteActiveSessionsJournalReader();
      options.emit(state.heartbeat(options.scope));
    }, heartbeatMs);
    const stop = () => { fs.unwatchFile(journal, journalListener); clearInterval(heartbeatTimer); resolve(); };
    options.signal.addEventListener('abort', stop, { once: true });
    readAppended();
  });
}

interface WatchFleetOptions {
  signal: AbortSignal;
  emit: (event: SessionWatchEnvelope) => void;
  reconnectMs?: number;
}

function remoteWatchCommand(os: string): string {
  const args = ['ps', 'watch', '--json', '--local'];
  return remoteShellFor(os) === 'powershell'
    ? buildWindowsAgentsCommand({ args })
    : `bash -lc ${shellQuote(`agents ${args.map(shellQuote).join(' ')}`)}`;
}

export async function watchFleetSessions(options: WatchFleetOptions): Promise<void> {
  const projection = new SessionProjection();
  const emit = (event: SessionWatchEnvelope) => { for (const projected of projection.apply(event)) options.emit(projected); };
  const local = watchLocalSessions({ scope: machineId(), signal: options.signal, emit });
  watchRemoteTabConnections(options.signal, (tabs) => {
    for (const projected of projection.setTabConnections(machineId(), tabs)) options.emit(projected);
  });
  let devices: Awaited<ReturnType<typeof loadDevices>>;
  try { devices = await loadDevices(); }
  catch { await local; return; }
  const self = machineId();
  const peers = Object.values(devices).map(resolveDeviceProfile).filter((device) =>
    isDialableDevice(device)
    && normalizeHost(device.name) !== self
    && ['windows', 'linux', 'macos'].includes(device.platform),
  );
  const peerTasks = peers.map(async (device) => {
    const scope = normalizeHost(device.name);
    const state = new SessionWatchState();
    await streamFromPeer({
      device,
      signal: options.signal,
      command: remoteWatchCommand(device.platform),
      backoffBaseMs: options.reconnectMs,
      onLine: (line) => {
        try {
          const event = JSON.parse(line) as SessionWatchEnvelope;
          if (event.version !== SESSION_WATCH_VERSION || typeof event.sequence !== 'number') return false;
          emit(canonicalizePeerSessionEnvelope(event));
          return true;
        } catch { return false;  }
      },
      onUnavailable: (reason) => emit(state.scope(scope, 'unavailable', reason)),
    });
  });
  await Promise.all([local, ...peerTasks]);
}
