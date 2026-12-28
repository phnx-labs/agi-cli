import * as path from 'path';
import chalk, { Chalk } from 'chalk';
import { sessionDisplayAgent, linkUrl } from '@phnx-labs/sessions-cli/reader';
import { viewingInLabel } from './viewing-in.js';
import { stripAnsi, stringWidth, truncateToWidth, padToWidth } from '../text/width.js';
import { formatCompactAge } from '../text/relative-time.js';
import { colorAgent } from '../agents.js';
import { withoutLeadSessions } from '../lead/visibility.js';
import {
  gatherActiveSessions, sessionProcessIsLocal, serializeActiveSessionsForJson,
  describeActiveDiscoveryHealth,
  backfillActiveRowsFromIndex,
  isRunningLiveSession,
  type ActiveSession,
} from './active.js';
import { listBookmarks } from './bookmarks.js';
import { isAwaitingUser, cleanPreview, formatTodoCompact, shortCwd, signalBadges, statusColor, githubRepoUrlFromCwd } from './presentation.js';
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

export function formatActiveRowDescription(s: ActiveSession): string {
  const parts: string[] = [];
  const pushText = (t?: string) => {
    const c = t ? cleanPreview(t) : '';
    if (c) parts.push(c);
  };
  if (s.context === 'teams' && s.teamName) pushText(s.teamName);
  if (s.label) pushText(s.label);
  const project = s.cwd ? path.basename(s.cwd) : '';
  if (project && project !== s.label && project !== s.teamName) {
    const label = cleanPreview(project);
    const repoUrl = githubRepoUrlFromCwd(s.cwd);
    parts.push(repoUrl ? linkUrl(repoUrl, label) : label);
  }
  const todo = formatTodoCompact(s.todos);
  if (todo) parts.push(todo);

  if (s.preview) {
    pushText(s.preview);
  } else if (!s.label && s.topic) {
    pushText(s.topic);
  }
  return parts.filter(Boolean).join(' · ');
}

function activityLabel(s: ActiveSession): string {
  if (s.status === 'closed' || s.status === 'abandoned') return s.status;
  if (s.status === 'crashed') return 'crashed';
  if (s.status === 'orphaned') return 'orphan';
  if (s.activity === 'waiting_input') return 'waiting';
  if (s.activity === 'working') return 'working';
  if (s.activity === 'idle') return 'idle';
  return s.status === 'input_required' ? 'waiting' : s.status;
}

function locatorBadge(s: ActiveSession, paint = chalk): string {
  const p = s.provenance;
  const parts: string[] = [];
  if (p?.transport === 'ssh') parts.push(paint.red(p.origin ? `ssh←${p.origin.device}` : 'ssh'));
  if (p?.mux?.kind === 'tmux' && (s.tmuxTarget || p.mux.pane)) {
    parts.push(paint.green(s.tmuxTarget ?? p.mux.pane!));
    const label = viewingInLabel(s);
    if (label) parts.push(paint.gray(label === 'detached' ? label : `viewing in ${label}`));
  } else if (p?.mux?.kind === 'screen') {
    parts.push(paint.green('screen'));
  }
  if (s.ghosttyTab != null) parts.push(paint.green(`tab ${s.ghosttyTab}`));
  if (s.context === 'cloud') {
    const bits = [s.cloudProvider, s.cloudTaskId ? s.cloudTaskId.slice(0, 12) : undefined].filter(Boolean);
    if (bits.length) parts.push(paint.dim(bits.join(' · ')));
  } else if (typeof s.pid === 'number' && s.pid > 0) {
    parts.push(paint.dim(`${s.machine ? `${s.machine}:` : ''}pid ${s.pid}`));
  }
  return parts.join(' ');
}

