import type { DaemonMethods } from '../feed/hub-server.js';
import { DaemonRpcError } from '../feed/hub-server.js';

export interface Held<T> { value: T; capturedAt: number }

export const WARM_READ_DEMAND_MS = 5 * 60_000;
export const WARM_READ_REFRESH_MS = 10_000;
export const LIVE_STATUS_MAX_AGE_MS = 15_000;
const NON_LIVE_HOLD_MS = 30_000;
const MAX_KEYS = 64;

export class WarmRead<T> {
  private held: Held<T> | undefined;
  private inflight: Promise<Held<T>> | undefined;
  lastReadMs = 0;

  constructor(private readonly gather: () => Promise<Held<T>>, private readonly now: () => number = Date.now) {}

  read(fresh: (held: Held<T>, ageMs: number) => boolean): Promise<Held<T>> {
    this.lastReadMs = this.now();
    const held = this.held;
    if (held && fresh(held, this.now() - held.capturedAt)) return Promise.resolve(held);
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

  read<T>(key: string, fresh: (held: Held<T>, ageMs: number) => boolean, gather: () => Promise<Held<T>>): Promise<Held<T>> {
    let entry = this.reads.get(key) as WarmRead<T> | undefined;
    if (!entry) {
      if (this.reads.size >= MAX_KEYS) this.forgetIdle(0);
      if (this.reads.size >= MAX_KEYS) throw new DaemonRpcError('INVALID_PARAMS', `the daemon already holds ${MAX_KEYS} reads`);
      entry = new WarmRead<T>(gather, this.now);
      this.reads.set(key, entry as WarmRead<unknown>);
    }
    return entry.read(fresh as (held: Held<unknown>, ageMs: number) => boolean) as Promise<Held<T>>;
  }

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

function stringList(value: unknown, name: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
    throw new DaemonRpcError('INVALID_PARAMS', `${name} must be a list of strings`);
  }
  return value;
}

export function warmReadMethods(reads: WarmReads): DaemonMethods {
  return {
    'fleet.fanout': async (params) => {
      const args = stringList(params.args, 'args') ?? [];
      const noFanoutEnv = typeof params.noFanoutEnv === 'string' ? params.noFanoutEnv : '';
      const { WARM_FANOUT_READS, warmFanoutKey, fanoutTargets, captureFanoutTarget } = await import('../remote-agents-json.js');
      const read = warmFanoutKey(args, noFanoutEnv);
      if (!WARM_FANOUT_READS.has(read)) throw new DaemonRpcError('INVALID_PARAMS', `the daemon does not hold ${JSON.stringify(read)}`);
      const { targets, discoveryFailed } = await fanoutTargets(stringList(params.hosts, 'hosts'));
      const captures = Object.fromEntries(await Promise.all(targets.map(async (target) => {
        const held = await reads.read(`fanout:${read}:${target.name}`,
          (h: Held<{ code: number | null; stdout: string }>, age) => age <= (h.value.code === 0 ? LIVE_STATUS_MAX_AGE_MS : NON_LIVE_HOLD_MS),
          async () => {
            const capturedAt = Date.now();
            return { value: await captureFanoutTarget(target, { args, noFanoutEnv }), capturedAt };
          });
        return [target.name, held.value] as const;
      })));
      return { targets, discoveryFailed, captures };
    },
    'fleet.list': async (params) => {
      const names = stringList(params.devices, 'devices');
      if (!names) throw new DaemonRpcError('INVALID_PARAMS', 'devices must be a list of device names');
      const [{ loadDevices }, { loadFleetStats }, { machineId }] = await Promise.all([
        import('../devices/registry.js'),
        import('../devices/stats-cache.js'),
        import('../machine-id.js'),
      ]);
      const sorted = [...names].sort();
      const held = await reads.read(`fleet.list:${sorted.join(',')}`, (_h, age) => age <= NON_LIVE_HOLD_MS, async () => {
        const capturedAt = Date.now();
        const reg = await loadDevices();
        const devices = sorted.flatMap((name) => (reg[name] ? [reg[name]] : []));
        const res = await loadFleetStats(devices, { selfName: machineId() });
        return { value: { stats: Object.fromEntries(res.stats), oldestFetchedAt: res.oldestFetchedAt, servedFromCache: res.servedFromCache }, capturedAt };
      });
      return held.value;
    },
  };
}
