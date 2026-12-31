import { listAskStats, listBlocks, type OpenBlock } from './feed.js';
import { readRecentActivity, mergeActivityEvents, parseActivityPayload, type ActivityEvent, type EnrichedActivityEvent } from './activity.js';
import { projectKeyFromCwd } from '../project-key.js';
import { enrichBlocksFromSessions, groupBlocksByOutcome, stampBlockOutcomes, type SessionOutcomeHint } from '../feed-outcome.js';
import { classifyBlock, filterBlocksForFeed, suppressionDigest } from '../ask-classifier.js';
import { machineId, normalizeHost } from '../machine-id.js';
import { gatherRemoteAgentsJson } from '../remote-agents-json.js';
import { gcMailbox } from '../mailbox-gc.js';
import { isValidMailboxId, MAILBOX_TTL_ENV } from '../mailbox.js';
import { backfillActiveRowsFromMeta, getActiveSessions, type ActiveSession } from '../session/active.js';
import { resolvedByLaterEvidence } from './attention.js';
import { mailboxIdForActiveSession } from '../mailbox-target.js';
import { discoverSessions } from '../session/discover.js';
import { buildSessionSignals, rankFeedBlocks, synthesizeControlCards } from '../feed-ranking.js';
import { callDaemon, DaemonRpcError } from './hub-server.js';

const FEED_NO_FANOUT_ENV = 'AGENTS_FEED_LOCAL';

export function parseRemoteFeed(stdout: string, machine: string): OpenBlock[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const blocks: OpenBlock[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const block = item as Partial<OpenBlock>;
    if (!block.blockId || !block.sessionId || !block.mailboxId || !block.questions?.length) continue;
    if (!isValidMailboxId(block.mailboxId)) continue;
    blocks.push({ ...block, host: machine } as OpenBlock);
  }
  return blocks;
}

export function mergeFeedBlocks(...groups: OpenBlock[][]): OpenBlock[] {
  const byIdentity = new Map<string, OpenBlock>();
  for (const block of groups.flat()) {
    const key = `${normalizeHost(block.host)}:${block.blockId}`;
    if (!byIdentity.has(key)) byIdentity.set(key, block);
  }
  return [...byIdentity.values()].sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
}

function hostToken(host: string): string {
  return normalizeHost(host.split('@').pop() || host);
}

export function shouldIncludeLocalFeed(hosts: string[] | undefined, self: string): boolean {
  return !hosts?.length || hosts.some((host) => hostToken(host) === self);
}

export function remoteFeedHostsToDial(hosts: string[] | undefined, self: string): string[] | undefined {
  if (!hosts?.length) return undefined;
  return hosts.filter((host) => hostToken(host) !== self);
}

export function prepareLocalFeedBlocks(
  blocks: OpenBlock[],
  opts: { includeLocal: boolean; all?: boolean; dispatch?: boolean; sessions?: ActiveSession[] },
): { visible: OpenBlock[]; dispatch: OpenBlock[]; filter: ReturnType<typeof filterBlocksForFeed> } {
  const live = new Map((opts.sessions ?? []).filter((s) => s.sessionId).map((s) => [s.sessionId as string, s]));
  const localBlocks = blocks.filter((b) => {
    const session = live.get(b.sessionId);
    return !session || !resolvedByLaterEvidence(b, session);
  });
  const filter = filterBlocksForFeed(localBlocks, {
    apply: opts.includeLocal && (!opts.all || opts.dispatch === true),
  });
  return {
    visible: opts.all ? localBlocks : filter.surfaced,
    dispatch: filter.surfaced,
    filter,
  };
}

export function sessionHintsFromActive(
  sessions: Array<{
    sessionId?: string;
    agentId?: string;
    cwd?: string;
    ticket?: { id?: string };
    pr?: { url?: string; number?: number };
    worktree?: { slug?: string };
    host?: string;
  }>,
): SessionOutcomeHint[] {
  return sessions.map((s) => ({
    sessionId: s.sessionId,
    agentId: s.agentId,
    mailboxId: s.agentId ?? s.sessionId,
    ticketId: s.ticket?.id,
    prNumber: s.pr?.number,
    prUrl: s.pr?.url,
    worktreeSlug: s.worktree?.slug,
    project: s.cwd ? projectKeyFromCwd(s.cwd) : undefined,
    host: s.host,
  }));
}

