import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { WarmReads, WARM_READ_DEMAND_MS, warmReadMethods } from './warm-reads.js';
import { FeedHubServer, callDaemon, feedHubEndpoint, feedHubSocketPath } from '../feed/hub-server.js';
import { readPsRoster } from '../session/roster.js';
import { sharedFleetFeedHub } from '../feed/watch.js';
import { writeActiveSessionsCache } from '../session/session-cache.js';
import { FeedHub } from '../feed/hub.js';
import { upsertDevice } from '../devices/registry.js';
import { gatherRemoteActive } from '../session/remote-active.js';

function clock() {
  let now = 1_000_000;
  return { now: () => now, advance: (ms: number) => { now += ms; } };
}
const within = (maxAgeMs: number) => (_held: unknown, age: number) => age <= maxAgeMs;

describe('WarmReads', () => {
  it('serves the held value while fresh, gathers past it, and shares one gather between concurrent readers', async () => {
    const c = clock();
    const reads = new WarmReads(c.now);
    let gathers = 0;
    let release: () => void = () => {};
    const gather = () => new Promise<{ value: number; capturedAt: number }>((resolve) => {
      const n = ++gathers;
      const capturedAt = c.now();
      release = () => resolve({ value: n, capturedAt });
    });

    const first = reads.read('k', within(15_000), gather);
    const second = reads.read('k', within(15_000), gather);
    release();
    expect([(await first).value, (await second).value, gathers]).toEqual([1, 1, 1]);

    c.advance(15_000);
    expect((await reads.read('k', within(15_000), gather)).value).toBe(1);
    c.advance(1);
    const stale = reads.read('k', within(15_000), gather);
    release();
    expect((await stale).value).toBe(2);
  });

  it('keeps refreshing a read while it was wanted recently, then forgets it', async () => {
    const c = clock();
    const reads = new WarmReads(c.now);
    let gathers = 0;
    const gather = async () => ({ value: ++gathers, capturedAt: c.now() });
    await reads.read('ps', within(15_000), gather);
    c.advance(14_500);
    reads.tick(() => {});
    await new Promise((resolve) => setImmediate(resolve));
    expect(gathers).toBe(2);

    c.advance(WARM_READ_DEMAND_MS);
    reads.tick(() => {});
    await new Promise((resolve) => setImmediate(resolve));
    expect([gathers, reads.size]).toEqual([2, 0]);
  });

  it('refreshes on a tick only the holds that would go stale before the next one', async () => {
    const c = clock();
    const reads = new WarmReads(c.now);
    const gathers = { live: 0, failed: 0 };
    await reads.read('live', within(15_000), async () => ({ value: ++gathers.live, capturedAt: c.now() }));
    await reads.read('failed', within(30_000), async () => ({ value: ++gathers.failed, capturedAt: c.now() }));
    c.advance(14_500);
    reads.tick(() => {});
    await new Promise((resolve) => setImmediate(resolve));
    expect(gathers).toEqual({ live: 2, failed: 1 });
  });

  it('starts a recapture early by the length of the last capture, so an 8 s capture lands before the hold goes stale', async () => {
    const c = clock();
    const reads = new WarmReads(c.now);
    let gathers = 0;
    const slow = async () => { const capturedAt = c.now(); c.advance(8_000); gathers += 1; return { value: gathers, capturedAt }; };
    await reads.read('slow', within(15_000), slow);
    c.advance(5_000);
    reads.tick(() => {});
    await new Promise((resolve) => setImmediate(resolve));
    expect(gathers).toBe(2);
  });

  it('applies a short max age to its own read only, not to the background recapture', async () => {
    const c = clock();
    const reads = new WarmReads(c.now);
    let gathers = 0;
    const gather = async () => ({ value: ++gathers, capturedAt: c.now() });
    await reads.read('peer', within(15_000), gather);
    c.advance(2_000);
    await reads.read('peer', within(1_000), gather, within(15_000));
    expect(gathers).toBe(2);
    c.advance(2_000);
    reads.tick(() => {});
    await new Promise((resolve) => setImmediate(resolve));
    expect(gathers).toBe(2);
  });

  it('reports a refresh that fails and keeps serving what it held', async () => {
    const c = clock();
    const reads = new WarmReads(c.now);
    let fail = false;
    const gather = async () => { if (fail) throw new Error('ssh down'); return { value: 'ok', capturedAt: c.now() }; };
    await reads.read('feed', within(15_000), gather);
    fail = true;
    c.advance(14_500);
    const errors: string[] = [];
    reads.tick((key, error) => errors.push(`${key}: ${error.message}`));
    await new Promise((resolve) => setImmediate(resolve));
    expect(errors).toEqual(['feed: ssh down']);
    expect((await reads.read('feed', within(30_000), gather)).value).toBe('ok');
  });
});

