import { SessionProjection } from '../session/projection.js';
import { span, spanSync } from '../daemon/diagnostics.js';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { loadDevices, isDialableDevice } from '../devices/registry.js';
import { resolveDeviceProfile } from '../devices/resolve-profile.js';
import { machineId, normalizeHost } from '../machine-id.js';
import { shellQuote } from '../ssh-exec.js';
import { buildWindowsAgentsCommand, remoteShellFor } from '../hosts/remote-cmd.js';
import { getFeedDir } from '../state.js';
import { listProjectDefsCached } from '../projects.js';
import { streamFromPeer } from '../session/remote/peer-stream.js';
import { watchLocalSessions, withCanonicalProject, type SessionWatchEnvelope, type SessionWatchRow, type SessionWatchScopeStatus, type WatchLocalOptions } from '../session/remote/watch.js';
import { readBlock, readResolution, blockIdForSession } from './feed.js';
import { reconcileAttention, type AttentionItem } from './attention.js';
import { cachedTicketPriority } from './ticket-priority.js';
import { readTabDelivery, tabDeliveryDir } from './tab-delivery.js';
import { watchRemoteTabConnections, type TabConnection } from '../hosts/session-index.js';
import { leadDraftsDir, readLeadDraft } from '../lead/drafts.js';
import { type ActivityEvent } from './activity.js';
import { ActivityStream } from './activity-stream.js';
import { watchToolActivity, type ToolDiff } from './tool-activity.js';
import { type ToolRow } from './tools.js';
import { FeedWatchState, type FeedWatchEnvelope } from './envelope.js';
import { FeedHub } from './hub.js';
import { getCachedToolSetup, subscribeToolSetup, type ToolSetupRow } from '../setup-tool-status.js';
import { PR_STATUS_TTL_MS, readPullRequestStatus, withPullRequestStatus, type PullRequestStatus } from './pr-status.js';
import type { GhExec } from '../github/pr-mergeable.js';
import { refreshPrFacts, withPrFacts } from './pr-facts.js';
export { FeedWatchState, type FeedWatchEnvelope, type FeedWatchPayload } from './envelope.js';

export class FeedSessionProjection {
  private readonly sessions = new SessionProjection();
  private readonly observations = new Map<string, Map<string, AttentionItem>>();
  private projectedAttention = new Map<string, { scope: string; item: AttentionItem }>();
  private readonly toolsByScope = new Map<string, Map<string, ToolRow>>();
  private readonly setupByScope = new Map<string, ToolSetupRow[]>();
  constructor(private readonly state = new FeedWatchState()) {}