function activeTimeCell(s: ActiveSession): string {
  const parts: string[] = [];
  if (s.startedAtMs) parts.push(`created ${formatCompactAge(new Date(s.startedAtMs).toISOString())}`);
  if (s.activity === 'working' && s.quietSinceMs != null) parts.push(`quiet ${formatCompactAge(new Date(s.quietSinceMs).toISOString())}`);
  else if (s.lastActivityMs) parts.push(`idle ${formatCompactAge(new Date(s.lastActivityMs).toISOString())}`);
  return parts.join(' · ');
}

const ROW_ID_W = 9;
const ROW_AGENT_W = 8;
const ROW_VERSION_W = 8;
const ROW_STATUS_W = 9;
const ROW_OWNER_W = 9;

function fitCell(content: string, room: number): string {
  if (room <= 0) return '';
  return stringWidth(content) <= room ? content : truncateToWidth(content, room);
}

function fixedColumns(s: ActiveSession, paint = chalk) {
  const idCol = paint.dim(padToWidth((s.sessionId?.slice(0, 8)) ?? '-', ROW_ID_W));
  const shownKind = sessionDisplayAgent({ agent: s.kind, harness: s.harness });
  const kindCol = colorAgent(shownKind, paint)(padToWidth(truncateToWidth(shownKind, ROW_AGENT_W), ROW_AGENT_W + 1));
  const versionCol = paint.gray(padToWidth(truncateToWidth(s.version ?? '', ROW_VERSION_W), ROW_VERSION_W + 1));
  const statusCol = statusColor(s.status, paint)(padToWidth(truncateToWidth(activityLabel(s), ROW_STATUS_W - 1), ROW_STATUS_W));
  const ownerCol = paint.cyan(padToWidth(truncateToWidth(ownerLabel(s), ROW_OWNER_W - 1), ROW_OWNER_W));
  return idCol + kindCol + versionCol + statusCol + ownerCol;
}

export function renderActiveRowLines(s: ActiveSession, indent: string, termW: number): string[] {
  const fixedCols = fixedColumns(s);
  const fixedW = stringWidth(indent) + ROW_ID_W + (ROW_AGENT_W + 1) + (ROW_VERSION_W + 1) + ROW_STATUS_W + ROW_OWNER_W;
  const remaining = Math.max(0, termW - fixedW - 1);

  const fork = s.pidCount && s.pidCount > 1 ? chalk.dim(`×${s.pidCount} `) : '';
  const badgesCell = fitCell(fork + signalBadges(s), remaining);
  const badgesW = stringWidth(badgesCell);
  const timeRoom = Math.max(0, remaining - (badgesW ? badgesW + 2 : 0));
  const timeCell = chalk.gray(truncateToWidth(activeTimeCell(s), timeRoom));
  let right = timeCell;
  if (badgesCell) right += (stringWidth(timeCell) ? '  ' : '') + badgesCell;
  let line1 = indent + fixedCols + right;
  if (stringWidth(line1) > termW) line1 = truncateToWidth(line1, termW);
  const lines = [line1];

  const contIndent = indent + ' '.repeat(ROW_ID_W);
  const desc = formatActiveRowDescription(s);
  const loc = locatorBadge(s);
  if (desc || loc) {
    const room2 = Math.max(0, termW - stringWidth(contIndent) - 2);
    const locCell = fitCell(loc, room2);
    const locW = stringWidth(locCell);
    const descRoom = Math.max(0, room2 - (locW ? locW + 2 : 0));
    const descCell = chalk.white(fitCell(desc || '-', descRoom));
    let line2 = contIndent + chalk.dim('└ ') + descCell;
    if (locCell) line2 += '  ' + locCell;
    if (stringWidth(line2) > termW) line2 = truncateToWidth(line2, termW);
    lines.push(line2);
  }

  const important = s.importantMessage;
  if (important && (important.kind === 'question' || important.kind === 'needs_you')) {
    const glyph = important.kind === 'question' ? '? ' : '! ';
    const room3 = Math.max(0, termW - stringWidth(contIndent) - 2 - glyph.length);
    const msgCell = fitCell(cleanPreview(important.text), room3);
    if (msgCell) {
      let line3 = contIndent + chalk.dim(glyph + msgCell);
      if (stringWidth(line3) > termW) line3 = truncateToWidth(line3, termW);
      lines.push(line3);
    }
  }
  return lines;
}