function registerUnreachablePeer() {
  return upsertDevice('warm-dead-peer', { platform: 'linux', user: 'no-such-user-4818', address: { via: 'manual', ip: '127.0.0.1' } });
}

describe('the fleet fan-out through the real daemon socket', () => {
  let server: FeedHubServer | undefined;
  afterEach(async () => { await server?.stop(); server = undefined; });

  it('reports a peer that does not answer the same way in-process and through the daemon, and serves the second read from the hold', async () => {
    await registerUnreachablePeer();
    const inProcess = await gatherRemoteActive(undefined, { quiet: true });

    const reads = new WarmReads();
    server = new FeedHubServer(new FeedHub({ watch: async () => {} }), feedHubSocketPath(), undefined, {}, warmReadMethods(reads));
    await server.start();
    expect(fs.existsSync(feedHubSocketPath())).toBe(true);

    const viaDaemon = await gatherRemoteActive(undefined, { quiet: true });
    expect(viaDaemon.skipped).toEqual(inProcess.skipped);
    expect(viaDaemon.skipped).toContain('warm-dead-peer');
    expect(viaDaemon.sessions).toEqual(inProcess.sessions);
    expect(reads.size).toBe(1);

    const started = performance.now();
    const again = await gatherRemoteActive(undefined, { quiet: true });
    expect(performance.now() - started).toBeLessThan(500);
    expect(again.skipped).toEqual(viaDaemon.skipped);
  });

  it('reads in-process for a forced read and for named hosts, and holds a changed address apart', async () => {
    await registerUnreachablePeer();
    const reads = new WarmReads();
    server = new FeedHubServer(new FeedHub({ watch: async () => {} }), feedHubSocketPath(), undefined, {}, warmReadMethods(reads));
    await server.start();

    await gatherRemoteActive(undefined, { quiet: true, maxAgeMs: 0 });
    const lines: string[] = [];
    const write = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => { lines.push(String(chunk)); return true; });
    try { await gatherRemoteActive(['no-such-box-4818'], { quiet: true }); }
    finally { write.mockRestore(); }
    expect(lines.join('')).toContain('no-such-box-4818: not a resolvable ssh target');
    expect(reads.size).toBe(0);

    await gatherRemoteActive(undefined, { quiet: true });
    await upsertDevice('warm-dead-peer', { platform: 'linux', user: 'no-such-user-4818', address: { via: 'manual', ip: '127.0.0.2' } });
    await gatherRemoteActive(undefined, { quiet: true });
    expect(reads.size).toBe(2);
  });

  it('limits feed.list to compatible readers and leaves update fan-out to the caller', async () => {
    const list = warmReadMethods(new WarmReads())['feed.list'];
    const params = { home: process.env.HOME ?? null, tz: process.env.TZ ?? null, filter: 'updates' };
    const devices = process.env.AGENTS_DEVICES_DIR;
    try {
      process.env.AGENTS_DEVICES_DIR = process.env.HOME;
      expect(await list(params)).toEqual({ needsCaller: true });
      delete process.env.AGENTS_DEVICES_DIR;
      expect(await list({ ...params, home: 'different' })).toEqual({ needsCaller: true });
      expect(await list({ ...params, tz: 'different' })).toEqual({ needsCaller: true });
      for (const extra of [{ dispatch: true }, { pause: 'id' }, { kill: 'id' }, { filter: 0 }, { project: false }, { flat: 'yes' }, { acceptPeerUpdates: 'yes' }]) {
        await expect(list({ ...params, ...extra })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
      }
      expect(await list({ ...params, acceptPeerUpdates: false })).toEqual({ needsCaller: true });
      expect(await list({ ...params, filter: 'all', acceptPeerUpdates: false })).toEqual({ needsCaller: true });
      expect(await list(params)).toMatchObject({ view: 'updates', peerUpdates: true });
      expect(await list({ ...params, local: true })).toMatchObject({ view: 'updates', peerUpdates: false });
    } finally {
      if (devices !== undefined) process.env.AGENTS_DEVICES_DIR = devices;
    }
  });

  it('projects the same roster for compatible callers and refuses unknown versions', async () => {
    writeActiveSessionsCache('fleet', [{
      machine: 'unit-a', kind: 'codex', status: 'idle', context: 'headless', pid: process.pid, pidAlive: true,
    }]);
    const list = warmReadMethods(new WarmReads())['ps.list'];
    const params = { projection: 'list-v1', home: process.env.HOME, tz: process.env.TZ ?? null };
    expect(await list(params)).toMatchObject({ machines: [{ machine: 'unit-a', total: 1 }] });
    expect(await list({ ...params, json: true })).toMatchObject({ sessions: [{ viewingIn: null, project: 'other' }] });
    expect(await list({ ...params, home: 'different' })).toEqual({ needsCaller: true });
    expect(await list({ projection: 'list-v1', environment: [params.home, 'other', null, null, null, null, params.tz] })).toMatchObject({ projection: 'list-v1' });
    expect(await list({ ...params, tz: params.tz === null ? 'UTC' : null })).toEqual({ needsCaller: true });
    await expect(list({ projection: 'future' })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  });

  it('shares only simultaneous roster gathers with the same options', async () => {
    writeActiveSessionsCache('fleet', [], { remoteDeviceCount: 2 });
    const list = warmReadMethods(new WarmReads())['ps.list'];
    const [first, second, filtered] = await Promise.all([list({}), list({}), list({ statuses: ['idle'] })]);
    expect(first).toBe(second);
    expect(first).not.toBe(filtered);
    writeActiveSessionsCache('fleet', [], { remoteDeviceCount: 3 });
    expect(await list({})).toMatchObject({ remoteDeviceCount: 3 });
  });

  it('reports the same peer warning from ps.list and from fallback to an older fan-out daemon', async () => {
    await registerUnreachablePeer();
    for (const legacy of [true, false]) {
      writeActiveSessionsCache('fleet', [], { capturedAt: 0 });
      const reads = new WarmReads();
      const methods = warmReadMethods(reads);
      if (legacy) delete methods['ps.list'];
      server = new FeedHubServer(sharedFleetFeedHub(), undefined, undefined, {}, methods);
      await server.start();
      if (legacy) await expect(callDaemon('ps.list')).rejects.toMatchObject({ code: 'METHOD_NOT_FOUND' });
      const roster = await readPsRoster({ json: true });
      expect(reads.size).toBe(1);
      expect(roster.remoteSkipped).toContain('warm-dead-peer');
      expect(roster.warnings).toContain('  warm-dead-peer: unreachable or no agents CLI — skipped\n');
      await server.stop();
      server = undefined;
    }
  });

  it('refuses a fan-out the daemon does not hold, and devices it is not given', async () => {
    server = new FeedHubServer(new FeedHub({ watch: async () => {} }), feedHubSocketPath(), undefined, {}, warmReadMethods(new WarmReads()));
    await server.start();
    await expect(callDaemon('fleet.fanout', { args: ['projects', 'list', '--json'], noFanoutEnv: 'AGENTS_PROJECTS_LOCAL' }, { endpoint: feedHubEndpoint() }))
      .rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(callDaemon('fleet.list', {}, { endpoint: feedHubEndpoint() })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  });
});
