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

  const plain = stripAnsi(stdout);
  const models: ModelInfo[] = [];
  const seen = new Set<string>();

  for (const raw of plain.split('\n')) {
    const name = raw.trim();
    if (!name) continue;
    if (!/^[A-Za-z0-9].*\([^)]+\)\s*$/.test(name)) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    models.push({
      id: name,
      displayName: name,
      isDefault: models.length === 0,
    });
  }

  return { models, aliases: {} };
}
