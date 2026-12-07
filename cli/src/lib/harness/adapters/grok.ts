import * as path from 'path';
import type { HarnessAdapter } from '../adapter.js';
import { stripForeignConfigDir, slotAwareConfigEnvBash } from '../adapter.js';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import { getBinaryPath, getVersionHomePath } from '../../installations/versions.js';
import { capEffortAtHigh, emptyCatalog, stripAnsi, type ExtractedCatalog, type ModelInfo, type ModelSource } from '../models.js';

export const grokAdapter: HarnessAdapter = {
  id: 'grok',

  applyExecConfigEnv(result, ctx) {
    if (ctx.versionHome) {
      result.GROK_HOME = path.join(ctx.versionHome, '.grok');
    }
    stripForeignConfigDir(result, ['GROK_HOME']);
  },

  shimConfigEnvBash() {
    return `
# Grok Build uses GROK_HOME to isolate its entire configuration tree
# (skills, hooks, plugins, agents, memory, sessions, config.toml, MCP, etc.).
# This gives agents-cli full versioned isolation + resource sync for grok.
# An account-slot launch has already chosen the home (AGENTS_EXEC_HOME); the pin
# yields to it — see slotAwareConfigEnvBash.
${slotAwareConfigEnvBash([{ env: 'GROK_HOME', rel: '.grok' }], '$VERSION_DIR/home')}
`;
  },


  models: {
    catalog: {
      locate: ({ version }) => locateGrokBinary(version),
      extract: (src) => extractGrokCatalog(src.path),
    },
    reasoningFlags: (level) => (level === 'auto' ? [] : ['--reasoning-effort', capEffortAtHigh(level)]),
  },
};

function isUsableGrokBinary(filePath: string): boolean {
  try {
    const st = fs.statSync(filePath);
    return st.isFile() && st.size > 1024 * 1024;
  } catch {
    return false;
  }
}

function locateGrokBinary(version: string): ModelSource | null {
  const preferred = getBinaryPath('grok', version);
  if (isUsableGrokBinary(preferred)) return { path: preferred, kind: 'cli' };
  const downloads = path.join(getVersionHomePath('grok', version), '.grok', 'downloads');
  try {
    const candidates = fs
      .readdirSync(downloads)
      .filter((e) => e.startsWith('grok-'))
      .map((e) => path.join(downloads, e))
      .filter(isUsableGrokBinary)
      .sort((a, b) => {
        try {
          return fs.statSync(b).size - fs.statSync(a).size;
        } catch {
          return 0;
        }
      });
    if (candidates[0]) return { path: candidates[0], kind: 'cli' };
  } catch {
  }
  return null;
}

export function parseGrokModelsStdout(stdout: string): ExtractedCatalog {
  const plain = stripAnsi(stdout);

  let defaultId: string | null = null;
  const defaultLine = plain.match(/Default model:\s*(\S+)/i);
  if (defaultLine) defaultId = defaultLine[1];

  const models: ModelInfo[] = [];
  const seen = new Set<string>();

  for (const raw of plain.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(/^\*?\s*([A-Za-z0-9][A-Za-z0-9._-]*)(?:\s+\(([^)]*)\))?\s*$/);
    if (!m) continue;
    const id = m[1];
    if (!/^grok[-_]/i.test(id) && id !== defaultId) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    const flags = (m[2] ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    models.push({
      id,
      isDefault: (defaultId != null && id === defaultId) || flags.includes('default'),
    });
  }

  if (defaultId && !seen.has(defaultId)) {
    models.unshift({ id: defaultId, isDefault: true });
  }

  if (defaultId) {
    for (const model of models) model.isDefault = model.id === defaultId;
  } else if (models.length > 0 && !models.some((model) => model.isDefault)) {
    models[0].isDefault = true;
  }

  return { models, aliases: {} };
}

function extractGrokCatalog(binaryPath: string): ExtractedCatalog {
  const env = { ...process.env };
  const downloadsDir = path.dirname(binaryPath);
  if (path.basename(downloadsDir) === 'downloads') {
    env.GROK_HOME = path.dirname(downloadsDir);
  }

  let stdout: string;
  try {
    stdout = execFileSync(binaryPath, ['models'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 15_000,
      maxBuffer: 8 * 1024 * 1024,
      env,
    });
  } catch {
    return emptyCatalog();
  }

  return parseGrokModelsStdout(stdout);
}