export function isSqliteBusyError(err: unknown): boolean {
  if (err == null) return false;
  const msg = err instanceof Error ? err.message : String(err);
  const code = typeof err === 'object' && err !== null && 'code' in err
    ? String((err as { code?: unknown }).code ?? '')
    : '';
  return /SQLITE_BUSY|database is locked/i.test(msg) || /SQLITE_BUSY/i.test(code);
}

export async function loadSessionMetasForFeedEnrichment<T>(
  load: () => Promise<T[]>,
): Promise<{ metas: T[]; skippedLock: boolean }> {
  try {
    return { metas: await load(), skippedLock: false };
  } catch (err) {
    if (isSqliteBusyError(err)) {
      return { metas: [], skippedLock: true };
    }
    throw err;
  }
}

type FeedFilter = 'needs' | 'updates' | 'all';

export function resolveFeedFilter(raw: string | undefined): FeedFilter {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === 'updates' || v === 'update') return 'updates';
  if (v === 'all') return 'all';
  return 'needs';
}

function blockMatchesProject(block: OpenBlock, project?: string): boolean {
  if (!project) return true;
  return (block.project ?? '').toLowerCase() === project.toLowerCase();
}

function eventMatchesProject(ev: EnrichedActivityEvent, project?: string): boolean {
  if (!project) return true;
  return ((ev.project ?? projectKeyFromCwd(ev.cwd) ?? '')).toLowerCase() === project.toLowerCase();
}

const UPDATES_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const UPDATES_VIEW_LIMIT = 30;
const UPDATES_JSON_LIMIT = 100;

function readStatusPosts(limit: number): ActivityEvent[] {
  return readRecentActivity({
    sinceMs: Date.now() - UPDATES_WINDOW_MS,
    limit,
    events: ['status.posted'],
  });
}

async function gatherStatusPosts(opts: {
  limit: number;
  hosts?: string[];
  local?: boolean;
  localPosts: EnrichedActivityEvent[];
  self: string;
  project?: string;
  onWarning: (message: string) => void;
}): Promise<EnrichedActivityEvent[]> {
  const local = opts.localPosts;
  const forceLocal = opts.local === true || process.env[FEED_NO_FANOUT_ENV] === '1';
  if (forceLocal) return local.slice(0, opts.limit);
  const remoteHosts = opts.hosts?.length ? remoteFeedHostsToDial(opts.hosts, opts.self) : undefined;
  if (opts.hosts?.length && (!remoteHosts || remoteHosts.length === 0)) return local.slice(0, opts.limit);
  const remote = await gatherRemoteAgentsJson({
    args: ['feed', '--filter', 'updates', '--json'],
    noFanoutEnv: FEED_NO_FANOUT_ENV,
    hosts: remoteHosts,
    parse: parseActivityPayload,
    onWarning: opts.onWarning,
  });
  const merged = mergeActivityEvents(local, remote.items).filter((ev) => eventMatchesProject(ev, opts.project));
  return merged.slice(0, opts.limit);
}

export interface FeedOptions {
  filter?: string;
  project?: string;
  flat?: boolean;
  all?: boolean;
  local?: boolean;
  json?: boolean;
  device?: string[];
  dispatch?: boolean;
}

type Warning = { message: string; kind: 'index' | 'peer' | 'setup' };