export function ownerLabel(s: ActiveSession): string {
  const owner = s.owner;
  if (!owner || owner.startsWith('UNRESOLVED@')) return '-';
  const at = owner.indexOf('@');
  return at > 0 ? owner.slice(0, at) : owner;
}

export function shortWindowLabel(windowId: string): string {
  const m = windowId.match(/-(\d+)$/);
  return m ? `ext-pid ${m[1]}` : `win ${windowId.slice(0, 8)}`;
}

export interface ActiveSessionsLayout {
  workspaces: Array<{
    key: string;
    total: number;
    windows: Array<{ windowId: string; sessions: ActiveSession[] }>;
    flat: ActiveSession[];
  }>;
}

export function groupActiveSessions(sessions: ActiveSession[]): ActiveSessionsLayout {
  const byWorkspace = new Map<string, ActiveSession[]>();
  for (const s of sessions) {
    const key = s.cwd ?? (s.context === 'cloud' ? '__cloud__' : '__unknown__');
    const list = byWorkspace.get(key) || [];
    list.push(s);
    byWorkspace.set(key, list);
  }
  const sortedKeys = Array.from(byWorkspace.keys()).sort((a, b) => {
    const aCount = byWorkspace.get(a)!.length;
    const bCount = byWorkspace.get(b)!.length;
    if (aCount !== bCount) return bCount - aCount;
    return a.localeCompare(b);
  });
  const workspaces = sortedKeys.map((key) => {
    const group = byWorkspace.get(key)!;
    const windowedSessions: ActiveSession[] = [];
    const flat: ActiveSession[] = [];
    for (const s of group) {
      if (s.context === 'terminal' && s.windowId) windowedSessions.push(s);
      else flat.push(s);
    }
    const byWindow = new Map<string, ActiveSession[]>();
    for (const s of windowedSessions) {
      const list = byWindow.get(s.windowId!) || [];
      list.push(s);
      byWindow.set(s.windowId!, list);
    }
    const windowKeys = Array.from(byWindow.keys()).sort((a, b) => {
      const aStart = Math.min(...byWindow.get(a)!.map(s => s.startedAtMs ?? Infinity));
      const bStart = Math.min(...byWindow.get(b)!.map(s => s.startedAtMs ?? Infinity));
      return aStart - bStart;
    });
    return {
      key,
      total: group.length,
      windows: windowKeys.map((wid) => ({ windowId: wid, sessions: byWindow.get(wid)! })),
      flat,
    };
  });
  return { workspaces };
}

export interface MachineGroup {
  machine: string;
  isLocal: boolean;
  total: number;
  layout: ActiveSessionsLayout;
}

interface MachineGroupedLayout {
  machines: MachineGroup[];
}

export function groupSessionsByMachine(sessions: ActiveSession[], localMachine: string): MachineGroupedLayout {
  const byMachine = new Map<string, ActiveSession[]>();
  for (const s of sessions) {
    const key = machineKeyFor(s, localMachine);
    (byMachine.get(key) ?? byMachine.set(key, []).get(key)!).push(s);
  }
  const keys = Array.from(byMachine.keys()).sort((a, b) => {
    if (a === localMachine) return -1;
    if (b === localMachine) return 1;
    if (a === CLOUD_MACHINE_KEY) return 1;
    if (b === CLOUD_MACHINE_KEY) return -1;
    const ac = byMachine.get(a)!.length, bc = byMachine.get(b)!.length;
    if (ac !== bc) return bc - ac;
    return a.localeCompare(b);
  });
  const machines = keys.map((machine) => ({
    machine,
    isLocal: machine === localMachine,
    total: byMachine.get(machine)!.length,
    layout: groupActiveSessions(byMachine.get(machine)!),
  }));
  return { machines };
}

