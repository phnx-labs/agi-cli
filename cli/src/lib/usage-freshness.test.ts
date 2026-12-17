import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  applyPeerFleetState,
  buildFleetStatePayload,
  mergeUsageRowsForPublish,
  publishUsageSnapshotToSharedStore,
  USAGE_PUBLISH_HEARTBEAT_MS,
  USAGE_SYNC_INTERVAL_MS,
} from './accounting/usage-sync.js';
import {
  readClaudeUsageCache,
  setClaudeUsageCachePathForTest,
  type CachedUsageSnapshot,
} from './accounting/usage.js';
import {
  isUsageVerified,
  pickBalancedCandidate,
  USAGE_DECISION_MAX_AGE_MS,
  USAGE_SYNC_TRUST_MS,
  type RotateCandidate,
} from './accounting/rotate.js';
import {
  buildLocalUsageAccounts,
  mayIssueUsageEndpointProbe,
  runUsageRefresh,
  setHeadroomCachePathForTest,
  shouldPollUsageAccount,
  trySpendUsageApiCall,
  HOURLY_CALL_CAP,
  PROVIDER_HOURLY_BUDGET,
} from './usage-refresh.js';
import { AUTH_SYNC_TICK_MS } from './daemon/auth-sync-service.js';
import { USAGE_SYNC_TICK_MS } from './daemon/usage-sync-service.js';
import { getUsageInfoForIdentity, writeClaudeUsageCache } from './accounting/usage.js';
import { getAccountInfo } from './agents.js';
import { updateMeta } from './state.js';
import { slotDir } from './accounts/slots.js';

const dirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-usage-fresh-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function row(
  capturedAt: string,
  usedPercent: number,
  extra: Partial<CachedUsageSnapshot> = {},
): CachedUsageSnapshot {
  return {
    capturedAt,
    windows: [{
      key: 'week',
      label: 'Week',
      shortLabel: 'W',
      usedPercent,
      resetsAt: null,
      windowMinutes: 10_080,
    }],
    freshnessSource: 'poll',
    pollerDevice: extra.pollerDevice,
    ...extra,
  };
}

function seed(file: string, rows: Record<string, CachedUsageSnapshot>): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(rows), 'utf-8');
}

function candidateFromSnap(version: string, snap: ReturnType<typeof readClaudeUsageCache>): RotateCandidate {
  return {
    agent: 'claude',
    version,
    accountKey: `claude:account=${version}`,
    accountLabel: `${version}@example.com`,
    email: `${version}@example.com`,
    usageKey: `claude:org=${version}`,
    usageStatus: 'available',
    usageSnapshot: snap,
    usageError: null,
    usageMinutesToLimit: null,
    plan: 'Max',
    signedIn: true,
    authVerdict: null,
    lastActive: null,
  };
}

