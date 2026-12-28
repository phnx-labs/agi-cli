import { describe, expect, it } from 'vitest';

import type { UsageSnapshot, UsageWindow } from '../accounting/usage.js';
import { USAGE_NOT_COLLECTED_MARKER, usageErrorForDisplay } from '../accounting/usage.js';
import { usageHeadlessScopeError } from '../accounting/usage.js';
import {
  applyUsageHonesty,
  computeReady,
  renderAccountFleetMatrix,
  summarizeObservedQuota,
  summarizeQuota,
  type HarnessRow,
  type QuotaSummary,
} from './harness-inventory.js';

function win(key: UsageWindow['key'], usedPercent: number): UsageWindow {
  return { key, label: key, shortLabel: key, usedPercent, resetsAt: null, windowMinutes: null };
}

function snapshot(windows: UsageWindow[], source: 'live' | 'last_seen' = 'live'): UsageSnapshot {
  return { source, sourceLabel: source, capturedAt: null, windows };
}

function quota(status: QuotaSummary['status'], usedPercent: number | null, stale = false): QuotaSummary {
  return {
    status,
    verdict: status ?? 'unavailable',
    usedPercent,
    stale,
    capturedAt: null,
    resetsAt: null,
    unavailableReason: status ? null : 'usage unavailable',
  };
}

function row(overrides: Partial<HarnessRow> = {}): HarnessRow {
  const quotaValue: QuotaSummary = overrides.quota ?? quota('available', 10);
  return {
    agent: 'claude',
    version: '1.0.0',
    account: 'a@ex.com',
    signedIn: true,
    quota: quotaValue,
    ready: true,
    verdict: 'live',
    fix: null,
    snapshot: null,
    usageError: null,
    ...overrides,
  };
}

describe('summarizeQuota', () => {

  it('an out_of_credits marker blocks readiness even with no live windows (RUSH-3018)', () => {
    const snap: UsageSnapshot = {
      source: 'live', sourceLabel: 'live', capturedAt: null, windows: [],
      unavailable: { reason: 'out_of_credits' },
    };
    const q = summarizeQuota(snap, null, 'available');
    expect(q.status).toBe('out_of_credits');
    expect(computeReady(true, q)).toEqual({ ready: false, reason: 'out of credits' });
  });

  it('an unexpired session_limit marker with no windows blocks; an expired one does not', () => {
    const future: UsageSnapshot = {
      source: 'live', sourceLabel: 'live', capturedAt: null, windows: [],
      unavailable: { reason: 'session_limit', resetsAt: new Date(Date.now() + 3600_000) },
    };
    expect(summarizeQuota(future, null, 'available').status).toBe('rate_limited');
    const past: UsageSnapshot = {
      source: 'live', sourceLabel: 'live', capturedAt: null, windows: [],
      unavailable: { reason: 'session_limit', resetsAt: new Date(Date.now() - 1000) },
    };
    expect(summarizeQuota(past, null, 'available').status).toBe('available');
  });
  it('returns null status and no percent when there is no snapshot', () => {
    expect(summarizeQuota(null)).toEqual(quota(null, null));
    expect(summarizeQuota(snapshot([]))).toEqual(quota(null, null));
  });

  it('takes the highest utilization across blocking windows', () => {
    const q = summarizeQuota(snapshot([win('session', 12), win('week', 47)]));
    expect(q.usedPercent).toBe(47);
    expect(q.status).toBe('available');
  });

  it('rounds the percent', () => {
    expect(summarizeQuota(snapshot([win('session', 12.6)])).usedPercent).toBe(13);
  });

  it('excludes the sonnet_week sub-limit from the account-wide utilization', () => {
    const q = summarizeQuota(snapshot([win('session', 20), win('sonnet_week', 100)]));
    expect(q.usedPercent).toBe(20);
    expect(q.status).toBe('available');
  });

  it('reports rate_limited when a blocking window is at 100%', () => {
    expect(summarizeQuota(snapshot([win('week', 100)])).status).toBe('rate_limited');
  });

  it('marks a cached (last_seen) snapshot stale', () => {
    expect(summarizeQuota(snapshot([win('session', 5)], 'last_seen')).stale).toBe(true);
  });

  it('never shows 100% for an account that is not actually capped', () => {
    const q = summarizeQuota(snapshot([win('session', 99.6)]));
    expect(q.status).toBe('available');
    expect(q.usedPercent).toBe(99);
  });

  it('a 100% window past its reset yields available status and a percent not from that window', () => {
    const rolledOver: UsageWindow = {
      key: 'week', label: 'week', shortLabel: 'week',
      usedPercent: 100, resetsAt: new Date(Date.now() - 60_000), windowMinutes: null,
    };
    const withLive = summarizeQuota(snapshot([rolledOver, win('session', 20)]), null, 'available');
    expect(withLive.status).toBe('available');
    expect(withLive.usedPercent).toBe(20);

    const onlyRolled = summarizeQuota(snapshot([rolledOver]), null, 'available');
    expect(onlyRolled.status).toBe('available');
    expect(onlyRolled.usedPercent).toBe(0);
  });

  it('exposes verdict, capture time, earliest reset, and no unavailable reason', () => {
    const capturedAt = new Date(Date.now() - 60_000);
    const later = new Date(Date.now() + 2 * 3600_000);
    const earlier = new Date(Date.now() + 3600_000);
    const snap = snapshot([
      { ...win('session', 20), resetsAt: later },
      { ...win('week', 40), resetsAt: earlier },
    ]);
    snap.capturedAt = capturedAt;
    expect(summarizeQuota(snap)).toMatchObject({
      verdict: 'available',
      capturedAt: capturedAt.toISOString(),
      resetsAt: earlier.toISOString(),
      unavailableReason: null,
    });
  });

  it('preserves account-level out_of_credits without a usage snapshot', () => {
    expect(summarizeQuota(null, null, 'out_of_credits')).toEqual({
      ...quota('out_of_credits', null),
      unavailableReason: null,
    });
  });

  it('returns an explicit provider error when quota is unavailable', () => {
    expect(summarizeQuota(null, 'provider timed out')).toMatchObject({
      verdict: 'unavailable',
      unavailableReason: 'provider timed out',
    });
  });

  it('never surfaces the internal not-collected sentinel — the caller normalizes it (PHNX-3348)', () => {
    const q = summarizeQuota(null, usageErrorForDisplay(USAGE_NOT_COLLECTED_MARKER));
    expect(q.unavailableReason).not.toBe(USAGE_NOT_COLLECTED_MARKER);
    expect(q.unavailableReason).not.toBe('stale');
    expect(q.unavailableReason).toContain('not collected');
  });
});

