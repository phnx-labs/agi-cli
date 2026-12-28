import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AGENTS, ALL_AGENT_IDS, credentialPresence, getAccountInfo, readAuthAccountIdentity, type AccountInfo } from '../agents.js';
import { nativeAccountCapability, nativeIdentityKey } from '../account-capabilities.js';
import {
  addNativeAccount,
  bindAccount,
  findNativeAccountByIdentity,
  listNativeAccounts,
  type NativeAccount,
} from '../account-registry.js';
import { isLaunchableSignedIn } from '../accounting/rotate.js';
import { compareVersions } from '../agent-spec/primitives.js';
import { isInstallationLikelyActive } from '../installations/active-check.js';
import {
  getGlobalDefault,
  getVersionDir,
  getVersionHomePath,
  invalidateInstalledVersionsCache,
  isVersionIsolated,
  listInstalledVersionDirs,
  readInstallation,
  setGlobalDefault,
} from '../installations/versions.js';
import { getAgentConfigPath, removeVersionedAlias, repointAdoptedConfigToHome } from '../installations/shims.js';
import { countSessionsWithFilePrefix, reindexMovedSessionPaths } from '../session/db.js';
import { atomicWriteFileSync, ensureLockTarget, withFileLockAsync } from '../fs-atomic.js';
import { getHistoryDir, readMeta, updateMeta } from '../state.js';
import type { AgentId, DeviceAccountSlot } from '../types.js';
import { readSlots, recordSlot, slotDir } from './slots.js';

const ACCOUNT_MIGRATION_SCHEMA = 1;

type MigrationActionKind = 'canonical' | 'slot' | 'trash' | 'defer' | 'skip';

interface InstallationInventory {
  agent: AgentId;
  label: string;
  release: string;
  dir: string;
  home: string;
  dirIdentity: string | null;
  homeIdentity: string | null;
  hasBinary: boolean;
  isolated: boolean;
  launchable: boolean;
  signedIn: boolean;
  hasCredential: boolean;
  identityKey: string | null;
  email: string | null;
  accountKey: string | null;
  accountId: string | null;
  sessionCount: number;
  busy: boolean;
}

interface MigrationAction {
  kind: MigrationActionKind;
  label: string;
  release: string;
  reason: string;
  accountId?: string;
  accountName?: string;
  slotDir?: string;
  identityKey?: string | null;
  email?: string | null;
  sessionCount: number;
  pathMoves: Array<{ from: string; to: string }>;
}

export interface HarnessMigrationPlan {
  agent: AgentId;
  canonical: string | null;
  defaultBefore: string | null;
  inventory: InstallationInventory[];
  actions: MigrationAction[];
  counts: { installations: number; keep: number; slots: number; trash: number; deferred: number; skipped: number };
}

export interface AccountMigrationPlan {
  pendingManifest?: string;
  at: string;
  harnesses: HarnessMigrationPlan[];
  totals: { installations: number; keep: number; slots: number; trash: number; deferred: number; skipped: number };
}

type AccountMigrationManifestStatus = 'planned' | 'complete';

interface AccountMigrationManifest {
  schema: number;
  at: string;
  dryRun: boolean;
  status: AccountMigrationManifestStatus;
  plan: AccountMigrationPlan;
  harnesses: Record<string, {
    canonical: string | null;
    slots: Array<{ oldLabel: string; accountId: string; accountName: string; slotDir: string }>;
    trashed: Array<{ label: string; reason: string; trashPath: string }>;
    deferred: Array<{ label: string; reason: string }>;
  }>;
  map: Record<string, string>;
  moves?: Array<{ agent: AgentId; label: string; from: string; to: string; done: boolean }>;
}

interface AccountMigrateDeps {
  isActive?: (installation: { agent: AgentId; label: string }) => Promise<boolean>;
  now?: () => Date;
  afterRename?: () => Promise<void>;
}

