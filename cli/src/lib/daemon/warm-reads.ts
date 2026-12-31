import type { DaemonMethods } from '../feed/hub-server.js';
import { DaemonRpcError } from '../feed/hub-server.js';

export interface Held<T> { value: T; capturedAt: number }

export const WARM_READ_DEMAND_MS = 5 * 60_000;
export const WARM_READ_TICK_MS = 1_000;
export const LIVE_STATUS_MAX_AGE_MS = 15_000;
const NON_LIVE_HOLD_MS = 30_000;

export class WarmRead<T> {
  private held: Held<T> | undefined;
  private inflight: Promise<Held<T>> | undefined;
  private fresh: (held: Held<T>, ageMs: number) => boolean = () => false;
  private lastGatherMs = 0;
  lastReadMs = 0;

  constructor(private readonly gather: () => Promise<Held<T>>, private readonly now: () => number = Date.now) {}

  read(fresh: (held: Held<T>, ageMs: number) => boolean, keep = fresh): Promise<Held<T>> {
    this.lastReadMs = this.now();
    this.fresh = keep;
    const held = this.held;
    if (held && fresh(held, this.now() - held.capturedAt)) return Promise.resolve(held);
    return this.refresh();
  }

  due(): boolean {
    const held = this.held;
    return !held || !this.fresh(held, this.now() - held.capturedAt + WARM_READ_TICK_MS + this.lastGatherMs);
  }

  refresh(): Promise<Held<T>> {
    const startedMs = this.now();
    this.inflight ??= this.gather()
      .then((next) => { this.held = next; this.lastGatherMs = this.now() - startedMs; return next; })
      .finally(() => { this.inflight = undefined; });
    return this.inflight;
  }

  get refreshing(): boolean { return this.inflight !== undefined; }
}

export class WarmReads {
  private readonly reads = new Map<string, WarmRead<unknown>>();

  constructor(private readonly now: () => number = Date.now) {}

  read<T>(
    key: string,
    fresh: (held: Held<T>, ageMs: number) => boolean,
    gather: () => Promise<Held<T>>,
    keep: (held: Held<T>, ageMs: number) => boolean = fresh,
  ): Promise<Held<T>> {
    let entry = this.reads.get(key) as WarmRead<T> | undefined;
    if (!entry) {
      entry = new WarmRead<T>(gather, this.now);
      this.reads.set(key, entry as WarmRead<unknown>);
    }
    return entry.read(fresh as (held: Held<unknown>, ageMs: number) => boolean, keep as (held: Held<unknown>, ageMs: number) => boolean) as Promise<Held<T>>;
  }

