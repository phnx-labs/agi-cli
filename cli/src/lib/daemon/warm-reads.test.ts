import { describe, expect, it } from 'vitest';
import { WarmReads, WARM_READ_DEMAND_MS } from './warm-reads.js';

function clock() {
  let now = 1_000_000;
  return { now: () => now, advance: (ms: number) => { now += ms; } };
}

describe('WarmReads', () => {
  it('serves the held value within maxAge, gathers past it, and shares one gather between concurrent readers', async () => {
    const c = clock();
    const reads = new WarmReads(c.now);
    let gathers = 0;
    let release: () => void = () => {};
    const gather = () => new Promise<{ value: number; capturedAt: number }>((resolve) => {
      gathers += 1;
      const capturedAt = c.now();
      const n = gathers;
      release = () => resolve({ value: n, capturedAt });
    });

    const first = reads.read('k', 30_000, gather);
    const second = reads.read('k', 30_000, gather);
    release();
    expect((await first).value).toBe(1);
    expect((await second).value).toBe(1);
    expect(gathers).toBe(1);

    c.advance(29_000);
    expect((await reads.read('k', 30_000, gather)).value).toBe(1);
    expect(gathers).toBe(1);

    c.advance(2_000);
    const stale = reads.read('k', 30_000, gather);
    release();
    expect((await stale).value).toBe(2);
  });

  it('keeps refreshing a read while it was wanted recently, then forgets it', async () => {
    const c = clock();
    const reads = new WarmReads(c.now);
    let gathers = 0;
    const gather = async () => ({ value: ++gathers, capturedAt: c.now() });
    await reads.read('ps', 30_000, gather);
    expect(gathers).toBe(1);

    const errors: string[] = [];
    reads.tick((key) => errors.push(key));
    await new Promise((resolve) => setImmediate(resolve));
    expect(gathers).toBe(2);

    c.advance(WARM_READ_DEMAND_MS);
    reads.tick((key) => errors.push(key));
    await new Promise((resolve) => setImmediate(resolve));
    expect(gathers).toBe(2);
    expect(reads.size).toBe(0);
    expect(errors).toEqual([]);
  });

  it('reports a refresh that fails and keeps serving what it held', async () => {
    const c = clock();
    const reads = new WarmReads(c.now);
    let fail = false;
    const gather = async () => { if (fail) throw new Error('ssh down'); return { value: 'ok', capturedAt: c.now() }; };
    await reads.read('feed', 30_000, gather);
    fail = true;
    const errors: string[] = [];
    reads.tick((key, error) => errors.push(`${key}: ${error.message}`));
    await new Promise((resolve) => setImmediate(resolve));
    expect(errors).toEqual(['feed: ssh down']);
    expect((await reads.read('feed', 30_000, gather)).value).toBe('ok');
  });
});