function directoryIdentity(dir: string): string | null {
  try { const stat = fs.statSync(dir, { bigint: true }); return `${stat.dev}:${stat.ino}`; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}

const OPAQUE_LABEL = /^(?:latest|main|acct-[0-9a-f]+|\d+\.\d+.*)$/i;

function defaultIsActive(installation: { agent: AgentId; label: string }): Promise<boolean> {
  return isInstallationLikelyActive(installation);
}

function readInstallRecord(agent: AgentId, label: string): { release: string } {
  try {
    const rec = readInstallation(agent, label);
    if (rec) return { release: rec.releaseVersion };
    return { release: label };
  } catch {
    throw new Error(
      `Unreadable installation.json for ${agent}@${label}.`,
    );
  }
}

function emailLocalpart(email: string | null): string | null {
  if (!email) return null;
  const local = email.split('@')[0]?.trim();
  return local || null;
}

function isOpaqueInstallLabel(label: string): boolean {
  return OPAQUE_LABEL.test(label);
}

function uniqueAccountName(agent: AgentId, preferred: string, taken: Set<string>): string {
  const base = preferred.replace(/[^A-Za-z0-9@._+-]/g, '-').replace(/^[^A-Za-z0-9]+/, '') || 'account';
  if (!taken.has(`${agent}:${base.toLowerCase()}`)) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base}-${i}`;
    if (!taken.has(`${agent}:${candidate.toLowerCase()}`)) return candidate;
  }
  throw new Error(`Could not allocate a unique account name for ${agent} starting from '${preferred}'.`);
}

function invertHomes(agent: AgentId, meta: ReturnType<typeof readMeta>): Map<string, string> {
  const out = new Map<string, string>();
  const homes = meta.deviceAccounts?.homes ?? {};
  for (const [accountId, label] of Object.entries(homes)) {
    if (!label) continue;
    const row = listNativeAccounts(meta).find((a) => a.id === accountId);
    if (row && row.agent !== agent) continue;
    out.set(label, accountId);
  }
  return out;
}

function assertIdentityMatch(
  agent: AgentId,
  label: string,
  identityKey: string | null,
  row: NativeAccount,
): void {
  if (identityKey && row.identityKey !== identityKey) {
    throw new Error(
      `Identity mismatch for ${agent}@${label}: home does not match account row '${row.name}'.`,
    );
  }
}

async function inventoryHarness(
  agent: AgentId,
  deps: AccountMigrateDeps,
): Promise<InstallationInventory[]> {
  const dirs = listInstalledVersionDirs(agent);
  const meta = readMeta();
  const homesByLabel = invertHomes(agent, meta);
  const isActive = deps.isActive ?? defaultIsActive;
  const out: InstallationInventory[] = [];

  for (const { version: label, hasBinary } of dirs) {
    const rec = readInstallRecord(agent, label);
    const home = getVersionHomePath(agent, label);
    const info: AccountInfo = await getAccountInfo(agent, home);
    const presence = credentialPresence(agent, home);
    const launchable = isLaunchableSignedIn(info.signedIn, presence);
    const identityKey = nativeIdentityKey(info, nativeAccountCapability(agent));
    const accountIdFromHome = homesByLabel.get(label) ?? null;
    if (accountIdFromHome) {
      const row = listNativeAccounts(meta).find((a) => a.id === accountIdFromHome);
      if (row) assertIdentityMatch(agent, label, identityKey, row);
    }
    const matched = findNativeAccountByIdentity(meta, agent, info);
    out.push({
      agent,
      label,
      release: rec.release,
      dir: getVersionDir(agent, label),
      home,
      dirIdentity: directoryIdentity(getVersionDir(agent, label)),
      homeIdentity: directoryIdentity(home),
      hasBinary,
      isolated: isVersionIsolated(agent, label),
      launchable,
      signedIn: info.signedIn,
      hasCredential: presence.perVersion,
      identityKey,
      email: info.email,
      accountKey: info.accountKey,
      accountId: accountIdFromHome ?? matched?.id ?? null,
      sessionCount: countSessionsWithFilePrefix(home),
      busy: await isActive({ agent, label }),
    });
  }
  return out;
}

function newestLaunchable(items: InstallationInventory[]): InstallationInventory | null {
  const launchable = items.filter((i) => i.launchable && !i.isolated);
  if (launchable.length === 0) return null;
  return [...launchable].sort((a, b) => {
    const rel = compareVersions(a.release, b.release);
    if (rel !== 0) return rel;
    return compareVersions(a.label, b.label);
  }).at(-1) ?? null;
}

function chooseCanonical(
  items: InstallationInventory[],
  defaultLabel: string | null,
  trashLabels: Set<string>,
): InstallationInventory | null {
  const eligible = items.filter((i) => !i.isolated && !trashLabels.has(i.label));
  if (defaultLabel) {
    const def = eligible.find((i) => i.label === defaultLabel);
    if (def?.launchable) return def;
  }
  const newest = newestLaunchable(eligible);
  if (newest) return newest;
  const withBinary = eligible.filter((i) => i.hasBinary);
  if (withBinary.length === 0) return eligible[0] ?? null;
  return [...withBinary].sort((a, b) => compareVersions(a.release, b.release) || compareVersions(a.label, b.label)).at(-1) ?? null;
}

async function duplicateTrashLabels(items: InstallationInventory[]): Promise<Set<string>> {
  const slotish = items.filter((i) => i.hasCredential && i.identityKey && !i.isolated);
  if (slotish.length < 2) return new Set();
  const { planDuplicatePrune } = await import('../installations/duplicate-prune.js');
  const dups = planDuplicatePrune(slotish.map((i) => ({
    version: i.label,
    release: i.release,
    email: i.email,
    accountKey: i.accountKey,
    signedIn: i.signedIn,
    hasBinary: i.hasBinary,
  })));
  return new Set(dups.map((d) => d.version));
}

function plannedTrashPath(agent: AgentId, label: string): string {
  return path.join(getHistoryDir(), 'trash', 'versions', agent, label, '<stamp>');
}

function homeTrashDir(agent: AgentId, label: string): string {
  return path.join(getHistoryDir(), 'trash', 'homes', agent, label);
}

function plannedHomeTrashPath(agent: AgentId, label: string): string {
  return path.join(homeTrashDir(agent, label), '<stamp>');
}

function emptyDir(dir: string): boolean {
  if (!fs.existsSync(dir)) return true;
  try {
    return fs.readdirSync(dir).length === 0;
  } catch {
    return false;
  }
}

/**
 * True when this device already holds a populated slot directory for the
 * account. The daemon's auth-sync provisions durable worker slots on its own
 * (PHNX-3940), so by the time an operator runs `--apply` a worker commonly has
 * a slot for every account whose legacy per-version home is still on disk.
 * A regular file at the slot path is NOT a slot: the plan keeps routing such a
 * home to `slot` so the apply-time guard fails loud on the corruption.
 */
function provisionedSlotExists(agent: AgentId, accountId: string): boolean {
  const dest = slotDir(agent, accountId);
  try {
    return fs.statSync(dest).isDirectory() && fs.readdirSync(dest).length > 0;
  } catch {
    return false;
  }
}

function takenNames(meta: ReturnType<typeof readMeta>): Set<string> {
  const taken = new Set<string>();
  for (const row of listNativeAccounts(meta)) {
    taken.add(`${row.agent}:${row.name.toLowerCase()}`);
  }
  return taken;
}

function resolveOrRegisterAccount(
  item: InstallationInventory,
  taken: Set<string>,
): NativeAccount {
  const meta = readMeta();
  if (item.accountId) {
    const row = listNativeAccounts(meta).find((a) => a.id === item.accountId);
    if (!row) throw new Error(`${item.agent}@${item.label} points at an unknown account row.`);
    assertIdentityMatch(item.agent, item.label, item.identityKey, row);
    return row;
  }
  if (!item.identityKey) {
    throw new Error(`${item.agent}@${item.label} has a credential but no inspectable identity.`);
  }
  const existing = listNativeAccounts(meta).find((a) => a.agent === item.agent && a.identityKey === item.identityKey);
  if (existing) return existing;

  const preferred = (!isOpaqueInstallLabel(item.label) ? item.label : null)
    ?? emailLocalpart(item.email)
    ?? 'account';
  const name = uniqueAccountName(item.agent, preferred, taken);
  taken.add(`${item.agent}:${name.toLowerCase()}`);
  const cap = nativeAccountCapability(item.agent);
  const scope = cap.scope === 'device' ? 'device' : 'version';
  return addNativeAccount(name, item.agent, item.identityKey, item.email ?? undefined, scope);
}

async function planHarness(
  agent: AgentId,
  deps: AccountMigrateDeps,
): Promise<HarnessMigrationPlan> {
  const inventory = await inventoryHarness(agent, deps);
  const defaultBefore = getGlobalDefault(agent);
  const trashFromDups = await duplicateTrashLabels(inventory);
  const canonical = chooseCanonical(inventory, defaultBefore, trashFromDups);
  const actions: MigrationAction[] = [];

  for (const item of inventory) {
    if (item.isolated) {
      actions.push({
        kind: 'skip',
        label: item.label,
        release: item.release,
        reason: 'isolated copy — left untouched',
        sessionCount: item.sessionCount,
        pathMoves: [],
      });
      continue;
    }
    if (item.busy) {
      actions.push({
        kind: 'defer',
        label: item.label,
        release: item.release,
        reason: 'installation is busy (live process or launch lease)',
        identityKey: item.identityKey,
        email: item.email,
        sessionCount: item.sessionCount,
        pathMoves: [],
      });
      continue;
    }
    if (trashFromDups.has(item.label)) {
      actions.push({
        kind: 'trash',
        label: item.label,
        release: item.release,
        reason: 'duplicate identity — keeping the better home via planDuplicatePrune',
        identityKey: item.identityKey,
        email: item.email,
        sessionCount: item.sessionCount,
        pathMoves: [{ from: item.dir, to: plannedTrashPath(agent, item.label) }],
      });
      continue;
    }
    if (item.hasCredential && item.accountId && provisionedSlotExists(agent, item.accountId)) {
      if (canonical && item.label === canonical.label) {
        actions.push({
          kind: 'canonical',
          label: item.label,
          release: item.release,
          reason: 'canonical install (binary kept); account already holds a slot — stale home trashed, empty home recreated',
          accountId: item.accountId,
          identityKey: item.identityKey,
          email: item.email,
          sessionCount: item.sessionCount,
          pathMoves: [{ from: item.home, to: plannedHomeTrashPath(agent, item.label) }],
        });
        continue;
      }
      actions.push({
        kind: 'trash',
        label: item.label,
        release: item.release,
        reason: 'account already holds a provisioned slot on this device — stale home trashed',
        accountId: item.accountId,
        identityKey: item.identityKey,
        email: item.email,
        sessionCount: item.sessionCount,
        pathMoves: [{ from: item.dir, to: plannedTrashPath(agent, item.label) }],
      });
      continue;
    }
    if (item.hasCredential && item.identityKey) {
      const dest = item.accountId ? slotDir(agent, item.accountId) : slotDir(agent, '<new-account>');
      actions.push({
        kind: 'slot',
        label: item.label,
        release: item.release,
        reason: item.label === canonical?.label
          ? 'credential-bearing canonical home → slot (binary stays)'
          : 'credential-bearing home → slot; binary trashed',
        accountId: item.accountId ?? undefined,
        identityKey: item.identityKey,
        email: item.email,
        slotDir: dest,
        sessionCount: item.sessionCount,
        pathMoves: [
          { from: item.home, to: dest },
          ...(item.label === canonical?.label ? [] : [{ from: item.dir, to: plannedTrashPath(agent, item.label) }]),
        ],
      });
      continue;
    }
    if (canonical && item.label === canonical.label) {
      actions.push({
        kind: 'canonical',
        label: item.label,
        release: item.release,
        reason: 'canonical install (binary kept; no credential to move)',
        sessionCount: item.sessionCount,
        pathMoves: [],
      });
      continue;
    }
    actions.push({
      kind: 'trash',
      label: item.label,
      release: item.release,
      reason: item.hasBinary ? 'empty logged-out home' : 'home-only leftover (no binary)',
      sessionCount: item.sessionCount,
      pathMoves: [{ from: item.dir, to: plannedTrashPath(agent, item.label) }],
    });
  }

  const counts = {
    installations: inventory.length,
    keep: actions.filter((a) =>
      a.kind === 'canonical'
      || ((a.kind === 'slot' || a.kind === 'defer') && a.label === canonical?.label)
    ).length,
    slots: actions.filter((a) => a.kind === 'slot').length,
    trash: actions.filter((a) => a.kind === 'trash').length,
    deferred: actions.filter((a) => a.kind === 'defer').length,
    skipped: actions.filter((a) => a.kind === 'skip').length,
  };

  return { agent, canonical: canonical?.label ?? null, defaultBefore, inventory, actions, counts };
}

export async function planAccountMigration(
  agents: AgentId[] = [...ALL_AGENT_IDS],
  deps: AccountMigrateDeps = {},
): Promise<AccountMigrationPlan> {
  // Move rather than copy credential-bearing homes, defer running/leased homes,
  // and keep planning/upgrade probes free of migration side effects.
  const harnesses: HarnessMigrationPlan[] = [];
  for (const agent of agents) {
    const plan = await planHarness(agent, deps);
    if (plan.inventory.length === 0) continue;
    harnesses.push(plan);
  }
  const totals = harnesses.reduce(
    (acc, h) => ({
      installations: acc.installations + h.counts.installations,
      keep: acc.keep + h.counts.keep,
      slots: acc.slots + h.counts.slots,
      trash: acc.trash + h.counts.trash,
      deferred: acc.deferred + h.counts.deferred,
      skipped: acc.skipped + h.counts.skipped,
    }),
    { installations: 0, keep: 0, slots: 0, trash: 0, deferred: 0, skipped: 0 },
  );
  return { at: (deps.now ?? (() => new Date()))().toISOString(), harnesses, totals };
}

function canonicalBusy(h: HarnessMigrationPlan): boolean {
  return !!h.canonical && h.actions.some((a) => a.kind === 'defer' && a.label === h.canonical);
}

export function formatMigrationPlan(plan: AccountMigrationPlan): string {
  const lines: string[] = plan.pendingManifest ? [pendingMessage(plan.pendingManifest)] : [];
  if (plan.harnesses.length === 0 || plan.totals.installations === 0) {
    return [...lines, 'No per-account installations to fold.'].join('\n');
  }
  for (const h of plan.harnesses) {
    if (h.counts.installations === 0) continue;
    lines.push(
      `${h.agent}: ${h.counts.installations} installation${h.counts.installations === 1 ? '' : 's'}`
      + ` → ${h.counts.keep} install + ${h.counts.slots} slot${h.counts.slots === 1 ? '' : 's'}`
      + ` + ${h.counts.trash} trashed`
      + (h.counts.deferred ? ` + ${h.counts.deferred} deferred` : '')
      + (h.canonical ? ` (canonical ${h.agent}@${h.canonical}${canonicalBusy(h) ? ' busy' : ''})` : ''),
    );
    if (h.defaultBefore && h.defaultBefore !== h.canonical) {
      lines.push(`  default ${h.agent}@${h.defaultBefore} is not launchable → repoint to ${h.canonical ?? '(none)'}`);
    }
    for (const a of h.actions) {
      const who = a.email ? ` ${a.email}` : '';
      lines.push(`  ${a.kind.padEnd(9)} ${h.agent}@${a.label}${who}  ${a.reason}`);
    }
  }
  lines.push(
    `totals: ${plan.totals.installations} installations → ${plan.totals.keep} install + ${plan.totals.slots} slots + ${plan.totals.trash} trashed`
    + (plan.totals.deferred ? ` + ${plan.totals.deferred} deferred` : ''),
  );
  return lines.join('\n');
}

function rewriteBindings(
  agent: AgentId,
  labelToAccount: Map<string, string>,
  stillPresent: Set<string>,
): void {
  const meta = readMeta();
  const targets = new Set([
    ...Object.keys(meta.accounts?.bindings ?? {}),
    ...Object.keys(meta.deviceAccounts?.bindings ?? {}),
  ]);
  const prefix = `${agent}@`;
  for (const target of targets) {
    if (!target.startsWith(prefix)) continue;
    const label = target.slice(prefix.length);
    const accountId = labelToAccount.get(label);
    if (!accountId) {
      if (stillPresent.has(label)) continue;
      throw new Error(
        `Cannot rewrite binding '${target}': ${agent}@${label} was removed and has no kept account of the same identity.`,
      );
    }
    const row = listNativeAccounts(readMeta()).find((a) => a.id === accountId);
    if (!row) {
      throw new Error(`Cannot rewrite binding '${target}': its account row is missing.`);
    }
    bindAccount(row.id, target, agent);
  }
}

function clearHomes(accountIds: string[]): void {
  if (accountIds.length === 0) return;
  updateMeta((current) => {
    const homes = { ...current.deviceAccounts?.homes };
    for (const id of accountIds) delete homes[id];
    return { ...current, deviceAccounts: { ...current.deviceAccounts, homes } };
  });
}

function recordMovedSlot(agent: AgentId, account: NativeAccount, dest: string): void {
  const cap = nativeAccountCapability(agent);
  const slot: DeviceAccountSlot = {
    accountId: account.id,
    slotDir: dest,
    authMode: cap.scope === 'device' ? 'per-device' : 'native',
    verdict: 'unverified',
  };
  recordSlot(account.id, slot);
}

function persistManifest(manifestPath: string, manifest: AccountMigrationManifest): void {
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(
    manifestPath,
    `${JSON.stringify(manifest, null, 2)}\n`,
    { encoding: 'utf8', mode: 0o600 },
  );
}

function harnessManifest(
  manifest: AccountMigrationManifest,
  agent: AgentId,
  canonical: string | null,
): AccountMigrationManifest['harnesses'][string] {
  const existing = manifest.harnesses[agent];
  if (existing) return existing;
  const created = { canonical, slots: [], trashed: [], deferred: [] };
  manifest.harnesses[agent] = created;
  return created;
}

interface ApplyMigrationResult {
  plan: AccountMigrationPlan;
  manifest: AccountMigrationManifest;
  manifestPath: string;
  sessionsReindexed: number;
}

function pendingMigration(): { manifestPath: string; manifest: AccountMigrationManifest } | undefined {
  const dir = path.join(getHistoryDir(), 'accounts');
  if (!fs.existsSync(dir)) return;
  const pending = fs.readdirSync(dir).filter((name) => /^migration-.*\.json$/.test(name)).flatMap((name) => {
    const manifestPath = path.join(dir, name);
    let manifest: AccountMigrationManifest;
    try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); }
    catch { throw new Error(`Unreadable account migration manifest: ${manifestPath}`); }
    return manifest.status === 'planned' ? [{ manifestPath, manifest }] : [];
  });
  if (pending.length > 1) throw new Error(`Multiple unfinished account migrations in ${dir}; inspect their manifests before proceeding.`);
  const unfinished = pending[0];
  if (unfinished && !unfinished.manifest.moves) throw new Error(`Unfinished legacy migration ${unfinished.manifestPath} has no move journal. Restore its recorded paths before retrying.`);
  return unfinished;
}

function pendingMessage(manifestPath: string): string {
  return `Incomplete account conversion: ${manifestPath}\nResume with: agents doctor --fix accounts (preview with --dry-run; confirm with --yes).`;
}

export function pendingAccountMigrationMessage(): string | undefined {
  const pending = pendingMigration();
  return pending && pendingMessage(pending.manifestPath);
}

export async function previewAccountMigration(): Promise<AccountMigrationPlan> {
  const pending = pendingMigration();
  return pending ? { ...pending.manifest.plan, pendingManifest: pending.manifestPath } : planAccountMigration();
}

export async function applyAccountMigration(
  agents: AgentId[] = [...ALL_AGENT_IDS],
  deps: AccountMigrateDeps = {},
  confirmedPlan?: AccountMigrationPlan,
): Promise<ApplyMigrationResult> {
  const target = path.join(getHistoryDir(), 'accounts', 'migration-lock');
  ensureLockTarget(target, '', 0o700);
  try {
    return await withFileLockAsync(target, (heartbeat) => applyLockedAccountMigration(agents, deps, heartbeat, confirmedPlan), {
      staleMs: 10 * 60_000, acquireTimeoutMs: 0,
    });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Could not acquire lock')) {
      throw new Error(`Could not acquire lock ${target}.lock. A running conversion releases it when finished; after a killed process it clears on the next attempt 10 minutes after its last heartbeat. Retry agents doctor --fix accounts then.`);
    }
    throw error;
  }
}

async function applyLockedAccountMigration(
  agents: AgentId[], deps: AccountMigrateDeps, heartbeat: () => void, confirmedPlan?: AccountMigrationPlan,
): Promise<ApplyMigrationResult> {
  const pending = pendingMigration();
  const plan = pending?.manifest.plan ?? await planAccountMigration(agents, deps);
  if (confirmedPlan && JSON.stringify(plan.harnesses) !== JSON.stringify(confirmedPlan.harnesses)) {
    throw new Error('Account migration plan changed. Run agents doctor --fix accounts again to review it.');
  }
  const stamp = (deps.now ?? (() => new Date()))().toISOString();
  const manifestPath = pending?.manifestPath ?? path.join(getHistoryDir(), 'accounts', `migration-${stamp.replace(/[:.]/g, '-')}.json`);
  const manifest: AccountMigrationManifest = pending?.manifest ?? {
    schema: ACCOUNT_MIGRATION_SCHEMA, at: stamp, dryRun: false, status: 'planned', plan, harnesses: {}, map: {}, moves: [],
  };
  manifest.harnesses = {};
  manifest.map = {};
  persistManifest(manifestPath, manifest);

  async function validateSource(item: InstallationInventory, from: string, current: string): Promise<void> {
    const expected = from === item.home ? item.homeIdentity : item.dirIdentity;
    const changed = () => new Error(`${item.agent}@${item.label}: migration source changed since preview. Nothing more was moved; inspect ${manifestPath} before resuming.`);
    if (!expected || directoryIdentity(current) !== expected) throw changed();
    const homeMove = manifest.moves!.find((entry) => entry.from === item.home);
    const currentHome = from === item.home ? current
      : homeMove && (homeMove.done || !fs.existsSync(homeMove.from)) ? homeMove.to : path.join(current, 'home');
    if (directoryIdentity(currentHome) !== item.homeIdentity) throw changed();
    const identity = nativeIdentityKey(await getAccountInfo(item.agent, currentHome), nativeAccountCapability(item.agent));
    if (identity !== item.identityKey) throw changed();
  }

  async function move(item: InstallationInventory, from: string, destination: string): Promise<string> {
    let step = manifest.moves!.find((entry) => entry.from === from);
    if (!step) {
      step = { agent: item.agent, label: item.label, from, to: destination, done: false };
      manifest.moves!.push(step);
      persistManifest(manifestPath, manifest);
    }
    if (step.done) {
      if (!fs.existsSync(step.to)) throw new Error(`Migration destination is missing: ${step.to}. Inspect ${manifestPath}.`);
      await validateSource(item, from, step.to);
      return step.to;
    }
    if (!fs.existsSync(step.from)) {
      if (!fs.existsSync(step.to)) throw new Error(`Both migration paths are missing. Inspect ${manifestPath}.`);
      await validateSource(item, from, step.to);
    } else {
      if (fs.existsSync(step.to) && !emptyDir(step.to)) throw new Error(`Slot already exists or migration destination is occupied: ${step.to}`);
      await validateSource(item, from, step.from);
      if (await (deps.isActive ?? defaultIsActive)(item)) {
        throw new Error(`${item.agent}@${item.label} is in use. Nothing more was moved; run agents doctor --fix accounts after it stops to resume ${manifestPath}.`);
      }
      heartbeat();
      if (fs.existsSync(step.to)) fs.rmdirSync(step.to);
      fs.mkdirSync(path.dirname(step.to), { recursive: true, mode: 0o700 });
      fs.renameSync(step.from, step.to);
      await deps.afterRename?.();
    }
    step.done = true;
    persistManifest(manifestPath, manifest);
    return step.to;
  }
  const trashDestination = (item: InstallationInventory) => path.join(getHistoryDir(), 'trash', 'versions', item.agent, item.label, manifest.at.replace(/[:.]/g, '-'));

  const remaps: Array<{ from: string; to: string }> = [];
  const taken = takenNames(readMeta());

  for (const h of plan.harnesses) {
    const entry = harnessManifest(manifest, h.agent, h.canonical);
    const labelToAccount = new Map<string, string>();
    const identityToAccount = new Map<string, string>();
    const movedAccountIds: string[] = [];
    const stillPresent = new Set(h.inventory.map((i) => i.label));

    const byLabel = new Map(h.inventory.map((i) => [i.label, i]));
    const slotActions = h.actions.filter((a) => a.kind === 'slot');
    const trashActions = h.actions.filter((a) => a.kind === 'trash');

    for (const action of h.actions.filter((a) => a.kind === 'defer')) {
      entry.deferred.push({ label: action.label, reason: action.reason });
    }
    persistManifest(manifestPath, manifest);

    for (const action of slotActions) {
      const item = byLabel.get(action.label);
      if (!item) throw new Error(`Plan named ${h.agent}@${action.label} but inventory has no such install.`);
      const account = resolveOrRegisterAccount(item, taken);
      const dest = await move(item, item.home, slotDir(h.agent, account.id));
      recordMovedSlot(h.agent, account, dest);
      remaps.push({ from: item.home, to: dest });
      labelToAccount.set(item.label, account.id);
      if (item.identityKey) identityToAccount.set(item.identityKey, account.id);
      movedAccountIds.push(account.id);
      entry.slots.push({ oldLabel: item.label, accountId: account.id, accountName: account.name, slotDir: dest });
      manifest.map[`${h.agent}@${item.label}`] = dest;
      persistManifest(manifestPath, manifest);

      if (item.label === h.canonical) {
        fs.mkdirSync(item.home, { recursive: true, mode: 0o700 });
      } else {
        const trashPath = await move(item, item.dir, trashDestination(item));
        removeVersionedAlias(h.agent, item.label);
        remaps.push({ from: item.dir, to: trashPath });
        stillPresent.delete(item.label);
        entry.trashed.push({ label: item.label, reason: 'binary leftover after home moved to slot', trashPath });
        manifest.map[`${h.agent}@${item.label}#binary`] = trashPath;
        persistManifest(manifestPath, manifest);
      }
    }

    for (const item of h.inventory) {
      if (!item.identityKey) continue;
      const kept = identityToAccount.get(item.identityKey);
      if (kept) labelToAccount.set(item.label, kept);
    }

    for (const action of h.actions.filter((a) => a.kind === 'canonical' && a.accountId)) {
      const item = byLabel.get(action.label);
      if (!item) throw new Error(`Plan named ${h.agent}@${action.label} but inventory has no such install.`);
      const trashPath = await move(item, item.home, path.join(homeTrashDir(h.agent, item.label), manifest.at.replace(/[:.]/g, '-')));
      fs.mkdirSync(item.home, { recursive: true, mode: 0o700 });
      remaps.push({ from: item.home, to: trashPath });
      labelToAccount.set(item.label, action.accountId!);
      movedAccountIds.push(action.accountId!);
      entry.trashed.push({ label: item.label, reason: 'stale canonical home — account already holds a provisioned slot', trashPath });
      manifest.map[`${h.agent}@${item.label}#home`] = trashPath;
      persistManifest(manifestPath, manifest);
    }

    for (const action of trashActions) {
      const item = byLabel.get(action.label);
      if (!item) throw new Error(`Plan named ${h.agent}@${action.label} but inventory has no such install.`);
      const trashPath = await move(item, item.dir, trashDestination(item));
      removeVersionedAlias(h.agent, item.label);
      remaps.push({ from: item.dir, to: trashPath });
      stillPresent.delete(item.label);
      if (action.accountId) {
        labelToAccount.set(item.label, action.accountId);
        movedAccountIds.push(action.accountId);
      }
      entry.trashed.push({ label: item.label, reason: action.reason, trashPath });
      manifest.map[`${h.agent}@${item.label}`] = trashPath;
      persistManifest(manifestPath, manifest);
    }

    if (h.canonical) setGlobalDefault(h.agent, h.canonical);
    rewriteBindings(h.agent, labelToAccount, stillPresent);
    clearHomes(movedAccountIds);
    invalidateInstalledVersionsCache(h.agent);
  }

  for (const h of plan.harnesses) {
    const configPath = getAgentConfigPath(h.agent);
    if (!fs.existsSync(path.dirname(configPath))) continue;
    let target: string;
    try {
      if (!fs.lstatSync(configPath).isSymbolicLink()) continue;
      target = path.resolve(path.dirname(configPath), fs.readlinkSync(configPath));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    const configRelative = path.relative(os.homedir(), AGENTS[h.agent].configDir);
    const item = h.inventory.find((entry) => path.join(entry.home, configRelative) === target);
    if (!item) continue;
    const move = remaps.find(({ from }) => item.home === from || item.home.startsWith(from + path.sep));
    if (!move) continue;
    const accountId = h.actions.find((action) => action.label === item.label)?.accountId;
    const home = accountId && provisionedSlotExists(h.agent, accountId)
      ? slotDir(h.agent, accountId)
      : path.join(move.to, path.relative(move.from, item.home));
    const result = repointAdoptedConfigToHome(h.agent, home);
    if (!result.success) throw new Error(result.error);
  }
  const sessionsReindexed = reindexMovedSessionPaths(remaps);
  manifest.status = 'complete';
  persistManifest(manifestPath, manifest);

  return { plan, manifest, manifestPath, sessionsReindexed };
}