  apply(event: FeedWatchEnvelope): FeedWatchEnvelope[] {
    const scope = normalizeHost(event.scope);
    const base = { version: 1 as const, streamId: event.streamId, sequence: event.sequence, capturedAt: 'capturedAt' in event ? event.capturedAt : Date.now(), scope };
    let sessionEvent: SessionWatchEnvelope | undefined;
    if (event.type === 'reset') {
      sessionEvent = { ...base, type: 'reset', rows: event.agents };
      const attention = new Map<string, AttentionItem>();
      for (const row of event.agents) {
        const item = event.attention.find(item => item.sessionId === row.sessionId);
        if (item && !row.previous) attention.set(row.rowKey, item);
      }
      this.observations.set(scope, attention);
      this.toolsByScope.set(scope, new Map(event.tools.map((tool) => [tool.rowKey, tool])));
      this.setupByScope.set(scope, event.setup);
    } else if (event.type === 'agent.upsert') {
      sessionEvent = { ...base, type: 'upsert', rowKey: event.rowKey, row: event.agent };
    } else if (event.type === 'agent.remove') {
      sessionEvent = { ...base, type: 'remove', rowKey: event.rowKey };
      this.observations.get(scope)?.delete(event.rowKey);
    } else if (event.type === 'attention.upsert') {
      if (!this.observations.has(scope)) this.observations.set(scope, new Map());
      this.observations.get(scope)!.set(event.rowKey, event.attention);
    } else if (event.type === 'attention.remove') {
      this.observations.get(scope)?.delete(event.rowKey);
    } else if (event.type === 'tool.upsert') {
      if (!this.toolsByScope.has(scope)) this.toolsByScope.set(scope, new Map());
      this.toolsByScope.get(scope)!.set(event.rowKey, event.tool);
      return [this.state.emit({ type: 'tool.upsert', scope, rowKey: event.rowKey, tool: event.tool })];
    } else if (event.type === 'tool.remove') {
      this.toolsByScope.get(scope)?.delete(event.rowKey);
      return [this.state.emit({ type: 'tool.remove', scope, rowKey: event.rowKey })];
    } else if (event.type === 'setup.snapshot') {
      this.setupByScope.set(scope, event.setup);
      return [this.state.emit({ type: 'setup.snapshot', scope, capturedAt: event.capturedAt, setup: event.setup })];
    } else {
      const { v: _v, streamId: _streamId, sequence: _sequence, ...payload } = event;
      return [this.state.emit(payload)];
    }

    const projected = sessionEvent ? this.sessions.apply(sessionEvent) : [];
    const next = this.currentAttention();
    const result: FeedWatchEnvelope[] = [];
    const resetScopes = new Set<string>();
    for (const rowEvent of projected) {
      if (rowEvent.type === 'reset') {
        resetScopes.add(rowEvent.scope);
        result.push(this.state.emit({ type: 'reset', scope: rowEvent.scope, capturedAt: rowEvent.capturedAt, agents: rowEvent.rows,
          attention: [...next.values()].filter(value => value.scope === rowEvent.scope).map(value => value.item),
          tools: [...(this.toolsByScope.get(rowEvent.scope)?.values() ?? [])],
          setup: this.setupByScope.get(rowEvent.scope) ?? [] }));
      } else if (rowEvent.type === 'upsert') {
        result.push(this.state.emit({ type: 'agent.upsert', scope: rowEvent.scope, rowKey: rowEvent.rowKey, agent: rowEvent.row }));
      } else if (rowEvent.type === 'remove') {
        result.push(this.state.emit({ type: 'agent.remove', scope: rowEvent.scope, rowKey: rowEvent.rowKey }));
      }
    }
    for (const [key, previous] of this.projectedAttention) {
      if (!next.has(key) && !resetScopes.has(previous.scope)) result.push(this.state.emit({ type: 'attention.remove', scope: previous.scope, rowKey: key }));
    }
    this.upsertChanged(next, resetScopes, result);
    return result;
  }

  retab(self: string, tabs: Map<string, TabConnection>): FeedWatchEnvelope[] {
    const result: FeedWatchEnvelope[] = [];
    for (const e of this.sessions.setTabConnections(self, tabs)) {
      if (e.type === 'upsert') result.push(this.state.emit({ type: 'agent.upsert', scope: e.scope, rowKey: e.rowKey, agent: e.row }));
      if (e.type === 'remove') result.push(this.state.emit({ type: 'agent.remove', scope: e.scope, rowKey: e.rowKey }));
    }
    return result;
  }

  redraft(): FeedWatchEnvelope[] {
    const result: FeedWatchEnvelope[] = [];
    this.upsertChanged(this.currentAttention(), new Set(), result);
    return result;
  }

  private currentAttention(): Map<string, { scope: string; item: AttentionItem }> {
    const next = new Map<string, { scope: string; item: AttentionItem }>();
    for (const [observer, items] of this.observations) for (const [rowKey, item] of items) {
      const row = this.sessions.rowForObservation(observer, rowKey);
      if (row && !row.previous && row.sourceDevice === observer) next.set(item.key, { scope: observer, item: withLeadDraft(item) });
    }
    return next;
  }

  private upsertChanged(next: Map<string, { scope: string; item: AttentionItem }>, resetScopes: Set<string>, result: FeedWatchEnvelope[]): void {
    for (const [key, value] of next) {
      if (!resetScopes.has(value.scope) && JSON.stringify(this.projectedAttention.get(key)) !== JSON.stringify(value)) {
        result.push(this.state.emit({ type: 'attention.upsert', scope: value.scope, rowKey: key, attention: value.item }));
      }
    }
    this.projectedAttention = next;
  }
}

