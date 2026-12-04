import { createHash, randomUUID } from 'node:crypto';
import { normalizeHost } from '../machine-id.js';
import type { TabConnection } from '../hosts/session-index.js';
import type { SessionWatchEnvelope, SessionWatchRow } from './watch.js';

type ObserverTerminal = NonNullable<SessionWatchRow['observerTerminals']>[number];

export class SessionProjection {
  private readonly observations = new Map<string, Map<string, SessionWatchRow>>();
  private tabs = new Map<string, TabConnection>();
  private tabsSelf = '';
  private projected = new Map<string, SessionWatchRow>();
  private selected = new Map<string, string>();
  private sequence = 0;
  private readonly streamId = randomUUID();

  rowForObservation(scope: string, rowKey: string): SessionWatchRow | undefined {
    const key = this.selected.get(`${normalizeHost(scope)}\0${rowKey}`);
    return key ? this.projected.get(key) : undefined;
  }

  /**
   * This machine's tabs onto remote sessions that are reconnecting or gone,
   * from its attach ledger (`remoteTabConnections`). They ride the owner's row
   * as an `observerTerminals` entry for `self`, so a client can show the tab's
   * state on the card it already draws.
   */
  setTabConnections(self: string, tabs: Map<string, TabConnection>, capturedAt = Date.now()): SessionWatchEnvelope[] {
    this.tabsSelf = normalizeHost(self);
    this.tabs = tabs;
    return this.rebuild(undefined, capturedAt);
  }

  apply(event: SessionWatchEnvelope): SessionWatchEnvelope[] {
    const scope = normalizeHost(event.scope);
    if (event.type === 'reset') this.observations.set(scope, new Map(event.rows.map(row => [row.rowKey, row])));
    if (event.type === 'upsert') {
      if (!this.observations.has(scope)) this.observations.set(scope, new Map());
      this.observations.get(scope)!.set(event.rowKey, event.row);
    }
    if (event.type === 'remove') this.observations.get(scope)?.delete(event.rowKey);
    if (event.type === 'scope' || event.type === 'heartbeat') {
      return [{ ...event, version: 1, streamId: this.streamId, sequence: ++this.sequence, capturedAt: event.capturedAt, scope }];
    }
    return this.rebuild(event, event.capturedAt);
  }

  private withTabConnection(owner: string, chosen: SessionWatchRow, terminals: ObserverTerminal[]): ObserverTerminal[] {
    const self = this.tabsSelf;
    const tab = self && self !== owner && chosen.sessionId ? this.tabs.get(chosen.sessionId) : undefined;
    if (!tab || normalizeHost(tab.host) !== owner || chosen.previous) return terminals;
    const connection = { state: tab.state, ...(tab.sinceMs !== undefined ? { sinceMs: tab.sinceMs } : {}) };
    const mine = terminals.findIndex(item => item.device === self);
    if (mine >= 0) return terminals.map((item, index) => (index === mine ? { ...item, connection } : item));
    return [...terminals, { device: self, viewingIn: null, connection }];
  }

