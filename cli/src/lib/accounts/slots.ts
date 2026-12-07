import * as fs from 'node:fs';
import { ensureSharedResourceDir } from '../installations/resource-dir.js';
import * as path from 'node:path';
import { AGENTS, agentConfigDirName, agentResourceDirName } from '../agents.js';
import { createLink } from '../platform/links.js';
import { harnessAuth, harnessWorkerIsPerDevice } from '../harness-auth-capabilities.js';
import { installSessionTrackerHookSync } from '../hooks/install.js';
import { getGlobalDefault, getVersionHomePath, listInstalledVersions } from '../installations/store.js';
import { carryForwardSettings } from '../settings-manifest.js';
import { getHistoryDir, readMeta, updateMeta } from '../state.js';
import { ALL_RESOURCE_KINDS, getDetector, getWriter, kindToCapability } from '../staleness/registry.js';
import { supports } from '../capabilities.js';
import type { AccountAuthMode, AgentId, DeviceAccountSlot, Meta } from '../types.js';
import { isAgentId } from '../types.js';

export type { DeviceAccountSlot };

const AUTH_MODES: readonly AccountAuthMode[] = ['native', 'durable', 'per-device'];

export function slotDir(harness: AgentId, accountId: string): string {

  if (!isAgentId(harness)) throw new Error(`Unknown harness '${harness}' for a slot dir.`);
  if (!accountId || /[\\/]|\.\./.test(accountId)) {
    throw new Error(`Invalid account id '${accountId}' for a slot dir.`);
  }
  return path.join(getHistoryDir(), 'accounts', harness, accountId);
}

export function readSlots(meta: Pick<Meta, 'deviceAccounts'>): Record<string, DeviceAccountSlot> {
  return { ...(meta.deviceAccounts?.slots ?? {}) };
}

export function dropSlots(accountIds: readonly string[]): void {
  if (accountIds.length === 0) return;
  updateMeta((current) => {
    const slots = { ...current.deviceAccounts?.slots };
    for (const id of accountIds) delete slots[id];
    return { ...current, deviceAccounts: { ...current.deviceAccounts, slots } };
  });
}

export function recordSlot(accountId: string, slot: DeviceAccountSlot): void {
  if (slot.accountId !== accountId) {
    throw new Error(`recordSlot accountId mismatch: key '${accountId}' vs slot.accountId '${slot.accountId}'.`);
  }
  if (!AUTH_MODES.includes(slot.authMode)) {
    throw new Error(`recordSlot: unknown authMode '${slot.authMode}'.`);
  }
  updateMeta((current) => ({
    ...current,
    deviceAccounts: {
      ...current.deviceAccounts,
      slots: { ...current.deviceAccounts?.slots, [accountId]: slot },
    },
  }));
}

function defaultAuthMode(harness: AgentId): AccountAuthMode {
  return harnessWorkerIsPerDevice(harness) ? 'per-device' : 'native';
}

function sourceVersion(harness: AgentId): string | null {
  return getGlobalDefault(harness) ?? listInstalledVersions(harness)[0] ?? null;
}

const PROJECTION_RECORD = '.agents-slot-projection.json';

function readProjectionRecord(slotHome: string): Partial<Record<string, string[]>> | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(slotHome, PROJECTION_RECORD), 'utf-8'));
  } catch {
    return null;
  }
}