function withLeadDraft(item: AttentionItem): AttentionItem {
  const draft = item.state === 'open' ? readLeadDraft(item.key) : undefined;
  if (draft) return { ...item, draft: { label: draft.label, at: draft.at, ...(draft.text ? { text: draft.text } : {}), ...(draft.choiceId ? { choiceId: draft.choiceId } : {}), ...(draft.hold ? { hold: draft.hold } : {}) } };
  if (!item.draft) return item;
  const { draft: _gone, ...rest } = item;
  return rest;
}

function watchLeadDrafts(onChange: () => void): () => void {
  try {
    fs.mkdirSync(leadDraftsDir(), { recursive: true, mode: 0o700 });
    const watcher = fs.watch(leadDraftsDir(), () => onChange());
    watcher.on('error', () => watcher.close());
    return () => watcher.close();
  } catch {
    return () => {};
  }
}

function isLive(agent: SessionWatchRow): boolean {
  return Boolean(agent.sessionId) && !agent.previous && agent.context !== 'recent';
}

function reconcilerSession(agent: SessionWatchRow): import('../session/active.js').ActiveSession {

  return { ...agent, context: agent.context as import('../session/active.js').ActiveSession['context'], host: agent.sourceDevice, viewingIn: undefined };
}

async function pullRequestFor(agent: SessionWatchRow, gh?: GhExec): Promise<PullRequestStatus | undefined> {
  if (!isLive(agent) || !agent.pr) return undefined;
  return readPullRequestStatus(reconcilerSession(agent), { gh });
}

function attentionFor(agent: SessionWatchRow, pullRequest: PullRequestStatus | undefined): AttentionItem | undefined {
  if (!isLive(agent) || !agent.sessionId) return undefined;
  const blockId = blockIdForSession(agent.sessionId);
  return reconcileAttention({
    block: readBlock(blockId), session: reconcilerSession(agent),
    resolution: readResolution(blockId),
    pullRequest, nowMs: Date.now(),
    ticketPriority: (ticketId) => cachedTicketPriority(ticketId, Date.now()),
  });
}

function withDelivery(agent: SessionWatchRow): SessionWatchRow {
  const delivery = isLive(agent) && agent.sessionId ? readTabDelivery(agent.sessionId) : undefined;
  if (delivery) return { ...agent, delivery };
  if (!agent.delivery) return agent;
  const { delivery: _gone, ...rest } = agent;
  return rest;
}

async function projectAgent(agent: SessionWatchRow, gh?: GhExec): Promise<{ agent: SessionWatchRow; attention: AttentionItem | undefined }> {
  const pullRequest = await pullRequestFor(agent, gh);
  return { agent: withPrFacts(withDelivery(withPullRequestStatus(agent, pullRequest))), attention: attentionFor(agent, pullRequest) };
}

export async function projectSessionEnvelope(event: SessionWatchEnvelope, state: FeedWatchState, gh?: GhExec, tools: ToolRow[] = [], setup: ToolSetupRow[] = []): Promise<FeedWatchEnvelope[]> {
  if (event.type === 'reset') {
    const projected = await Promise.all(event.rows.map((row) => projectAgent(row, gh)));
    const attention = projected.map((p) => p.attention).filter((item): item is AttentionItem => item !== undefined);
    return [state.emit({ type: 'reset', capturedAt: event.capturedAt, scope: event.scope, agents: projected.map((p) => p.agent), attention, tools, setup })];
  }
  if (event.type === 'upsert') {
    const { agent, attention } = await projectAgent(event.row, gh);
    return [
      state.emit({ type: 'agent.upsert', scope: event.scope, rowKey: event.rowKey, agent }),
      attention
        ? state.emit({ type: 'attention.upsert', scope: event.scope, rowKey: event.rowKey, attention })
        : state.emit({ type: 'attention.remove', scope: event.scope, rowKey: event.rowKey }),
    ];
  }
  if (event.type === 'remove') return [
    state.emit({ type: 'agent.remove', scope: event.scope, rowKey: event.rowKey }),
    state.emit({ type: 'attention.remove', scope: event.scope, rowKey: event.rowKey }),
  ];
  if (event.type === 'scope') return [state.emit({ type: 'scope', capturedAt: event.capturedAt, scope: event.scope, status: event.status, ...(event.reason ? { reason: event.reason } : {}) })];
  return [state.emit({ type: 'heartbeat', capturedAt: event.capturedAt, scope: event.scope })];
}