describe('W3.4 two headed boxes push over the exchange; worker balanced auto-picks', () => {
  it('applies synced rows 10 min old and pickBalancedCandidate does not refuse', async () => {
    const zionHome = tempDir();
    const desktopHome = tempDir();
    const workerHome = tempDir();
    const workerCache = path.join(workerHome, 'worker-cache.json');
    const now = Date.parse('2026-09-06T12:00:00.000Z');
    const tenMinAgo = new Date(now - 10 * 60_000).toISOString();

    const zionCache = path.join(zionHome, 'zion.json');
    const desktopCache = path.join(desktopHome, 'desktop.json');
    seed(zionCache, {
      'claude:org=alpha': row(tenMinAgo, 20, { pollerDevice: 'zion' }),
    });
    seed(desktopCache, {
      'claude:org=beta': row(tenMinAgo, 35, { pollerDevice: 'desktop' }),
    });
    expect(await publishUsageSnapshotToSharedStore({
      userAgentsDir: zionHome, cachePath: zionCache, role: 'personal', device: 'zion',
    })).toMatchObject({ published: true, changed: true });
    expect(await publishUsageSnapshotToSharedStore({
      userAgentsDir: desktopHome, cachePath: desktopCache, role: 'desktop', device: 'desktop',
    })).toMatchObject({ published: true, changed: true });

    let merged = 0;
    for (const [device, home] of [['zion', zionHome], ['desktop', desktopHome]] as const) {
      merged += (await applyPeerFleetState(buildFleetStatePayload({ device, userAgentsDir: home }).state, {
        userAgentsDir: workerHome, cachePath: workerCache, device: 'worker-a',
      })).merged;
    }
    expect(merged).toBe(2);

    const alpha = readClaudeUsageCache('claude:org=alpha', workerCache, new Date(now));
    const beta = readClaudeUsageCache('claude:org=beta', workerCache, new Date(now));
    expect(alpha?.freshness).toEqual({ source: 'sync', poller: 'zion' });
    expect(beta?.freshness).toEqual({ source: 'sync', poller: 'desktop' });

    expect(now - (alpha?.capturedAt?.getTime() ?? 0)).toBeGreaterThan(USAGE_DECISION_MAX_AGE_MS);
    expect(now - (alpha?.capturedAt?.getTime() ?? 0)).toBeLessThan(USAGE_SYNC_TRUST_MS);

    const a = candidateFromSnap('2.1.1', alpha);
    a.usageKey = 'claude:org=alpha';
    const b = candidateFromSnap('2.1.2', beta);
    b.usageKey = 'claude:org=beta';
    expect(isUsageVerified(a, now)).toBe(true);
    expect(isUsageVerified(b, now)).toBe(true);

    const rotation = pickBalancedCandidate([a, b], now);
    expect(rotation).not.toBeNull();
    expect(rotation!.noVerifiedUsage).toBeFalsy();
    expect(rotation!.usageUnverified).toBe(false);
    expect(['2.1.1', '2.1.2']).toContain(rotation!.picked.version);
  });
});

describe('W3.1 / W3.4 worker with only setup tokens makes zero usage API calls', () => {
  it('buildLocalUsageAccounts returns [] on a worker, so runUsageRefresh fetches nothing', async () => {
    const listed = await buildLocalUsageAccounts({ role: 'worker', device: 'worker-a' });
    expect(listed).toEqual([]);

    let calls = 0;
    const result = await runUsageRefresh({
      listAccounts: async () => listed,
      writeUsageCache: () => { throw new Error('worker must not write usage'); },
      backoffUntil: () => null,
    });
    expect(calls).toBe(0);
    expect(result.refreshed).toBe(0);
    expect(result.failed).toBe(0);
  });

  it('shouldPollUsageAccount: setup-token-only never polls; two headed boxes elect lex-least', () => {
    expect(shouldPollUsageAccount(
      { usageKey: 'claude:org=a', holdsNativeLogin: true },
      { role: 'worker', selfDevice: 'worker-a' },
    )).toBe(false);
    expect(shouldPollUsageAccount(
      { usageKey: 'claude:org=a', holdsNativeLogin: false },
      { role: 'personal', selfDevice: 'zion' },
    )).toBe(false);
    expect(shouldPollUsageAccount(
      { usageKey: 'claude:org=a', holdsNativeLogin: true },
      { role: 'personal', selfDevice: 'zion', peerPollers: ['desktop'] },
    )).toBe(false);
    expect(shouldPollUsageAccount(
      { usageKey: 'claude:org=a', holdsNativeLogin: true },
      { role: 'desktop', selfDevice: 'desktop', peerPollers: ['zion'] },
    )).toBe(true);
    expect(shouldPollUsageAccount(
      { usageKey: 'claude:org=a', holdsNativeLogin: true },
      { role: 'personal', selfDevice: 'zion', peerPollers: [] },
    )).toBe(true);
  });

  it('mayIssueUsageEndpointProbe is false on a worker unless forceLive', () => {
    expect(mayIssueUsageEndpointProbe({ role: 'worker' })).toBe(false);
    expect(mayIssueUsageEndpointProbe({ role: undefined })).toBe(false);
    expect(mayIssueUsageEndpointProbe({ role: 'personal' })).toBe(true);
    expect(mayIssueUsageEndpointProbe({ role: 'worker', forceLive: true })).toBe(true);
  });
});

