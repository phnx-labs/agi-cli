
import * as os from 'os';
import type { DeviceProfile } from '../devices/registry.js';
import { pushBundleToHost } from '../secrets-client.js';
import type { RemoteBackend } from '../secrets-types.js';
import { AUTH_STORE_ALIAS, inspectReservedAuthBundle, isReservedBundleName } from '../secrets-policy.js';
import { deviceIdentityArgs, sshTargetFor } from '../devices/connect.js';
import { resolveDeviceProfile } from '../devices/resolve-profile.js';
import { readyProbe, bootstrapAgentsCli } from '../hosts/ready.js';
import { buildRemoteAgentsInvocation } from '../hosts/remote-cmd.js';
import { sshExec } from '../ssh-exec.js';
import type { TeamsDoctorEntry } from '../teams/agents.js';
import { hasPortableAuthFiles } from './auth-sync.js';
import type {
  DeviceDesired,
  DeviceProbe,
  DeviceDiff,
  FleetAction,
  FleetPlan,
  AuthFilePayload,
} from './types.js';

export function agentIdOf(spec: string): string {
  return spec.split('@')[0].trim();
}

export function pinnedVersion(spec: string): string | undefined {
  const at = spec.indexOf('@');
  if (at < 0) return undefined;
  const v = spec.slice(at + 1).trim();
  if (!v || v === 'latest' || v === 'oldest' || v === 'all') return undefined;
  return v;
}

export function rosterNeedsVersions(desired: DeviceDesired[]): boolean {
  return desired.some((d) => d.agents.some((s) => pinnedVersion(s) !== undefined));
}

export function expandAllSpecs(specs: string[], versionsOf: (id: string) => string[]): string[] {
  const out: string[] = [];
  for (const spec of specs) {
    const at = spec.indexOf('@');
    const label = at >= 0 ? spec.slice(at + 1).trim() : '';
    if (label !== 'all') {
      out.push(spec);
      continue;
    }
    const id = agentIdOf(spec);
    const versions = versionsOf(id);
    if (versions.length === 0) {
      throw new Error(`--agent ${spec}: no ${id} versions installed on this machine to replicate.`);
    }
    for (const v of versions) out.push(`${id}@${v}`);
  }
  return [...new Set(out)];
}

export function parseInstalledVersions(stdout: string): Record<string, string[]> | undefined {
  try {
    const arr = JSON.parse(stdout) as Array<{ agent?: unknown; versions?: unknown }>;
    if (!Array.isArray(arr)) return undefined;
    const out: Record<string, string[]> = {};
    for (const a of arr) {
      if (a && typeof a.agent === 'string' && Array.isArray(a.versions)) {
        out[a.agent] = (a.versions as Array<{ version?: unknown }>)
          .map((v) => v?.version)
          .filter((v): v is string => typeof v === 'string');
      }
    }
    return out;
  } catch {
    return undefined;
  }
}

export interface SourceAuth {
  available: Set<string>;
  bound: Set<string>;
  filesByAgent: Map<string, AuthFilePayload[]>;
}

/**
 * Bundles `fleet apply` considers for push. The reserved file-backed `auth`
 * bundle is always included when it exists locally — it is the fleet-shared
 * setup-token store and must not wait on `--provision-secrets` / a manifest
 * list (PHNX-2371).
 */
export function fleetSecretsBundles(declared: string[] | undefined): string[] {
  const out = [...(declared ?? [])];
  const auth = inspectReservedAuthBundle();
  if (auth.exists && auth.ok && !out.includes(AUTH_STORE_ALIAS)) {
    out.push(AUTH_STORE_ALIAS);
  }
  return out;
}

interface DiffContext {
  targetCliVersion: string;
  sourceAuth: SourceAuth;
  secretsBundles?: string[];
  /** `--provision-secrets`. OFF by default: pushing a bundle moves credential
   *  VALUES to another machine, so it is opted into per invocation and never
   *  defaulted from the shared `agents.yaml` (RUSH-1968). */
  provisionSecrets?: boolean;
  isHostPinned?: (device: string) => boolean;
  forceSecrets?: boolean;
}