function watchAttentionStores(onChange: () => void): () => void {

  const feedDir = getFeedDir();
  const watchers: fs.FSWatcher[] = [];
  for (const dir of [feedDir, path.join(feedDir, 'resolutions'), tabDeliveryDir()]) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const watcher = fs.watch(dir, () => onChange());
      watcher.on('error', () => watcher.close());
      watchers.push(watcher);
    } catch {  }
  }
  return () => { for (const watcher of watchers) watcher.close(); };
}

interface WatchLocalFeedOptions {
  scope: string;
  signal: AbortSignal;
  emit: (event: FeedWatchEnvelope) => void;
  activityPollMs?: number;
  reconcileMs?: number;
  sessions?: Pick<WatchLocalOptions, 'readCache' | 'readPrevious' | 'journalPath' | 'journalPollMs' | 'heartbeatMs'>;
  gh?: GhExec;
  tools?: Pick<Parameters<typeof watchToolActivity>[0], 'sweepMs' | 'roots' | 'sources'>;
  setup?: {
    read?: typeof getCachedToolSetup;
    subscribe?: typeof subscribeToolSetup;
  };
}

export async function watchLocalFeed(options: WatchLocalFeedOptions): Promise<void> {
  const state = new FeedWatchState();
  const activity = new ActivityStream();
  let activityCursor = Date.now();
  // The tool listings spawn processes; the first projection runs on the tool watcher so it never delays sessions or attention.
  let toolRows: ToolRow[] = [];
  const readSetup = options.setup?.read ?? getCachedToolSetup;
  let setupRows: ToolSetupRow[] = (() => {
    try { return readSetup(); } catch { return []; }
  })();
  const agents = new Map<string, SessionWatchRow>();
  const attention = new Map<string, string>();
  const prStatus = new Map<string, string>();
  let pending = Promise.resolve();
  const projectedKey = (agent: SessionWatchRow) => JSON.stringify({ pr: agent.pr, delivery: agent.delivery, prFacts: agent.prFacts });
  const readPrFacts = () => {
    refreshPrFacts(agents.values(), { gh: options.gh }).then((changed) => { if (changed) attentionDirty = true; }, () => {});
  };
  const reconcileRows = async () => {
    readPrFacts();
    for (const [rowKey, raw] of agents) {
      const { agent, attention: item } = await projectAgent(raw, options.gh);
      const nextProjected = agent.pr || agent.delivery || agent.prFacts || prStatus.has(rowKey)
        ? projectedKey(agent)
        : '';
      if (nextProjected && prStatus.get(rowKey) !== nextProjected) {
        prStatus.set(rowKey, nextProjected);
        options.emit(state.emit({ type: 'agent.upsert', scope: options.scope, rowKey, agent }));
      }
      const next = item ? JSON.stringify(item) : '';
      if (attention.get(rowKey) === next) continue;
      attention.set(rowKey, next);
      options.emit(item
        ? state.emit({ type: 'attention.upsert', scope: options.scope, rowKey, attention: item })
        : state.emit({ type: 'attention.remove', scope: options.scope, rowKey }));
    }
  };
  const reconcileMs = options.reconcileMs ?? PR_STATUS_TTL_MS;
  let attentionDirty = true;
  let lastReconcileMs = 0;
  const markAttentionDirty = () => { attentionDirty = true; };
  const stopAttentionWatch = watchAttentionStores(markAttentionDirty);
  const activityTimer = setInterval(() => {
    pending = pending.then(async () => {
      const nowMs = Date.now();
      const events = spanSync('feed.activity.read', () => activity.read(activityCursor + 1, nowMs).reverse());
      for (const event of events) {
        activityCursor = Math.max(activityCursor, Date.parse(event.ts));
        options.emit(state.emit({ type: 'activity.append', scope: options.scope, event }));
      }
      if (!attentionDirty && nowMs - lastReconcileMs < reconcileMs) return;
      attentionDirty = false;
      lastReconcileMs = nowMs;
      await span('feed.attention.reconcile', reconcileRows, () => ({ rows: agents.size }));
    });
  }, options.activityPollMs ?? 500);
  const toolWatch = watchToolActivity({
    ...options.tools, scope: options.scope, signal: options.signal,
    onDiff: (diff: ToolDiff) => {
      for (const tool of diff.upserts) {
        toolRows = [...toolRows.filter((row) => row.rowKey !== tool.rowKey), tool];
        options.emit(state.emit({ type: 'tool.upsert', scope: options.scope, rowKey: tool.rowKey, tool }));
      }
      for (const rowKey of diff.removes) {
        toolRows = toolRows.filter((row) => row.rowKey !== rowKey);
        options.emit(state.emit({ type: 'tool.remove', scope: options.scope, rowKey }));
      }
    },
  });
  const stopSetupWatch = (options.setup?.subscribe ?? subscribeToolSetup)((rows) => {
    const next = JSON.stringify(rows);
    if (next === JSON.stringify(setupRows)) return;
    setupRows = rows;
    options.emit(state.emit({ type: 'setup.snapshot', scope: options.scope, capturedAt: Date.now(), setup: rows }));
  });
  const stopActivity = () => { clearInterval(activityTimer); stopAttentionWatch(); activity.close(); toolWatch.stop(); stopSetupWatch(); };
  options.signal.addEventListener('abort', stopActivity, { once: true });
  try {
    await watchLocalSessions({ ...options.sessions, scope: options.scope, signal: options.signal, emit: (event) => {
      if (event.type === 'reset') {
        agents.clear();
        for (const row of event.rows) agents.set(row.rowKey, row);
      } else if (event.type === 'upsert') agents.set(event.rowKey, event.row);
      else if (event.type === 'remove') { agents.delete(event.rowKey); attention.delete(event.rowKey); prStatus.delete(event.rowKey); }
      if (event.type === 'reset' || event.type === 'upsert') readPrFacts();
      pending = pending.then(() => span('feed.sessions.project', () => projectSessionEnvelope(event, state, options.gh, toolRows, setupRows), () => ({ type: event.type }))).then((events) => {
        for (const projected of events) {
          if (projected.type === 'reset') {
            attention.clear();
            prStatus.clear();
            for (const row of projected.agents) { attention.set(row.rowKey, ''); if (row.pr || row.delivery || row.prFacts) prStatus.set(row.rowKey, projectedKey(row)); }
            for (const item of projected.attention) {
              const row = projected.agents.find((agent) => agent.sessionId === item.sessionId);
              if (row) attention.set(row.rowKey, JSON.stringify(item));
            }
          } else if (projected.type === 'agent.upsert') {
            if (projected.agent.pr || projected.agent.delivery || projected.agent.prFacts) prStatus.set(projected.rowKey, projectedKey(projected.agent));
          } else if (projected.type === 'attention.upsert') attention.set(projected.rowKey, JSON.stringify(projected.attention));
          else if (projected.type === 'attention.remove') attention.set(projected.rowKey, '');
          options.emit(projected);
        }
      });
    } });
    await pending;
  } finally { stopActivity(); }
}