function projectResources(harness: AgentId, version: string, destHome: string, fromHome: string): void {
  const cwd = process.cwd();
  ensureSharedResourceDir(harness, destHome);
  const record: Partial<Record<string, string[]>> = {};
  for (const kind of ALL_RESOURCE_KINDS) {
    if (!supports(harness, kindToCapability(kind), version).ok) continue;
    const writer = getWriter(kind, harness);
    if (!writer) continue;
    if (kind === 'rules') {
      const cap = AGENTS[harness].capabilities.rules;
      if (typeof cap !== 'object') continue;
      const srcFile = path.join(fromHome, agentResourceDirName(harness), cap.file);
      if (!fs.existsSync(srcFile)) {
        writer.write({ version, versionHome: destHome, selection: { preset: 'default' }, cwd });
        continue;
      }
      const destFile = path.join(destHome, agentResourceDirName(harness), cap.file);
      fs.mkdirSync(path.dirname(destFile), { recursive: true });
      if (fs.realpathSync(path.dirname(destFile)) === fs.realpathSync(path.dirname(srcFile))) continue;
      try {
        const st = fs.lstatSync(destFile);
        if (st.isSymbolicLink() || st.isFile()) fs.unlinkSync(destFile);
      } catch {  }
      try {
        createLink(srcFile, destFile);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') { continue; }
        throw err;
      }
      continue;
    }
    const names = getDetector(kind, harness)?.list({ version, versionHome: fromHome, cwd }) ?? [];
    if (names.length === 0) continue;
    record[kind] = writer.write({ version, versionHome: destHome, selection: names, cwd }).synced;
  }
  fs.writeFileSync(path.join(destHome, PROJECTION_RECORD), JSON.stringify(record, null, 2) + '\n', 'utf-8');
  if (supports(harness, 'hooks', version).ok) {
    const tracker = installSessionTrackerHookSync(harness, version, destHome);
    if (!tracker.installed && tracker.error) {
      console.warn(`agents: SessionStart hook not installed for ${harness} account home ${destHome}: ${tracker.error}`);
    }
  }
}

export interface SlotProjection {
  accountId: string;
  name: string;
  slotDir: string;
  from: string;
  pruned: string[];
}

function pruneSlotResources(harness: AgentId, version: string, slotHome: string, fromHome: string): string[] {
  const cwd = process.cwd();
  const pruned: string[] = [];
  const projected = readProjectionRecord(slotHome);
  if (!projected) return pruned;
  for (const kind of ALL_RESOURCE_KINDS) {
    if (!supports(harness, kindToCapability(kind), version).ok) continue;
    const writer = getWriter(kind, harness);
    const detector = getDetector(kind, harness);
    if (!writer?.remove || !detector) continue;
    const source = new Set(detector.list({ version, versionHome: fromHome, cwd }));
    for (const name of detector.list({ version, versionHome: slotHome, cwd })) {
      if (source.has(name) || !projected[kind]?.includes(name)) continue;
      if (writer.remove({ version, versionHome: slotHome, name, cwd }).removed) pruned.push(`${kind}/${name}`);
    }
  }
  return pruned;
}

export function projectAccountSlots(harness: AgentId): SlotProjection[] {
  const version = sourceVersion(harness);
  if (!version) return [];
  const fromHome = getVersionHomePath(harness, version);
  if (!fs.existsSync(fromHome)) return [];
  const meta = readMeta();
  const slots = readSlots(meta);
  const native = { ...meta.accounts?.native, ...meta.deviceAccounts?.native };
  const projected: SlotProjection[] = [];
  for (const account of Object.values(native)) {
    if (account.agent !== harness) continue;
    const dir = slots[account.id]?.slotDir ?? slotDir(harness, account.id);
    if (!fs.existsSync(path.join(dir, agentConfigDirName(harness)))) continue;
    carryForwardSettings(harness, fromHome, dir);
    const pruned = pruneSlotResources(harness, version, dir, fromHome);
    projectResources(harness, version, dir, fromHome);
    projected.push({ accountId: account.id, name: account.name, slotDir: dir, from: version, pruned });
  }
  return projected;
}

export function ensureSlot(harness: AgentId, accountId: string): DeviceAccountSlot {

  harnessAuth(harness);
  const dir = slotDir(harness, accountId);
  fs.mkdirSync(path.join(dir, agentConfigDirName(harness)), { recursive: true });

  const version = sourceVersion(harness);
  if (version) {
    const fromHome = getVersionHomePath(harness, version);
    if (fs.existsSync(fromHome)) {
      carryForwardSettings(harness, fromHome, dir);
      projectResources(harness, version, dir, fromHome);
    }
  }

  return {
    accountId,
    slotDir: dir,
    authMode: defaultAuthMode(harness),
    verdict: 'unconfigured',
  };
}