export function diffFleet(desired: DeviceDesired[], probes: Map<string, DeviceProbe>, ctx: DiffContext): FleetPlan {
  const devices: DeviceDiff[] = [];
  const actions: FleetAction[] = [];

  for (const d of desired) {
    const probe = probes.get(d.device) ?? {
      device: d.device,
      reachable: false,
      installedAgents: [],
      note: 'not probed',
    };
    const rowActions: FleetAction[] = [];
    const loginBlocked: string[] = [];
    const secretsNeeded: string[] = [];

    if (probe.reachable) {
      if (!probe.cliVersion) {
        rowActions.push({ device: d.device, kind: 'install-cli', detail: `install agents-cli ${ctx.targetCliVersion}` });
      } else if (probe.cliVersion !== ctx.targetCliVersion) {
        rowActions.push({ device: d.device, kind: 'upgrade-cli', detail: `agents-cli ${probe.cliVersion} -> ${ctx.targetCliVersion}` });
      }
      for (const spec of d.agents) {
        const id = agentIdOf(spec);
        const want = pinnedVersion(spec);
        const present = want !== undefined
          ? (probe.installedVersions?.[id]?.includes(want) ?? false)
          : probe.installedAgents.includes(id);
        if (!present) {
          rowActions.push({ device: d.device, kind: 'add-agent', agent: id, spec, detail: `install ${spec}` });
        }
      }
      if (d.sync.length > 0) {
        rowActions.push({ device: d.device, kind: 'sync-config', detail: `sync config (${d.sync.join(', ')})` });
      }
      if (d.login === 'sync') {
        for (const id of [...new Set(d.agents.map(agentIdOf))]) {
          if (hasPortableAuthFiles(id)) {
            loginBlocked.push(id);
            rowActions.push({
              device: d.device,
              kind: 'needs-login',
              agent: id,
              detail: `${id}: a native OAuth login can't be copied between devices (SING-1b) — log in on ${d.device} itself, or sync a portable provider account (agents accounts sync)`,
            });
          }
        }
      }
      if (ctx.secretsBundles && ctx.secretsBundles.length > 0) {
        for (const bundle of ctx.secretsBundles) {
          const decision = decideSecretPush(bundle, d, probe, ctx);
          if (decision.push) {
            rowActions.push({
              device: d.device,
              kind: 'push-secret',
              bundle,
              detail: `push secrets bundle '${bundle}' (${decision.backend} backend)`,
            });
          } else {
            secretsNeeded.push(bundle);
            rowActions.push({ device: d.device, kind: 'needs-secret', bundle, detail: decision.reason });
          }
        }
      }
    }

    devices.push({ device: d.device, desired: d, probe, actions: rowActions, loginBlocked, secretsNeeded });
    actions.push(...rowActions);
  }

  return { devices, actions };
}

interface SecretPushDecision {
  push: boolean;
  backend: RemoteBackend;
  reason: string;
}

/**
 * Decide whether `fleet apply` may push one declared bundle to one device.
 *
 * PURE — no ssh, no keychain, no filesystem beyond the injectable pin check — so
 * every branch is unit-testable with no live fleet. Three gates, in order, and
 * each REFUSAL still yields a `needs-secret` reminder rather than silence:
 *
 *   1. `--provision-secrets` must be set. Off by default, and deliberately a
 *      flag rather than an `agents.yaml` field: the manifest is shared, so a
 *      file-level default means someone else's `apply -y` ships credential
 *      values without deciding to (RUSH-1968's shape of accident).
 *   2. The device must be reachable — nothing to push to otherwise.
 *   3. The host key must be PINNED. This moves credential values to another
 *      machine, so it holds the EXEC-34 bar for credential transfers: an
 *      unpinned device earns its pin through a normal `agents ssh <device>`.
 *
 * Backend follows the platform, and this is the load-bearing default of the
 * whole feature: **file on Linux, keychain on macOS/Windows**. A headless Linux
 * box has no keychain (`lib/secrets/linux.ts`), and the file store there
 * auto-provisions its OWN machine-local key — so each box ends up with an
 * unshared at-rest key and NO passphrase is forwarded. That is the direct
 * alternative to the fleet-wide shared secret this ticket exists to remove.
 *
 * The reserved `auth` bundle is the exception: it is always file-backed
 * (SEC-GAP-3) and is pushed even without `--provision-secrets`, because it is
 * the one fleet-shared setup-token store (PHNX-2371).
 */
export function decideSecretPush(
  bundle: string,
  desired: DeviceDesired,
  probe: DeviceProbe,
  ctx: DiffContext,
): SecretPushDecision {
  const device = desired.device;
  const reserved = isReservedBundleName(bundle);
  const backend: RemoteBackend = reserved || probe.platform === 'linux' ? 'file' : 'keychain';
  const manual = `recreate secrets bundle '${bundle}' (\`agents ssh ${device} -- secrets create ${bundle}\`)`;

  if (!ctx.provisionSecrets && !reserved) {
    return { push: false, backend, reason: `${manual} — or re-run with --provision-secrets to push it` };
  }
  if (!probe.reachable) {
    return { push: false, backend, reason: manual };
  }
  if (!ctx.forceSecrets && probe.remoteBundles
      && Object.prototype.hasOwnProperty.call(probe.remoteBundles, bundle)) {
    return { push: false, backend, reason: `secrets bundle '${bundle}' already present on ${device} — pass --force to overwrite` };
  }

  if (!ctx.isHostPinned?.(device)) {
    return {
      push: false,
      backend,
      reason: `${manual} — host key not pinned; run \`agents ssh ${device}\` once to pin it, then re-apply`,
    };
  }
  return { push: true, backend, reason: '' };
}