export function groupTally(sessions: ActiveSession[]): string {
  const running = sessions.filter(s => s.status === 'running').length;
  const idle = sessions.filter(s => s.status === 'idle').length;
  const waiting = sessions.filter(s => s.status === 'input_required').length;
  const queued = sessions.filter(s => s.status === 'queued').length;
  const closed = sessions.filter(s => s.status === 'closed').length;
  const abandoned = sessions.filter(s => s.status === 'abandoned').length;
  const orphaned = sessions.filter(s => s.status === 'orphaned').length;
  const crashed = sessions.filter(s => s.status === 'crashed').length;
  const unknown = sessions.filter(s => s.status === 'unknown').length;
  const parts: string[] = [];
  if (running) parts.push(`${running} running`);
  if (idle) parts.push(`${idle} idle`);
  if (waiting) parts.push(`${waiting} waiting`);
  if (queued) parts.push(`${queued} queued`);
  if (closed) parts.push(`${closed} closed`);
  if (abandoned) parts.push(`${abandoned} abandoned`);
  if (orphaned) parts.push(`${orphaned} orphaned`);
  if (crashed) parts.push(`${crashed} crashed`);
  if (unknown) parts.push(`${unknown} unknown`);
  return parts.join(' · ');
}

export function projectPsRoster(roster: Awaited<ReturnType<typeof gatherPsRoster>>, json: boolean, color: boolean, environment: unknown) {
  const keys = ['HOME', 'LANG', 'LC_ALL', 'LC_COLLATE', 'LC_MESSAGES', 'LC_CTYPE', 'TZ'];
  if (!Array.isArray(environment) || keys.some((key, i) => environment[i] !== (process.env[key] ?? null))
    || (!json && linkUrl('https://example.org', 'link') !== 'link')) return { needsCaller: true };
  const { sessions, ...info } = roster;
  const self = machineId();
  if (sessions.some(s => sessionProcessIsLocal(s, self) && (
    (s.provenance?.mux?.kind === 'tmux' && s.provenance.mux.pane)
    || (!json && s.host === 'ghostty' && s.provenance?.transport !== 'ssh')
  ))) return { needsLocators: true };
  const projection = 'list-v1';
  if (json) return { projection, ...info, sessions: serializeActiveSessionsForJson(sessions) };

  const paint = new Chalk({ level: color ? 1 : 0 });
  const row = (s: ActiveSession) => {
    const badges = (s.pidCount && s.pidCount > 1 ? paint.dim(`×${s.pidCount} `) : '') + signalBadges(s, paint);
    const locator = locatorBadge(s, paint);
    const message = s.importantMessage;
    return {
      fixed: fixedColumns(s, paint), time: activeTimeCell(s), description: formatActiveRowDescription(s),
      badges, plainBadges: stripAnsi(badges), locator, plainLocator: stripAnsi(locator),
      question: message?.kind === 'question',
      message: message && (message.kind === 'question' || message.kind === 'needs_you') ? cleanPreview(message.text) : '',
    };
  };
  const machines = groupSessionsByMachine(sessions, self).machines.map(({ machine, isLocal, total, layout }) => ({
    machine, isLocal, total,
    workspaces: layout.workspaces.map(ws => ({
      key: ws.key, label: shortCwd(ws.key), total: ws.total,
      tally: groupTally([...ws.windows.flatMap(w => w.sessions), ...ws.flat]),
      windows: ws.windows.map(w => ({
        host: w.sessions.find(s => s.host)?.host ?? 'terminal',
        label: shortWindowLabel(w.windowId), rows: w.sessions.map(row),
      })),
      flat: ws.flat.map(row),
    })),
  }));
  return { projection, ...info, machines, total: sessions.length, tally: groupTally(sessions) };
}