export async function localFeedSignals(includeLocal: boolean, warnings: Warning[]) {
  let sessions: Awaited<ReturnType<typeof getActiveSessions>> = [];
  if (includeLocal) {
    sessions = await getActiveSessions();
  }
  let sessionMetas: Awaited<ReturnType<typeof discoverSessions>> = [];
  if (includeLocal && sessions.length > 0) {
    const loaded = await loadSessionMetasForFeedEnrichment(
      () => discoverSessions({ all: true, limit: 5000 }),
    );
    if (loaded.skippedLock) {
      warnings.push({ kind: 'index', message: 'Feed: session index is locked; skipping local outcome enrichment' });
    }
    sessionMetas = loaded.metas;
    backfillActiveRowsFromMeta(sessions, new Map(sessionMetas.map((meta) => [meta.id, meta])));
  }
  const localSignals = buildSessionSignals(sessions, sessionMetas);
  return { sessions, localSignals };
}

export async function gatherFeed(opts: FeedOptions, mode: 'caller' | 'daemon' | 'offline', acceptPeerUpdates = true) {
  const warnings: Warning[] = [];
  const onWarning = (message: string) => warnings.push({ kind: 'peer', message });
  const self = machineId();
  const includeLocal = shouldIncludeLocalFeed(opts.device, self);
  const filter = resolveFeedFilter(opts.filter);
  const peerUpdates = mode === 'daemon' && !opts.local;
  const needsPosts = peerUpdates && !acceptPeerUpdates;
  if (needsPosts && (filter === 'updates' || (filter === 'all' && !opts.json && !opts.flat))) {
    return { needsCaller: true } as const;
  }
  const posts = (limit: number, project?: string) => gatherStatusPosts({
    limit, hosts: opts.device, local: opts.local || peerUpdates, self, project, onWarning,
    localPosts: includeLocal ? readStatusPosts(limit).filter(ev => eventMatchesProject(ev, project)) : [],
  });
  if (filter === 'updates') {
    return { view: 'updates' as const, peerUpdates, warnings, updates: await posts(opts.json ? UPDATES_JSON_LIMIT : UPDATES_VIEW_LIMIT) };
  }
  const { sessions, localSignals } = await localFeedSignals(includeLocal, warnings);
  let gc: string | undefined;
  if (opts.dispatch && includeLocal) {
    const activeBoxIds = new Set(sessions.map(mailboxIdForActiveSession).filter((id): id is string => !!id));
    const gcResult = gcMailbox(activeBoxIds);
    if (gcResult.blocksRemoved > 0 || gcResult.messagesDroppedDead > 0) {
      gc = `gc: ${gcResult.messagesDroppedDead} dead messages, ${gcResult.blocksRemoved} stale blocks removed`;
    }
  }

  let localBlocks = includeLocal
    ? [...listBlocks(), ...synthesizeControlCards(localSignals, listAskStats())]
    : [];

  if (sessions.length > 0) {
    localBlocks = enrichBlocksFromSessions(localBlocks, sessionHintsFromActive(sessions));
  }

  if (needsPosts && filter === 'all' && !opts.json) {
    const preview = prepareLocalFeedBlocks(localBlocks, { includeLocal: false, all: opts.all, sessions });
    if (!preview.visible.some(block => blockMatchesProject(block, opts.project))) return { needsCaller: true } as const;
  }

  const preparedLocal = prepareLocalFeedBlocks(localBlocks, {
    includeLocal,
    all: opts.all,
    dispatch: opts.dispatch,
    sessions,
  });
  const visibleLocalBlocks = preparedLocal.visible;

  let blocks = visibleLocalBlocks;
  const forceLocal = opts.local === true || process.env[FEED_NO_FANOUT_ENV] === '1';
  if (!forceLocal) {
    const remoteHosts = remoteFeedHostsToDial(opts.device, self);
    if (!opts.device?.length || (remoteHosts && remoteHosts.length > 0)) {
      const remote = await gatherRemoteAgentsJson({
        args: ['feed', '--json'],
        noFanoutEnv: FEED_NO_FANOUT_ENV,
        hosts: remoteHosts,
        parse: parseRemoteFeed, onWarning, maxAgeMs: mode === 'offline' ? 0 : undefined,
      });
      blocks = mergeFeedBlocks(visibleLocalBlocks, remote.items);
    }
  }

  blocks = rankFeedBlocks(blocks, localSignals).filter((b) => blockMatchesProject(b, opts.project));
  const digest = suppressionDigest(preparedLocal.filter);
  const dispatch = opts.dispatch ? preparedLocal.dispatch.filter(b => blockMatchesProject(b, opts.project)) : [];
  if (opts.json) {
    const rows = stampBlockOutcomes(blocks).map(b => ({ ...b, ask: classifyBlock(b) }));
    return { view: 'json' as const, warnings, gc, dispatch, rows };
  }
  const groups = opts.flat ? [] : groupBlocksByOutcome(blocks).sort((a, b) => {
    const score = (g: typeof a) => Math.max(...g.blocks.map(block => block.delayRank?.score ?? 0));
    return score(b) - score(a);
  });
  const trailing = !blocks.length || !opts.flat;
  const updates = trailing && filter === 'all' ? await posts(UPDATES_VIEW_LIMIT, opts.project) : undefined;
  const activity = trailing && filter !== 'all' && includeLocal ? readRecentActivity({
    sinceMs: Date.now() - 24 * 60 * 60 * 1000,
    limit: opts.project ? 24 : 6,
    tier: 'milestone',
  }).filter(ev => eventMatchesProject(ev, opts.project)).slice(0, 6) : [];
  return { view: 'text' as const, peerUpdates: peerUpdates && !!updates, warnings, gc, dispatch, self, digest, groups, flat: opts.flat ? blocks : undefined, updates, activity };
}

