import type { DaemonMethods } from '../feed/hub-server.js';
import { DaemonRpcError } from '../feed/hub-server.js';

export interface Held<T> { value: T; capturedAt: number }

// Keep refreshing a read for this long after its last caller, so a UI that polls never waits on SSH.
export const WARM_READ_DEMAND_MS = 10 * 60_000;
export const WARM_READ_REFRESH_MS = 15_000;
const MAX_KEYS = 16;

export class WarmRead<T> {
  private held: Held<T> | undefined;
  private inflight: Promise<Held<T>> | undefined;
  lastReadMs = 0;

  constructor(private readonly gather: () => Promise<Held<T>>, private readonly now: () => number = Date.now) {}

  read(maxAgeMs: number): Promise<Held<T>> {
    this.lastReadMs = this.now();
    const held = this.held;
    if (held && this.now() - held.capturedAt <= maxAgeMs) return Promise.resolve(held);
    return this.refresh();
  }

  refresh(): Promise<Held<T>> {
    this.inflight ??= this.gather()
      .then((next) => { this.held = next; return next; })
      .finally(() => { this.inflight = undefined; });
    return this.inflight;
  }

  get refreshing(): boolean { return this.inflight !== undefined; }
}

export class WarmReads {
  private readonly reads = new Map<string, WarmRead<unknown>>();

  constructor(private readonly now: () => number = Date.now) {}

  read<T>(key: string, maxAgeMs: number, gather: () => Promise<Held<T>>): Promise<Held<T>> {
    let entry = this.reads.get(key) as WarmRead<T> | undefined;
    if (!entry) {
      if (this.reads.size >= MAX_KEYS) this.forgetIdle(0);
      entry = new WarmRead<T>(gather, this.now);
      this.reads.set(key, entry as WarmRead<unknown>);
    }
    return entry.read(maxAgeMs);
  }

  // One tick: refresh every read a caller wanted recently, drop the rest.
  tick(onError: (key: string, error: Error) => void): void {
    this.forgetIdle(WARM_READ_DEMAND_MS);
    for (const [key, entry] of this.reads) {
      if (entry.refreshing) continue;
      entry.refresh().catch((error: unknown) => onError(key, error instanceof Error ? error : new Error(String(error))));
    }
  }

  private forgetIdle(demandMs: number): void {
    const now = this.now();
    for (const [key, entry] of this.reads) {
      if (!entry.refreshing && now - entry.lastReadMs >= demandMs) this.reads.delete(key);
    }
  }

  get size(): number { return this.reads.size; }
}

function maxAgeParam(params: Record<string, unknown>, fallback: number): number {
  const value = params.maxAgeMs;
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new DaemonRpcError('INVALID_PARAMS', 'maxAgeMs must be a non-negative number');
  }
  return value;
}

// The read methods the daemon answers on the feed socket. Each runs the same loader the CLI runs in-process.
export function warmReadMethods(reads: WarmReads): DaemonMethods {
  return {
    'ps.list': async (params) => {
      const scope = params.scope ?? 'fleet';
      if (scope !== 'fleet' && scope !== 'local') throw new DaemonRpcError('INVALID_PARAMS', 'scope must be "fleet" or "local"');
      const [{ gatherActiveSessions }, { DEFAULT_ACTIVE_CACHE_MAX_AGE_MS }] = await Promise.all([
        import('../session/active.js'),
        import('../session/session-cache.js'),
      ]);
      const held = await reads.read(`ps.list:${scope}`, maxAgeParam(params, DEFAULT_ACTIVE_CACHE_MAX_AGE_MS), async () => {
        const capturedAt = Date.now();
        const value = await gatherActiveSessions({ local: scope === 'local', forceRefresh: true });
        return { value, capturedAt };
      });
      return { ...held.value, capturedAt: held.capturedAt };
    },
    'fleet.list': async (params) => {
      const names = params.devices;
      if (!Array.isArray(names) || !names.every((n) => typeof n === 'string')) {
        throw new DaemonRpcError('INVALID_PARAMS', 'devices must be a list of device names');
      }
      const [{ loadDevices }, { loadFleetStats }, { machineId }] = await Promise.all([
        import('../devices/registry.js'),
        import('../devices/stats-cache.js'),
        import('../machine-id.js'),
      ]);
      const sorted = [...names].sort();
      const held = await reads.read(`fleet.list:${sorted.join(',')}`, maxAgeParam(params, WARM_READ_REFRESH_MS * 2), async () => {
        const capturedAt = Date.now();
        const reg = await loadDevices();
        const devices = sorted.flatMap((name) => (reg[name] ? [reg[name]] : []));
        const res = await loadFleetStats(devices, { selfName: machineId() });
        return { value: { stats: Object.fromEntries(res.stats), oldestFetchedAt: res.oldestFetchedAt, servedFromCache: res.servedFromCache }, capturedAt };
      });
      return { ...held.value, capturedAt: held.capturedAt };
    },
    'feed.list': async (params) => {
      const all = params.all === true;
      const { gatherFeedBlocks } = await import('../feed/view.js');
      const { DEFAULT_ACTIVE_CACHE_MAX_AGE_MS } = await import('../session/session-cache.js');
      const held = await reads.read(`feed.list:${all ? 'all' : 'open'}`, maxAgeParam(params, DEFAULT_ACTIVE_CACHE_MAX_AGE_MS), async () => {
        const capturedAt = Date.now();
        const value = await gatherFeedBlocks({ all });
        return { value, capturedAt };
      });
      return { ...held.value, capturedAt: held.capturedAt };
    },
  };
}