function remoteFeedWatchCommand(os: string): string {
  const args = ['feed', 'watch', '--json', '--local'];
  return remoteShellFor(os) === 'powershell'
    ? buildWindowsAgentsCommand({ args })
    : `bash -lc ${shellQuote(`agents ${args.map(shellQuote).join(' ')}`)}`;
}

function withUrgency(item: AttentionItem): AttentionItem {
  // A peer on a CLI older than PHNX-4369 sends no urgency; its asks rank as normal.
  return item.urgency ? item : { ...item, urgency: 'normal' };
}

export function normalizePeerEnvelope(event: FeedWatchEnvelope): FeedWatchEnvelope {

  if (event.type === 'agent.upsert') {
    const agent = withCanonicalProject(event.agent);
    return agent === event.agent ? event : { ...event, agent };
  }
  if (event.type === 'attention.upsert') {
    const attention = withUrgency(event.attention);
    return attention === event.attention ? event : { ...event, attention };
  }
  if (event.type !== 'reset') return event;
  const defs = listProjectDefsCached();
  const agents = event.agents.map((agent) => withCanonicalProject(agent, defs));
  const attention = event.attention.map(withUrgency);
  const renamed = agents.some((agent, i) => agent !== event.agents[i]);
  const ranked = attention.some((item, i) => item !== event.attention[i]);
  if (!renamed && !ranked && Array.isArray(event.tools) && Array.isArray(event.setup)) return event;
  return { ...event, agents, attention, tools: event.tools ?? [], setup: event.setup ?? [] };
}

