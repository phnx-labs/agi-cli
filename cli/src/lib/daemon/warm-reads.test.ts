import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import { WarmReads, WARM_READ_DEMAND_MS, warmReadMethods } from './warm-reads.js';
import { FeedHubServer, callDaemon, feedHubEndpoint, feedHubSocketPath } from '../feed/hub-server.js';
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
    reads.tick(() => {});
    await new Promise((resolve) => setImmediate(resolve));
    expect(gathers).toBe(2);

    c.advance(WARM_READ_DEMAND_MS);
    reads.tick(() => {});
    await new Promise((resolve) => setImmediate(resolve));
    expect([gathers, reads.size]).toEqual([2, 0]);
  });

  it('reports a refresh that fails and keeps serving what it held', async () => {
    const c = clock();
    const reads = new WarmReads(c.now);
    let fail = false;
    const gather = async () => { if (fail) throw new Error('ssh down'); return { value: 'ok', capturedAt: c.now() }; };
    await reads.read('feed', within(15_000), gather);
    fail = true;
    const errors: string[] = [];
    reads.tick((key, error) => errors.push(`${key}: ${error.message}`));
    await new Promise((resolve) => setImmediate(resolve));
    expect(errors).toEqual(['feed: ssh down']);
    expect((await reads.read('feed', within(15_000), gather)).value).toBe('ok');
  });
});

describe('the fleet fan-out through the real daemon socket', () => {
  let server: FeedHubServer | undefined;
  afterEach(async () => { await server?.stop(); server = undefined; });

  it('reports a peer that does not answer the same way in-process and through the daemon, and serves the second read from the hold', async () => {
    await upsertDevice('warm-dead-peer', { platform: 'linux', user: 'no-such-user-4818', address: { via: 'manual', ip: '127.0.0.1' } });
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

  it('refuses a fan-out the daemon does not hold, and devices it is not given', async () => {
    server = new FeedHubServer(new FeedHub({ watch: async () => {} }), feedHubSocketPath(), undefined, {}, warmReadMethods(new WarmReads()));
    await server.start();
    await expect(callDaemon('fleet.fanout', { args: ['projects', 'list', '--json'], noFanoutEnv: 'AGENTS_PROJECTS_LOCAL' }, { endpoint: feedHubEndpoint() }))
      .rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(callDaemon('fleet.list', {}, { endpoint: feedHubEndpoint() })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  });
});