  private rebuild(event: SessionWatchEnvelope | undefined, capturedAt: number): SessionWatchEnvelope[] {
    const scope = event ? normalizeHost(event.scope) : '';
    const stamp = () => ({ version: 1 as const, streamId: this.streamId, sequence: ++this.sequence, capturedAt });
    const runsIt = new Map<string, string>();
    for (const [observer, rows] of this.observations) for (const row of rows.values()) {
      if (row.sessionId && row.sessionFile && normalizeHost(row.machine || row.sourceDevice || observer) === observer) runsIt.set(`${row.kind}\0${row.sessionId}`, observer);
    }
    const ownerOf = (observer: string, row: SessionWatchRow): string => {
      const own = normalizeHost(row.machine || row.sourceDevice || observer);
      if (row.sessionFile || !row.terminalId || !row.sessionId) return own;
      return runsIt.get(`${row.kind}\0${row.sessionId}`) ?? own;
    };
    const launchSessions = new Map<string, Set<string>>();
    for (const [observer, rows] of this.observations) for (const row of rows.values()) {
      if (!row.launchId || !row.sessionId) continue;
      const owner = ownerOf(observer, row);
      const launch = `${owner}\0${row.kind}\0${row.launchId}`;
      const ids = launchSessions.get(launch) ?? new Set<string>();
      ids.add(row.sessionId);
      launchSessions.set(launch, ids);
    }
    const groups = new Map<string, { scope: string; row: SessionWatchRow }[]>();
    for (const [observer, rows] of this.observations) for (const row of rows.values()) {
      const owner = ownerOf(observer, row);
      const launchIds = row.launchId ? launchSessions.get(`${owner}\0${row.kind}\0${row.launchId}`) : undefined;
      const sessionId = row.sessionId || (launchIds?.size === 1 ? [...launchIds][0] : undefined);
      const identity = sessionId ? `${row.kind}\0${sessionId}` : `${observer}\0${row.rowKey}`;
      const key = createHash('sha256').update(`${owner}\0${identity}`).digest('base64url').slice(0, 22);
      const group = groups.get(key) ?? [];
      group.push({ scope: observer, row });
      groups.set(key, group);
    }
    const next = new Map<string, SessionWatchRow>();
    const selected = new Map<string, string>();
    for (const [rowKey, observations] of groups) {
      const owner = ownerOf(observations[0].scope, observations[0].row);
      const authoritative = observations.filter(item => item.scope === owner);
      const candidates = authoritative.length ? authoritative : this.observations.has(owner) ? [] : observations;
      candidates.sort((a, b) => Number(a.row.previous) - Number(b.row.previous)
        || (b.row.lastActivityMs ?? b.row.startedAtMs ?? 0) - (a.row.lastActivityMs ?? a.row.startedAtMs ?? 0)
        || a.row.rowKey.localeCompare(b.row.rowKey));
      const candidate = candidates[0];
      const chosen = candidate?.row;
      if (!chosen) continue;
      selected.set(`${candidate.scope}\0${chosen.rowKey}`, rowKey);
      const observerTerminals = observations.filter(item => !item.row.previous && (item.row.terminalId || item.row.viewingIn || item.row.provenance?.reply))
        .map(({ scope: device, row }): NonNullable<SessionWatchRow['observerTerminals']>[number] => ({ device, terminalId: row.terminalId, launchId: row.launchId, viewingIn: row.viewingIn, provenance: row.provenance, ...(row.workspaceDir ? { workspaceDir: row.workspaceDir } : {}) }));
      const origin = chosen.originTerminal;
      if (!chosen.previous && origin && normalizeHost(origin.device) !== owner) {
        const device = normalizeHost(origin.device);
        if (!observerTerminals.some(item => item.device === device && item.terminalId === origin.terminalId)) {
          observerTerminals.push({ device, terminalId: origin.terminalId, launchId: chosen.launchId, viewingIn: null });
        }
      }
      observerTerminals.sort((a, b) => a.device.localeCompare(b.device) || (a.terminalId ?? '').localeCompare(b.terminalId ?? ''));
      next.set(rowKey, {
        ...chosen, rowKey, sourceDevice: owner, machine: owner,
        observerTerminals: this.withTabConnection(owner, chosen, observerTerminals),
        recovery: chosen.resumable && chosen.sessionId
          ? { command: 'agents', args: ['ps', 'focus', chosen.sessionId], ...(chosen.cwd ? { cwd: chosen.cwd } : {}) }
          : null,
      });
    }
    const result: SessionWatchEnvelope[] = [];
    if (event?.type === 'reset') result.push({ ...stamp(), type: 'reset', scope, rows: [...next.values()].filter(row => row.sourceDevice === scope) });
    for (const [key, row] of this.projected) if (!next.has(key) && !(event?.type === 'reset' && row.sourceDevice === scope)) {
      result.push({ ...stamp(), type: 'remove', scope: row.sourceDevice, rowKey: key });
    }
    for (const [key, row] of next) if (!(event?.type === 'reset' && row.sourceDevice === scope) && JSON.stringify(this.projected.get(key)) !== JSON.stringify(row)) {
      result.push({ ...stamp(), type: 'upsert', scope: row.sourceDevice, rowKey: key, row });
    }
    this.projected = next;
    this.selected = selected;
    return result;
  }
}