let sharedLocal: FeedHub | null = null;
let sharedFleet: FeedHub | null = null;

export function sharedFleetFeedHub(): FeedHub {
  return sharedFleet ??= new FeedHub({ watch: watchFleetFeed });
}

export function sharedLocalFeedHub(): FeedHub {
  return sharedLocal ??= new FeedHub({
    watch: (hubOptions) => watchLocalFeed({
      scope: machineId(), signal: hubOptions.signal, emit: hubOptions.emit,
    }),
  });
}

export async function resetSharedLocalFeedHub(): Promise<void> {
  const hub = sharedLocal;
  sharedLocal = null;
  await hub?.close();
}

export function subscribeSharedLocalFeed(options: { signal: AbortSignal; emit: (event: FeedWatchEnvelope) => void }): Promise<void> {
  const detach = sharedLocalFeedHub().subscribe(options.emit);
  return new Promise<void>((resolve) => {
    if (options.signal.aborted) { detach(); resolve(); return; }
    options.signal.addEventListener('abort', () => { detach(); resolve(); }, { once: true });
  });
}

export async function watchFleetFeed(options: { signal: AbortSignal; emit: (event: FeedWatchEnvelope) => void; reconnectMs?: number }): Promise<void> {
  const coordinator = new FeedWatchState();
  const projection = new FeedSessionProjection(coordinator);
  const forward = (event: FeedWatchEnvelope) => {
    spanSync('feed.fleet.apply', () => {
      for (const projected of projection.apply(event)) options.emit(projected);
    }, () => ({ type: event.type, scope: 'scope' in event ? event.scope : undefined }));
  };
  const local = subscribeSharedLocalFeed({ signal: options.signal, emit: forward });
  const stopDrafts = watchLeadDrafts(() => {
    for (const projected of projection.redraft()) options.emit(projected);
  });
  options.signal.addEventListener('abort', stopDrafts, { once: true });
  const self = machineId();
  watchRemoteTabConnections(options.signal, (tabs) => {
    for (const projected of projection.retab(self, tabs)) options.emit(projected);
  });
  let devices: Awaited<ReturnType<typeof loadDevices>>;
  try { devices = await loadDevices(); } catch { await local; return; }
  const peers = Object.values(devices).map(resolveDeviceProfile).filter((device) => isDialableDevice(device) && normalizeHost(device.name) !== self && ['windows', 'linux', 'macos'].includes(device.platform));
  const tasks = peers.map((device) => {
    const scope = normalizeHost(device.name);
    return streamFromPeer({
      device,
      signal: options.signal,
      command: remoteFeedWatchCommand(device.platform),
      backoffBaseMs: options.reconnectMs,
      onLine: (line) => {
        try {
          const event = JSON.parse(line) as FeedWatchEnvelope;
          if (event.v !== 1) return false;
          forward(normalizePeerEnvelope(event));
          return true;
        } catch { return false;  }
      },
      onUnavailable: (reason) => options.emit(coordinator.emit({ type: 'scope', capturedAt: Date.now(), scope, status: 'unavailable', reason })),
    });
  });
  await Promise.all([local, ...tasks]);
}