export async function reportAccountSlotMigrationOnUpgrade(): Promise<void> {
  const pending = pendingAccountMigrationMessage();
  if (pending) { process.stderr.write(pending + '\n'); return; }
  const plan = await planAccountMigration();
  const work = plan.totals.slots + plan.totals.trash + plan.totals.deferred;
  if (work === 0) return;
  const summary = formatMigrationPlan(plan);
  process.stderr.write(
    `[agents] Account model v2: ${plan.totals.installations} leftover per-account installation(s) can fold into slots.\n`
    + `${summary}\n`
    + `Dry-run (this upgrade does not move anything). Apply with: agents doctor --fix accounts\n`,
  );
}

export function rekeyAntigravitySlotIdentities(): number {
  const meta = readMeta();
  const slots = readSlots(meta);
  const configRel = path.relative(os.homedir(), AGENTS.antigravity.configDir);
  const rows = listNativeAccounts(meta).filter((row) => row.agent === 'antigravity');
  const claimed = new Set(rows.map((row) => row.identityKey));
  const rekeys = new Map<string, string>();
  for (const row of rows) {
    const slot = slots[row.id];
    if (!slot || !fs.existsSync(slot.slotDir)) continue;
    const live = readAuthAccountIdentity('antigravity', path.join(slot.slotDir, configRel));
    if (!live || claimed.has(live)) continue;
    claimed.add(live);
    rekeys.set(row.id, live);
  }
  if (rekeys.size === 0) return 0;
  updateMeta((current) => {
    const native = { ...current.deviceAccounts?.native };
    for (const [id, key] of rekeys) if (native[id]) native[id] = { ...native[id]!, identityKey: key };
    return { ...current, deviceAccounts: { ...current.deviceAccounts, native } };
  });
  return rekeys.size;
}