function osHint(platform: string | undefined): string | undefined {
  return platform === 'windows' ? 'windows' : undefined;
}

function remoteEnv(platform: string | undefined): Record<string, string> | undefined {
  return platform === 'windows' ? undefined : { PATH: '$HOME/.agents/.cache/shims:$HOME/.local/bin:$PATH' };
}

interface ProbeOptions {
  withVersions?: boolean;
  withSecrets?: boolean;
}

export function probeDevice(rawDevice: DeviceProfile, opts?: ProbeOptions): DeviceProbe {
  const device = resolveDeviceProfile(rawDevice);
  let target: string;
  try {
    target = sshTargetFor(device);
  } catch (e) {
    return { device: device.name, reachable: false, platform: device.platform, installedAgents: [], note: (e as Error).message };
  }
  const hint = osHint(device.platform);
  const extraSshArgs = deviceIdentityArgs(device);
  const ready = readyProbe(target, hint, extraSshArgs);
  if (!ready.reachable) {
    return { device: device.name, reachable: false, platform: device.platform, installedAgents: [], note: 'unreachable' };
  }
  let installed: string[] = [];
  if (ready.version) {
    const remoteCmd = buildRemoteAgentsInvocation(['doctor', '--teams', '--json'], undefined, hint, remoteEnv(device.platform));
    const res = sshExec(target, remoteCmd, { timeoutMs: 30000, multiplex: true, extraSshArgs });
    if (res.code !== 0) {
      const note = res.timedOut ? 'Doctor timed out' : 'Doctor failed. Run agents upgrade on this device.';
      return { device: device.name, reachable: false, platform: device.platform, installedAgents: [], note };
    }
    try {
      const map = JSON.parse(res.stdout) as Record<string, TeamsDoctorEntry>;
      installed = Object.entries(map).filter(([, e]) => e?.installed).map(([k]) => k);
    } catch {
      return { device: device.name, reachable: false, platform: device.platform, installedAgents: [], note: 'Invalid doctor response. Run agents upgrade on this device.' };
    }
  }
  let installedVersions: Record<string, string[]> | undefined;
  if (opts?.withVersions) {
    const viewCmd = buildRemoteAgentsInvocation(['view', '--json'], undefined, hint, remoteEnv(device.platform));
    const vres = sshExec(target, viewCmd, { timeoutMs: 30000, multiplex: true, extraSshArgs });
    if (vres.code === 0) installedVersions = parseInstalledVersions(vres.stdout);
  }
  let remoteBundles: Record<string, string> | undefined;
  if (opts?.withSecrets) {
    const listCmd = buildRemoteAgentsInvocation(['list', '--json'], undefined, hint, remoteEnv(device.platform), 'secrets');
    const lres = sshExec(target, listCmd, { timeoutMs: 30000, multiplex: true, extraSshArgs });
    if (lres.code === 0) remoteBundles = parseRemoteBundles(lres.stdout);
  }
  return {
    device: device.name,
    reachable: true,
    platform: device.platform,
    cliVersion: ready.version ?? undefined,
    installedAgents: installed,
    installedVersions,
    remoteBundles,
  };
}

export function parseRemoteBundles(stdout: string): Record<string, string> {
  try {
    const parsed = JSON.parse(stdout) as unknown;
    const rows = Array.isArray(parsed)
      ? parsed
      : Array.isArray((parsed as { bundles?: unknown })?.bundles)
        ? (parsed as { bundles: unknown[] }).bundles
        : [];
    const out: Record<string, string> = Object.create(null);
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const r = row as Record<string, unknown>;
      const name = typeof r.name === 'string' ? r.name : undefined;
      if (!name) continue;
      const ts = typeof r.updatedAt === 'string' ? r.updatedAt
        : typeof r.updated_at === 'string' ? r.updated_at
          : '';
      out[name] = ts;
    }
    return out;
  } catch {
    return {};
  }
}

export interface ApplyStep {
  kind: FleetAction['kind'];
  ok: boolean;
  detail: string;
}