  tick(onError: (key: string, error: Error) => void): void {
    this.forgetIdle(WARM_READ_DEMAND_MS);
    for (const [key, entry] of this.reads) {
      if (entry.refreshing || !entry.due()) continue;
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

function liveAge(params: Record<string, unknown>): number {
  const maxAgeMs = params.maxAgeMs ?? LIVE_STATUS_MAX_AGE_MS;
  if (typeof maxAgeMs !== 'number' || !Number.isFinite(maxAgeMs) || maxAgeMs < 0) {
    throw new DaemonRpcError('INVALID_PARAMS', 'maxAgeMs must be a non-negative number');
  }
  return Math.min(maxAgeMs, LIVE_STATUS_MAX_AGE_MS);
}

async function shareGather<T>(pending: Map<string, WarmRead<T>>, options: object, gather: () => Promise<T>): Promise<T> {
  const key = JSON.stringify(options);
  let read = pending.get(key);
  if (!read) {
    read = new WarmRead<T>(async () => ({ value: await gather(), capturedAt: Date.now() }));
    pending.set(key, read);
  }
  try {
    return (await read.refresh()).value;
  } finally {
    if (pending.get(key) === read) pending.delete(key);
  }
}

export function warmReadMethods(reads: WarmReads): DaemonMethods {
  type Roster = Awaited<ReturnType<typeof import('../session/roster.js').gatherPsRoster>>;
  const pending = new Map<string, WarmRead<Roster>>();
  type Feed = import('../feed/list.js').FeedList | { needsCaller: true };
  const feeds = new Map<string, WarmRead<Feed>>();
  return {
    'feed.list': async (params) => {
      if (params.home !== (process.env.HOME ?? null) || params.tz !== (process.env.TZ ?? null)) return { needsCaller: true };
      const { gatherFeed, resolveFeedFilter, feedOverrides } = await import('../feed/list.js');
      if (feedOverrides() || process.env.AGENTS_FEED_LOCAL === '1' && !params.local) return { needsCaller: true };
      for (const key of Object.keys(params)) {
        if (key === 'home' || key === 'tz') continue;
        if (['filter', 'project'].includes(key) ? typeof params[key] === 'string'
          : ['flat', 'all', 'local', 'json', 'acceptPeerUpdates'].includes(key) && typeof params[key] === 'boolean') continue;
        throw new DaemonRpcError('INVALID_PARAMS', `invalid feed list option: ${key}`);
      }
      const options = {
        filter: resolveFeedFilter(params.filter as string | undefined), project: params.project as string | undefined,
        flat: params.flat === true, all: params.all === true, local: params.local === true, json: params.json === true,
      };
      const acceptPeerUpdates = params.acceptPeerUpdates !== false;
      return shareGather(feeds, { ...options, acceptPeerUpdates }, () => gatherFeed(options, 'daemon', acceptPeerUpdates));
    },
    'ps.list': async (params) => {
      const maxAgeMs = liveAge(params);
      if (!maxAgeMs || params.hosts !== undefined) throw new DaemonRpcError('INVALID_PARAMS', 'forced and scoped reads run in the CLI');
      if (params.projection !== undefined && params.projection !== 'list-v1') {
        throw new DaemonRpcError('INVALID_PARAMS', 'unknown ps projection');
      }
      const { gatherPsRoster, projectPsRoster, PS_STATUSES } = await import('../session/roster.js');
      const statuses = stringList(params.statuses, 'statuses')?.map(value => {
        const status = PS_STATUSES.find(s => s === value);
        if (!status) throw new DaemonRpcError('INVALID_PARAMS', 'unknown ps status');
        return status;
      });
      const options = {
        maxAgeMs, statuses,
        local: params.local === true,
        json: params.json === true,
        waitingOnly: params.waitingOnly === true,
        bookmarksOnly: params.bookmarksOnly === true,
        includeLead: params.includeLead === true,
      };
      const value = await shareGather(pending, options, () => gatherPsRoster(options));
      if (params.projection !== 'list-v1') return value;
      const [home, tz] = Array.isArray(params.environment)
        ? [params.environment[0], params.environment[6]]
        : [params.home, params.tz];
      return projectPsRoster(value, options.json, params.color === true, home, tz);
    },
    'fleet.fanout': async (params) => {
      const args = stringList(params.args, 'args') ?? [];
      const noFanoutEnv = typeof params.noFanoutEnv === 'string' ? params.noFanoutEnv : '';
      const { WARM_FANOUT_READS, warmFanoutKey, fanoutTargets, captureFanoutTarget } = await import('../remote-agents-json.js');
      const read = warmFanoutKey(args, noFanoutEnv);
      if (!WARM_FANOUT_READS.has(read)) throw new DaemonRpcError('INVALID_PARAMS', `the daemon does not hold ${JSON.stringify(read)}`);
      const liveMaxAgeMs = liveAge(params);
      const { targets, discoveryFailed } = await fanoutTargets();
      const captures = Object.fromEntries(await Promise.all(targets.map(async (target) => {
        const within = (liveMs: number) => (h: Held<{ code: number | null; stdout: string }>, age: number) =>
          age <= (h.value.code === 0 ? liveMs : NON_LIVE_HOLD_MS);
        const held = await reads.read(`fanout:${read}:${JSON.stringify([target.target, target.os, target.extraSshArgs])}`,
          within(liveMaxAgeMs),
          async () => {
            const capturedAt = Date.now();
            return { value: await captureFanoutTarget(target, { args, noFanoutEnv }), capturedAt };
          },
          within(LIVE_STATUS_MAX_AGE_MS));
        return [target.name, { ...held.value, capturedAt: held.capturedAt }] as const;
      })));
      return { targets, discoveryFailed, captures };
    },
    'devices.list': async (params) => {
      if (params.home !== process.env.HOME || process.env.AGENTS_DEVICES_DIR) return { needsCaller: true };
      const { getDevice, loadIgnoredEntries, assertValidDeviceName } = await import('../devices/registry.js');
      if (params.view === 'ignored') {
        const { readMeta } = await import('../state.js');
        return { ignored: loadIgnoredEntries(readMeta({ migrate: false })) };
      }
      if (params.view !== 'config' || typeof params.name !== 'string') {
        throw new DaemonRpcError('INVALID_PARAMS', 'expected ignored or a named device config');
      }
      assertValidDeviceName(params.name);
      const { machineId } = await import('../machine-id.js');
      if (params.self !== machineId() || !await getDevice(params.name)) return { needsCaller: true };
      const { deviceConfigEntries } = await import('../device-config.js');
      return { config: deviceConfigEntries(params.name, false).map(({ spec, value, source }) => ({
        name: spec.name, description: spec.description, value: value ?? null, source,
      })) };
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