describe('summarizeObservedQuota', () => {
  it('renders a worker scope refusal as unverified usage, never no credits', () => {
    const observed = summarizeObservedQuota(
      null,
      usageHeadlessScopeError(),
      'out_of_credits',
    );
    expect(observed.unverified).toBe(true);
    expect(observed.quota.status).toBeNull();
    expect(observed.quota.verdict).toBe('unavailable');
    expect(observed.quota.usedPercent).toBeNull();
  });

  it('does not hide an expired or revoked auth failure behind a usage-scope 403', () => {
    const observed = summarizeObservedQuota(null, usageHeadlessScopeError(), 'out_of_credits');
    expect(applyUsageHonesty('expired', observed.quota).verdict).toBe('expired');
    expect(applyUsageHonesty('revoked', observed.quota).verdict).toBe('revoked');
    expect(applyUsageHonesty('live', observed.quota).verdict).toBe('unverified');
  });
});

describe('computeReady', () => {
  it('is not ready and reasons "signed out" when signed out', () => {
    expect(computeReady(false, quota(null, null))).toEqual({
      ready: false,
      reason: 'signed out',
    });
  });

  it('is not ready and reasons "rate-limited" when throttled', () => {
    expect(computeReady(true, quota('rate_limited', 100))).toEqual({
      ready: false,
      reason: 'rate-limited',
    });
  });

  it('is not ready when the account is out of credits', () => {
    expect(computeReady(true, quota('out_of_credits', null))).toEqual({
      ready: false,
      reason: 'out of credits',
    });
  });

  it('is ready when signed in and not throttled — even with no quota data', () => {
    expect(computeReady(true, quota(null, null))).toEqual({ ready: true });
    expect(computeReady(true, quota('available', 30))).toEqual({ ready: true });
  });
});

describe('renderAccountFleetMatrix', () => {
  it('names devices whose daemon-state carries no account verdicts', () => {
    const out = renderAccountFleetMatrix(
      [{
        harness: 'claude',
        name: 'work',
        identityLabel: 'w@example.com',
        devices: [{ device: 'zion', verdict: 'live' }],
      }],
      { uncoveredDevices: ['mac-mini', 'worker-1'] },
    ).join('\n');
    expect(out).toContain('zion');
    expect(out).toContain('LIVE');
    expect(out).not.toMatch(/^\s*mac-mini\s*$/m);
    expect(out).toContain('mac-mini, worker-1: daemon-state carries no account verdicts (older release)');
  });

  it('renders accounts as rows and daemon-observed devices as columns', () => {
    const out = renderAccountFleetMatrix([
      {
        harness: 'claude',
        name: 'work',
        identityLabel: 'w@example.com',
        devices: [
          { device: 'laptop', verdict: 'live' },
          { device: 'worker-1', verdict: 'expired' },
        ],
      },
    ]).join('\n');
    expect(out).toContain('ACCOUNT');
    expect(out).toContain('laptop');
    expect(out).toContain('worker-1');
    expect(out).toContain('claude#work w@example.com');
    expect(out).toContain('LIVE');
    expect(out).toContain('EXPIRED');
  });
});
