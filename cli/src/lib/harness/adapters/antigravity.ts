import { execFileSync } from 'child_process';
import type { HarnessAdapter } from '../adapter.js';
import { emptyCatalog, locateNodeBinOrPath, stripAnsi, type ExtractedCatalog, type ModelInfo } from '../models.js';

export const antigravityAdapter: HarnessAdapter = {
  id: 'antigravity',

  models: {
    catalog: {
      locate: ({ versionDir }) => locateNodeBinOrPath(versionDir, 'agy', true),
      extract: (src) => extractAntigravityCatalog(src.path),
    },
    reasoningFlags: (level) => (level === 'auto' ? [] : ['--effort', level]),
  },
};

function extractAntigravityCatalog(binaryPath: string): ExtractedCatalog {
  let stdout: string;
  try {
    stdout = execFileSync(binaryPath, ['models'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 15_000,
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch {
    return emptyCatalog();
  }

  return { models: parseAntigravityModels(stdout), aliases: {} };
}

// `agy models` prints `<id>\t<display name>` per line; older releases printed the display name alone.
export function parseAntigravityModels(stdout: string): ModelInfo[] {
  const models: ModelInfo[] = [];
  const seen = new Set<string>();

  for (const raw of stripAnsi(stdout).split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const tab = line.indexOf('\t');
    const id = (tab === -1 ? line : line.slice(0, tab)).trim();
    const displayName = (tab === -1 ? line : line.slice(tab + 1)).trim() || id;
    if (tab === -1 && !/^[A-Za-z0-9].*\([^)]+\)\s*$/.test(line)) continue;
    if (!/^[A-Za-z0-9]/.test(id) || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, displayName, isDefault: models.length === 0 });
  }

  return models;
}
