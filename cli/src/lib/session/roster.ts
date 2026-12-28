import { withoutLeadSessions } from '../lead/visibility.js';
import {
  gatherActiveSessions,
  describeActiveDiscoveryHealth,
  backfillActiveRowsFromIndex,
  isRunningLiveSession,
  type ActiveSession,
} from './active.js';
import { listBookmarks } from './bookmarks.js';
import { isAwaitingUser } from './presentation.js';
import { machineId, normalizeHost } from './sync/config.js';

export const PS_STATUSES = [
  'working',
  'idle',
  'waiting',
  'orphaned',
  'crashed',
  'closed',
  'abandoned',
  'queued',
  'unknown',
] as const;

export type LiveStatusFilter = typeof PS_STATUSES[number];

export function matchesLiveStatus(session: ActiveSession, status: LiveStatusFilter): boolean {
  if (status === 'working') return session.activity === 'working' || (!session.activity && session.status === 'running');
  if (status === 'waiting') return isAwaitingUser(session);
  return session.status === status;
}

export const CLOUD_MACHINE_KEY = 'cloud';

export function machineKeyFor(s: ActiveSession, localMachine: string): string {
  if (s.context === 'cloud') return CLOUD_MACHINE_KEY;
  if (s.machine) return s.machine;
  if (s.provenance?.host) return normalizeHost(s.provenance.host);
  return localMachine;
}

async function describeEmptyActiveDiscovery(
  opts: { local?: boolean; hosts?: string[] },
  remoteSkipped: string[] | undefined,
  remoteDiscoveryFailed: boolean | undefined,
): Promise<string> {
  const parts: string[] = [];
  if (!opts.hosts?.length || opts.local) {
    const health = await describeActiveDiscoveryHealth();
    if (health.degradedSources.length > 0) {
      parts.push(`local discovery is degraded (${health.degradedSources.join(', ')} unreachable) — sessions may be hidden, run \`agents doctor\` to diagnose`);
    }
  }
  if (remoteDiscoveryFailed) {
    parts.push('the device list could not be loaded — no peer was reachable to sweep');
  } else if (remoteSkipped && remoteSkipped.length > 0) {
    parts.push(`${remoteSkipped.length} peer(s) went unheard (${remoteSkipped.join(', ')}) — sessions there may be hidden`);
  }
  if (parts.length === 0) return 'No active agent sessions.';
  return `No active agent sessions found, but discovery was degraded: ${parts.join('; ')}.`;
}

export interface PsListOptions {
  local?: boolean;
  hosts?: string[];
  bookmarksOnly?: boolean;
  statuses?: LiveStatusFilter[];
  includeLead?: boolean;
  maxAgeMs?: number;
  json?: boolean;
  waitingOnly?: boolean;
}

export async function gatherPsRoster(opts: PsListOptions, skipDaemon = false) {
  const self = machineId();
  const warnings: string[] = [];
  const gathered = await gatherActiveSessions({ ...opts, skipDaemon, onWarning: message => warnings.push(message) });
  gathered.sessions = gathered.sessions.map(row => ({ ...row }));
  if (!opts.includeLead) gathered.sessions = withoutLeadSessions(gathered.sessions);
  const { remoteDeviceCount, remoteSkipped, remoteDiscoveryFailed } = gathered;
  backfillActiveRowsFromIndex(gathered.sessions);
  const merged = opts.bookmarksOnly
    ? gathered.sessions.filter((s) => !!s.sessionId && listBookmarks().has(s.sessionId))
    : gathered.sessions;
  const sessions = opts.statuses?.length
    ? merged.filter((session) => opts.statuses!.some((status) => matchesLiveStatus(session, status)))
    : merged.filter(isRunningLiveSession);
  const machines = new Set(sessions.map(s => machineKeyFor(s, self)));
  const hasCloud = machines.delete(CLOUD_MACHINE_KEY);
  const diagnostics = {
    capturedAt: gathered.capturedAt, remoteDeviceCount, remoteSkipped, remoteDiscoveryFailed, warnings,
    machineCount: machines.size, hasCloud, awaitingUser: sessions.some(isAwaitingUser),
  };
  const emptyMessage = !opts.json && !sessions.length && !opts.waitingOnly
    ? await describeEmptyActiveDiscovery(opts, remoteSkipped, remoteDiscoveryFailed)
    : undefined;
  return { ...diagnostics, sessions, emptyMessage };
}

export async function readPsRoster(opts: PsListOptions) {
  const overridden = ['AGENTS_SESSIONS_DB', 'AGENTS_PROJECTS_DIR', 'AGENTS_SYNC_MACHINE_ID']
    .some(key => process.env[key] !== undefined);
  if (overridden || opts.hosts?.length || opts.maxAgeMs === 0 || process.env.AGENTS_SESSIONS_FORCE_REFRESH === '1'
    || process.env.AGENTS_SESSIONS_LOCAL === '1') return gatherPsRoster(opts, true);

  const { callDaemon, DaemonRpcError } = await import('../feed/hub-server.js');
  try {
    return await callDaemon<Awaited<ReturnType<typeof gatherPsRoster>>>('ps.list', { ...opts });
  } catch (error) {
    if (!(error instanceof DaemonRpcError)) throw error;
    if (error.code === 'DAEMON_UNAVAILABLE') return gatherPsRoster(opts, true);
    if (error.code === 'METHOD_NOT_FOUND') return gatherPsRoster(opts);
    throw error;
  }
}
