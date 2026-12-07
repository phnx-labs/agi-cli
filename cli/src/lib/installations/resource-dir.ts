import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AgentId } from '../types.js';
import { AGENTS, agentConfigDirName, agentResourceDirName } from '../agents.js';

const LEGACY_RESOURCE_ENTRIES = ['AGENTS.md', 'commands', 'skills', path.join('plugins', 'marketplaces'), path.join('plugins', 'known_marketplaces.json')];
const LEGACY_SETTINGS_KEYS = ['hooks', 'enabledPlugins', 'extraKnownMarketplaces'];

function realHome(): string {
  return process.env.AGENTS_REAL_HOME || os.homedir();
}

function moveMissingEntries(from: string, to: string): void {
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dest = path.join(to, entry.name);
    if (!fs.existsSync(dest)) {
      fs.renameSync(src, dest);
    } else if (entry.isDirectory() && fs.statSync(dest).isDirectory()) {
      moveMissingEntries(src, dest);
    }
  }
}

function removeLegacyResources(agent: AgentId, home: string): void {
  const configDir = path.join(home, agentConfigDirName(agent));
  for (const rel of LEGACY_RESOURCE_ENTRIES) {
    fs.rmSync(path.join(configDir, rel), { recursive: true, force: true });
  }
  const settingsPath = path.join(configDir, 'settings.json');
  let settings: Record<string, unknown>;
  try {
    settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
  } catch {
    return;
  }
  if (!LEGACY_SETTINGS_KEYS.some((key) => key in settings)) return;
  for (const key of LEGACY_SETTINGS_KEYS) delete settings[key];
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 });
}

/**
 * A harness whose resourceDir is machine-wide (agy reads only the real
 * ~/.gemini/config) gets that directory linked into every managed home, so
 * the per-home writers land where the harness actually reads. Anything an
 * older agents-cli wrote into configDir instead is removed.
 */
export function ensureSharedResourceDir(agent: AgentId, home: string): void {
  if (!AGENTS[agent].resourceDir) return;
  const rel = agentResourceDirName(agent);
  const shared = path.join(realHome(), rel);
  const local = path.join(home, rel);
  if (path.resolve(local) === path.resolve(shared)) return;

  fs.mkdirSync(shared, { recursive: true });
  // A home whose .gemini already resolves into the real one reaches the shared dir as is;
  // treating it as a stale copy would delete the real config.
  if (fs.existsSync(local) && fs.realpathSync(local) === fs.realpathSync(shared)) {
    if (!fs.lstatSync(local).isSymbolicLink()) return;
  }
  let stat: fs.Stats | null = null;
  try {
    stat = fs.lstatSync(local);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  if (stat?.isSymbolicLink()) {
    if (path.resolve(path.dirname(local), fs.readlinkSync(local)) === path.resolve(shared)) {
      removeLegacyResources(agent, home);
      return;
    }
    fs.unlinkSync(local);
  } else if (stat?.isDirectory()) {
    moveMissingEntries(local, shared);
    fs.rmSync(local, { recursive: true, force: true });
  } else if (stat) {
    fs.unlinkSync(local);
  }

  fs.mkdirSync(path.dirname(local), { recursive: true });
  fs.symlinkSync(shared, local, process.platform === 'win32' ? 'junction' : undefined);
  removeLegacyResources(agent, home);
}