describe('W3.1 shared per-account usage/auth budget', () => {
  let cacheDir = '';
  let prevHeadroom: string | null = null;

  afterEach(() => {
    setHeadroomCachePathForTest(prevHeadroom);
    if (cacheDir) fs.rmSync(cacheDir, { recursive: true, force: true });
  });

  it('trySpendUsageApiCall records calls and refuses past the hourly cap', () => {
    cacheDir = tempDir();
    prevHeadroom = setHeadroomCachePathForTest(path.join(cacheDir, '.usage-headroom.json'));
    const now = 1_800_000_000_000;
    for (let i = 0; i < HOURLY_CALL_CAP; i++) {
      expect(trySpendUsageApiCall('claude:org=a', 'claude', now + i)).toBe(true);
    }
    expect(trySpendUsageApiCall('claude:org=a', 'claude', now + HOURLY_CALL_CAP)).toBe(false);
  });

  it('auth and usage share the provider hourly budget', () => {
    cacheDir = tempDir();
    prevHeadroom = setHeadroomCachePathForTest(path.join(cacheDir, '.usage-headroom.json'));
    const now = 1_800_000_000_000;
    let spent = 0;
    for (let i = 0; i < PROVIDER_HOURLY_BUDGET + 5; i++) {
      const key = `claude:org=acct-${i}`;
      if (trySpendUsageApiCall(key, 'claude', now + i)) spent += 1;
    }
    expect(spent).toBe(PROVIDER_HOURLY_BUDGET);
  });
});

describe('W3.2 the sync trust window is the usage-sync cadence', () => {
  it('the tick, the trust window, and auth-sync\'s gate all read one interval', () => {
    expect(USAGE_SYNC_TICK_MS).toBe(USAGE_SYNC_INTERVAL_MS);
    expect(USAGE_SYNC_TRUST_MS).toBe(USAGE_SYNC_INTERVAL_MS);
    expect(AUTH_SYNC_TICK_MS).toBe(USAGE_SYNC_INTERVAL_MS);
  });
});

describe('W3.2 same-window statusline ingest does not dirty the published store', () => {
  it('mergeUsageRowsForPublish keeps the prior capturedAt inside the heartbeat', () => {
    const prior = { 'claude:org=a': row('2026-09-06T12:00:00.000Z', 20, { pollerDevice: 'zion', freshnessSource: 'statusline' }) };
    const next = { 'claude:org=a': row('2026-09-06T12:00:30.000Z', 20, { pollerDevice: 'zion', freshnessSource: 'statusline' }) };
    const now = Date.parse('2026-09-06T12:00:30.000Z');
    const merged = mergeUsageRowsForPublish(prior, next, now);
    expect(merged['claude:org=a'].capturedAt).toBe('2026-09-06T12:00:00.000Z');
    expect(USAGE_PUBLISH_HEARTBEAT_MS).toBeGreaterThan(60_000);
  });

  it('mergeUsageRowsForPublish republishes when usedPercent moves', () => {
    const prior = { 'claude:org=a': row('2026-09-06T12:00:00.000Z', 20, { pollerDevice: 'zion' }) };
    const next = { 'claude:org=a': row('2026-09-06T12:00:30.000Z', 21, { pollerDevice: 'zion' }) };
    const merged = mergeUsageRowsForPublish(prior, next, Date.parse('2026-09-06T12:00:30.000Z'));
    expect(merged['claude:org=a'].capturedAt).toBe('2026-09-06T12:00:30.000Z');
    expect(merged['claude:org=a'].windows[0].usedPercent).toBe(21);
  });
});

