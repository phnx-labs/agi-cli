import type { ChalkInstance } from 'chalk';
import { appendConfigValue, listConfiguredDeviceRoles, setConfigValue, unsetConfigValue, type ConfigKeySpec } from './device-config.js';
import { getDevice, loadDevices } from './devices/registry.js';
import { listWorkerDevices } from './devices/pool.js';

export const parseConfigValueInput = (spec: ConfigKeySpec, raw: string): unknown => {
  switch (spec.type) {
    case 'int': {
      const n = Number(raw);
      if (!Number.isInteger(n)) throw new Error(`Config key '${spec.name}' expects an integer, got '${raw}'.`);
      return n;
    }
    case 'bool': {
      if (raw === 'on' || raw === 'true') return true;
      if (raw === 'off' || raw === 'false') return false;
      throw new Error(`Config key '${spec.name}' expects on/off (or true/false), got '${raw}'.`);
    }
    default:
      return raw;
  }
};

const writeInput = (spec: ConfigKeySpec, raw: string, target: { fleet?: boolean; device?: string }) => {
  if (spec.type === 'string-list') return appendConfigValue(spec.name, raw, target);
  const value = parseConfigValueInput(spec, raw);
  setConfigValue(spec.name, value, target);
  return value;
};

async function reportRolePool(chalk: ChalkInstance, print: (line: string) => void) {
  const roles = listConfiguredDeviceRoles(Object.keys(await loadDevices()));
  const workers = listWorkerDevices({ roles });
  if (workers.length > 0) {
    print(chalk.gray(`\`--device auto\` now picks only from: ${workers.join(', ')}`));
  } else {
    print(chalk.gray('No device is marked worker, so `--device auto` still considers every online device.'));
  }
  print(chalk.gray('Sync it to the fleet with `agents repos push`.'));
}

export async function writeDeviceInput(
  spec: ConfigKeySpec, device: string | null, raw: string | undefined,
  json: boolean, chalk: ChalkInstance, print?: (line: string) => void,
) {
  const fleet = device === null;
  if (fleet && spec.scope === 'user') {
    throw new Error(`Config key '${spec.name}' is user-scope (already fleet-wide) — --fleet does not apply.`);
  }
  if (!fleet && spec.scope === 'device' && !await getDevice(device)) {
    throw new Error(`Unknown device '${device}'. See 'agents devices list'.`);
  }
  const target = fleet ? { fleet: true } : { device };
  const key = spec.name;
  const unset = raw === undefined;
  if (unset) unsetConfigValue(key, target);
  const value = unset ? null : writeInput(spec, raw, target);
  if (!print) return;
  if (json) {
    const source = unset ? 'default' : fleet ? 'fleet' : 'device';
    print(JSON.stringify({ ...target, key, value, source }, null, 2));
    return;
  }
  const change = unset ? `Unset ${key}` : `Set ${key} = ${JSON.stringify(value)}`;
  const suffix = fleet
    ? unset ? ' in the fleet defaults.' : ' as the fleet-wide default.'
    : unset ? ` on '${device}' — falls back to the fleet default / built-in behavior.` : ` on '${device}'.`;
  print(chalk.green(change) + chalk.gray(suffix));
  if (!fleet && key === 'role') await reportRolePool(chalk, print);
}