export type FeedList = Exclude<Awaited<ReturnType<typeof gatherFeed>>, { needsCaller: true }>;

async function gatherInProcess(opts: FeedOptions, mode: 'caller' | 'offline' = 'caller'): Promise<FeedList> {
  const result = await gatherFeed(opts, mode);
  if ('needsCaller' in result) throw new Error('In-process feed declined its own read');
  return result;
}

export function feedOverrides(): boolean {
  return ['AGENTS_SESSIONS_DB', 'AGENTS_PROJECTS_DIR', 'AGENTS_SYNC_MACHINE_ID',
    'AGENTS_DEVICES_DIR', 'AGENTS_SESSIONS_LOCAL', 'AGENTS_SESSIONS_FORCE_REFRESH', MAILBOX_TTL_ENV].some(key => process.env[key] !== undefined);
}

export async function readFeed(opts: FeedOptions): Promise<FeedList> {
  if (opts.dispatch || opts.device?.length || feedOverrides()) {
    return gatherInProcess(opts);
  }
  let result: FeedList | { needsCaller: true };
  try {
    result = await callDaemon<FeedList | { needsCaller: true }>('feed.list', {
      filter: opts.filter, project: opts.project, flat: opts.flat, all: opts.all, json: opts.json,
      local: opts.local || process.env[FEED_NO_FANOUT_ENV] === '1',
      home: process.env.HOME ?? null, tz: process.env.TZ ?? null,
    });
  } catch (error) {
    if (!(error instanceof DaemonRpcError)) throw error;
    if (error.code !== 'DAEMON_UNAVAILABLE' && error.code !== 'METHOD_NOT_FOUND') throw error;
    const { repairFeedHooks } = await import('./hooks.js');
    const warnings = repairFeedHooks();
    const fallback = await gatherInProcess(opts, error.code === 'DAEMON_UNAVAILABLE' ? 'offline' : 'caller');
    for (const message of warnings) fallback.warnings.push({ kind: 'setup', message: `Feed hook setup warning: ${message}` });
    return fallback;
  }
  if ('needsCaller' in result) return gatherInProcess(opts);
  if (result.view !== 'json' && result.peerUpdates && result.updates) {
    result.updates = await gatherStatusPosts({
      limit: opts.json ? UPDATES_JSON_LIMIT : UPDATES_VIEW_LIMIT,
      localPosts: result.updates, self: machineId(),
      project: result.view === 'text' ? opts.project : undefined,
      onWarning: message => result.warnings.push({ kind: 'peer', message }),
    });
    result.peerUpdates = false;
  }
  return result;
}