describe('W3.2 poll write stamps poller provenance and push-on-change fires', () => {
  it('runUsageRefresh stamps freshness.source=poll and calls onSnapshotsChanged', async () => {
    const dir = tempDir();
    const prevHeadroom = setHeadroomCachePathForTest(path.join(dir, '.usage-headroom.json'));
    const prevUsage = setClaudeUsageCachePathForTest(path.join(dir, 'claude-usage.json'));
    const now = Date.now();
    let pushed: string[] = [];
    try {
      const result = await runUsageRefresh({
        now,
        listAccounts: async () => [{
          usageKey: 'claude:org=alpha',
          agentId: 'claude',
          fetch: async () => ({
            snapshot: {
              source: 'live',
              sourceLabel: 'live',
              capturedAt: new Date(now),
              windows: [{
                key: 'week', label: 'Week', shortLabel: 'W',
                usedPercent: 12, resetsAt: null, windowMinutes: 10_080,
              }],
            },
            error: null,
          }),
        }],
        writeUsageCache: writeClaudeUsageCache,
        backoffUntil: () => null,
        pollerDevice: 'zion',
        onSnapshotsChanged: async (keys) => { pushed = keys; },
      });
      expect(result.refreshed).toBe(1);
      expect(pushed).toEqual(['claude:org=alpha']);
      const snap = readClaudeUsageCache('claude:org=alpha', undefined, new Date(now));
      expect(snap?.freshness).toEqual({ source: 'poll', poller: 'zion' });
    } finally {
      setHeadroomCachePathForTest(prevHeadroom);
      setClaudeUsageCachePathForTest(prevUsage);
    }
  });
});

describe('account slots are polled for usage like version homes', () => {
  it('a Grok slot with a billing line is listed, and its fetch gives a cache-only reader the plan', async () => {
    const id = 'slot-usage-grok';
    const dir = slotDir('grok', id);
    fs.mkdirSync(path.join(dir, '.grok', 'logs'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.grok', 'auth.json'), JSON.stringify({
      email: 'slot@example.com', user_id: 'slot-user', refresh_token: 'not-a-real-token', create_time: '2026-12-01T00:00:00Z',
    }));
    const now = Date.now();
    fs.writeFileSync(path.join(dir, '.grok', 'logs', 'unified.jsonl'), JSON.stringify({
      ts: new Date(now - 60_000).toISOString(),
      msg: 'billing: fetched credits config',
      ctx: {
        config: { creditUsagePercent: 4, currentPeriod: { end: new Date(now + 3 * 86_400_000).toISOString() } },
        subscriptionTier: 'SuperGrok Heavy',
      },
    }) + '\n');
    updateMeta((meta) => ({
      ...meta,
      accounts: { ...meta.accounts, native: { ...meta.accounts?.native, [id]: { id, name: 'heavy', agent: 'grok', identityKey: 'grok:slot', identityLabel: 'slot@example.com', scope: 'version' } } },
      deviceAccounts: { ...meta.deviceAccounts, slots: { ...meta.deviceAccounts?.slots, [id]: { accountId: id, slotDir: dir, authMode: 'per-device', verdict: 'unverified' } } },
    }));
    const prev = setClaudeUsageCachePathForTest(path.join(os.tmpdir(), `slot-usage-${process.pid}.json`));
    try {
      const listed = await buildLocalUsageAccounts({ role: 'personal', device: 'laptop', holdsNativeLogin: () => true, claimedBy: {} });
      const info = await getAccountInfo('grok', dir);
      const grok = listed.filter((account) => account.agentId === 'grok');
      expect(grok.length).toBe(1);
      await grok[0].fetch();
      const cached = await getUsageInfoForIdentity({ agentId: 'grok', info, home: dir });
      expect(cached.snapshot?.plan).toBe('SuperGrok Heavy');
    } finally {
      setClaudeUsageCachePathForTest(prev);
    }
  });
});
