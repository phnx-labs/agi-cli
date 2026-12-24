import { listAskStats, listBlocks, type OpenBlock } from './feed.js';
import { filterBlocksForFeed, suppressionDigest } from '../ask-classifier.js';
import { enrichBlocksFromSessions, type SessionOutcomeHint } from '../feed-outcome.js';
import { buildSessionSignals, rankFeedBlocks, synthesizeControlCards } from '../feed-ranking.js';
import { gatherRemoteAgentsJson } from '../remote-agents-json.js';
import { backfillActiveRowsFromMeta, getActiveSessions } from '../session/active.js';
import { discoverSessions } from '../session/discover.js';
import { isValidMailboxId } from '../mailbox.js';
import { machineId, normalizeHost } from '../machine-id.js';
import { projectKeyFromCwd } from '../project-key.js';

export const FEED_NO_FANOUT_ENV = 'AGENTS_FEED_LOCAL';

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
  localBlocks: OpenBlock[],
  opts: { includeLocal: boolean; all?: boolean; dispatch?: boolean },
): { visible: OpenBlock[]; dispatch: OpenBlock[]; filter: ReturnType<typeof filterBlocksForFeed> } {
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


type FeedSessions = {
  sessions: Awaited<ReturnType<typeof getActiveSessions>>;
  localSignals: ReturnType<typeof buildSessionSignals>;
  warnings: string[];
};

export async function gatherFeedSessions(includeLocal: boolean): Promise<FeedSessions> {
  const warnings: string[] = [];
  const sessions = includeLocal ? await getActiveSessions() : [];
  let sessionMetas: Awaited<ReturnType<typeof discoverSessions>> = [];
  if (includeLocal && sessions.length > 0) {
    const loaded = await loadSessionMetasForFeedEnrichment(
      () => discoverSessions({ all: true, limit: 5000 }),
    );
    if (loaded.skippedLock) warnings.push('Feed: session index is locked; skipping local outcome enrichment');
    sessionMetas = loaded.metas;
    backfillActiveRowsFromMeta(sessions, new Map(sessionMetas.map((meta) => [meta.id, meta])));
  }
  return { sessions, localSignals: buildSessionSignals(sessions, sessionMetas), warnings };
}

// Ranked blocks across this machine and (unless forceLocal) its peers, before any --project filter.
export async function assembleFeedBlocks(
  { sessions, localSignals }: FeedSessions,
  opts: { includeLocal: boolean; all?: boolean; dispatch?: boolean; hosts?: string[]; forceLocal: boolean; self: string },
): Promise<{ blocks: OpenBlock[]; dispatch: OpenBlock[]; digest: string }> {
  let localBlocks = opts.includeLocal
    ? [...listBlocks(), ...synthesizeControlCards(localSignals, listAskStats())]
    : [];
  if (sessions.length > 0) {
    localBlocks = enrichBlocksFromSessions(localBlocks, sessionHintsFromActive(sessions));
  }
  const preparedLocal = prepareLocalFeedBlocks(localBlocks, {
    includeLocal: opts.includeLocal,
    all: opts.all,
    dispatch: opts.dispatch,
  });
  let blocks = preparedLocal.visible;
  if (!opts.forceLocal) {
    const remoteHosts = remoteFeedHostsToDial(opts.hosts, opts.self);
    if (!opts.hosts?.length || (remoteHosts && remoteHosts.length > 0)) {
      const remote = await gatherRemoteAgentsJson({
        args: ['feed', '--json'],
        noFanoutEnv: FEED_NO_FANOUT_ENV,
        hosts: remoteHosts,
        parse: parseRemoteFeed,
      });
      blocks = mergeFeedBlocks(preparedLocal.visible, remote.items);
    }
  }
  return {
    blocks: rankFeedBlocks(blocks, localSignals),
    dispatch: preparedLocal.dispatch,
    digest: suppressionDigest(preparedLocal.filter),
  };
}

export type DaemonFeed = { blocks: OpenBlock[]; digest: string; warnings: string[]; capturedAt: number };

// What the daemon's feed.list answers: the default fleet view, the same assembly the CLI runs.
export async function gatherFeedBlocks(opts: { all: boolean }): Promise<Omit<DaemonFeed, 'capturedAt'>> {
  const gathered = await gatherFeedSessions(true);
  const assembled = await assembleFeedBlocks(gathered, { includeLocal: true, all: opts.all, forceLocal: false, self: machineId() });
  return { blocks: assembled.blocks, digest: assembled.digest, warnings: gathered.warnings };
}