export interface DeviceApplyResult {
  device: string;
  ok: boolean;
  steps: ApplyStep[];
  note?: string;
}

interface ExecContext {
  targetCliVersion: string;
  source: string;
  sourceAuth: SourceAuth;
  dryRun?: boolean;
}

async function reconcileDevice(row: DeviceDiff, rawDevice: DeviceProfile, ctx: ExecContext): Promise<DeviceApplyResult> {
  const device = resolveDeviceProfile(rawDevice);
  if (!row.probe.reachable) {
    return { device: row.device, ok: false, steps: [], note: row.probe.note ?? 'unreachable' };
  }
  const steps: ApplyStep[] = [];
  let target: string;
  try {
    target = sshTargetFor(device);
  } catch (e) {
    return { device: row.device, ok: false, steps: [], note: (e as Error).message };
  }
  const hint = osHint(device.platform);
  const env = remoteEnv(device.platform);
  const extraSshArgs = deviceIdentityArgs(device);
  let ok = true;

  const sshAgents = (args: string[], input?: string) =>
    sshExec(target, buildRemoteAgentsInvocation(args, undefined, hint, env), { timeoutMs: 300000, multiplex: true, input, extraSshArgs });

  const cliAction = row.actions.find((a) => a.kind === 'install-cli' || a.kind === 'upgrade-cli');
  if (cliAction) {
    const r = bootstrapAgentsCli(target, ctx.targetCliVersion, hint, extraSshArgs);
    steps.push({ kind: cliAction.kind, ok: r.ok, detail: cliAction.detail });
    ok = ok && r.ok;
  }

  for (const a of row.actions.filter((x) => x.kind === 'add-agent')) {
    const spec = a.spec!;
    const r = sshAgents(['add', spec, '--yes']);
    steps.push({ kind: 'add-agent', ok: r.code === 0, detail: a.detail });
    ok = ok && r.code === 0;
  }

  if (row.actions.some((a) => a.kind === 'sync-config')) {
    const scopes = row.desired.sync.length > 0 ? row.desired.sync : [''];
    let syncOk = true;
    for (const scope of scopes) {
      const r = sshAgents(scope ? ['sync', scope] : ['sync']);
      syncOk = syncOk && r.code === 0;
    }
    steps.push({ kind: 'sync-config', ok: syncOk, detail: `sync config (${row.desired.sync.join(', ') || 'default'})` });
    ok = ok && syncOk;
  }


  const pushSecrets = row.actions.filter((a) => a.kind === 'push-secret');
  for (const action of pushSecrets) {
    const bundle = action.bundle;
    if (!bundle) {
      steps.push({ kind: 'push-secret', ok: false, detail: 'push-secret action carried no bundle name' });
      ok = false;
      continue;
    }
    const backend: RemoteBackend = isReservedBundleName(bundle) || device.platform === 'linux' ? 'file' : 'keychain';
    try {
      const out = await pushBundleToHost(bundle, target, {
        remoteBackend: backend,
        operation: `fleet apply ${row.device}`,
      });
      steps.push({
        kind: 'push-secret',
        ok: out.ok,
        detail: out.ok
          ? `secrets '${bundle}' -> ${row.device} (${backend}): ${out.message}`
          : `secrets '${bundle}' -> ${row.device}: ${out.message}`,
      });
      ok = ok && out.ok;
    } catch (e) {
      steps.push({ kind: 'push-secret', ok: false, detail: `secrets '${bundle}': ${(e as Error).message}` });
      ok = false;
    }
  }

  for (const blocked of row.loginBlocked) {
    steps.push({ kind: 'needs-login', ok: false, detail: `${blocked} needs a manual login (\`agents ssh ${row.device} -- ${blocked}\`)` });
  }
  for (const bundle of row.secretsNeeded) {
    steps.push({ kind: 'needs-secret', ok: false, detail: `secrets bundle '${bundle}' must exist on ${row.device} (\`agents ssh ${row.device} -- secrets create ${bundle}\`)` });
  }

  return { device: row.device, ok, steps };
}

export async function pool<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function runFleetApply(
  rows: DeviceDiff[],
  nameToProfile: Map<string, DeviceProfile>,
  ctx: ExecContext,
  concurrency = 6,
): Promise<DeviceApplyResult[]> {
  return pool(rows, concurrency, async (row) => {
    const profile = nameToProfile.get(row.device);
    if (!profile) return { device: row.device, ok: false, steps: [], note: 'no device profile' };
    return reconcileDevice(row, profile, ctx);
  });
}

export function sourceHome(): string {
  return os.homedir();
}
