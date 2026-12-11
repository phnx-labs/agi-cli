import * as path from 'path';
import type { HarnessAdapter } from '../adapter.js';
import { stripForeignConfigDir, slotAwareConfigEnvBash } from '../adapter.js';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import { resolveOpenCodeXdgPath } from '../../agents.js';
import { compareVersions } from '../../agent-spec/primitives.js';
import { installedReleaseFor } from '../../installations/store.js';
import { emptyCatalog, locateNodeBinOrPath, type ExtractedCatalog, type ModelInfo } from '../models.js';

// home so two accounts in one install never share a credential (PHNX-3940 T5).
export const opencodeAdapter: HarnessAdapter = {
  id: 'opencode',

  applyExecConfigEnv(result, ctx) {
    if (ctx.versionHome) {
      result.OPENCODE_CONFIG_DIR = path.join(ctx.versionHome, '.config', 'opencode');
      result.XDG_DATA_HOME = path.join(ctx.versionHome, '.local', 'share');
    }
    stripForeignConfigDir(result, ['OPENCODE_CONFIG_DIR', 'XDG_DATA_HOME']);
    if (ctx.interactive && isOpenCode2(ctx.version)) {
      // The 2.x TUI rejects --agent and --model; inline config content sets both.
      const config = parseConfigContent(result.OPENCODE_CONFIG_CONTENT);
      if (ctx.mode) config.default_agent = ctx.mode === 'plan' ? 'plan' : 'build';
      const model = ctx.resolveModel();
      if (model) config.model = model;
      if (Object.keys(config).length > 0) result.OPENCODE_CONFIG_CONTENT = JSON.stringify(config);
    }
  },

  // 2.x otherwise attaches to one background service per machine on a fixed port, started
  // with whichever HOME, data dir, credentials and plugins launched it first. A private
  // server per run keeps each version home and account slot isolated and dies with the run.
  execPreModeArgs(ctx) {
    return isOpenCode2(ctx.version) ? ['--standalone'] : undefined;
  },

  execModeArgs(ctx) {
    return ctx.interactive && isOpenCode2(ctx.version) ? [] : undefined;
  },

  execModelInEnv(ctx) {
    return ctx.interactive && isOpenCode2(ctx.version);
  },

  shimConfigEnvBash() {
    return `
# OpenCode reads plugins, agents, commands, and other config-directory
# resources from OPENCODE_CONFIG_DIR. Point it at the versioned global config
# tree where agents-cli syncs OpenCode resources.
# An account-slot launch has already chosen the home (AGENTS_EXEC_HOME); the pin
# yields to it — see slotAwareConfigEnvBash.
${slotAwareConfigEnvBash([{ env: 'OPENCODE_CONFIG_DIR', rel: '.config/opencode' }], '$VERSION_DIR/home')}
`;
  },

  models: {
    catalog: {
      locate: ({ versionDir }) => locateNodeBinOrPath(versionDir, 'opencode', false),
      extract: (src) => extractOpenCodeCatalog(src.path),
    },
    nativeConfig: {
      paths: (home) => [
        path.join(home, '.config', 'opencode', 'opencode.jsonc'),
        path.join(home, '.config', 'opencode', 'opencode.json'),
      ],
      jsonc: true,
    },
    readSelectedModel: readOpenCodeSelectedModel,
  },
};

function extractOpenCodeCatalog(binaryPath: string): ExtractedCatalog {
  let stdout: string;
  try {
    stdout = execFileSync(binaryPath, ['models', '--verbose'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 15_000,
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch {
    return emptyCatalog();
  }

  const models: ModelInfo[] = [];
  const seen = new Set<string>();

  const lines = stdout.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!/^[a-z0-9][a-z0-9.-]*\/[^\s]+$/i.test(line)) continue;
    const fullKey = line;
    let start = -1;
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j] === '{') { start = j; break; }
      if (lines[j].trim() !== '') break;
    }
    if (start === -1) continue;
    let depth = 0;
    let end = -1;
    for (let j = start; j < lines.length; j++) {
      for (const ch of lines[j]) {
        if (ch === '{') depth++;
        else if (ch === '}') depth--;
      }
      if (depth === 0) { end = j; break; }
    }
    if (end === -1) continue;
    const json = lines.slice(start, end + 1).join('\n');
    try {
      const obj = JSON.parse(json);
      if (seen.has(fullKey)) continue;
      seen.add(fullKey);
      const nonDefaultStatus = obj.status && obj.status !== 'active' ? obj.status : undefined;
      models.push({
        id: fullKey,
        displayName: obj.name,
        description: nonDefaultStatus,
      });
    } catch {
    }
    i = end;
  }

  if (models.length === 0) {
    try {
      const plain = execFileSync(binaryPath, ['models'], {
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 10_000,
        maxBuffer: 16 * 1024 * 1024,
      });
      for (const raw of plain.split('\n')) {
        const id = raw.trim();
        if (!id || !/^[a-z0-9][a-z0-9.-]*\/[^\s]+$/i.test(id)) continue;
        if (seen.has(id)) continue;
        seen.add(id);
        models.push({ id });
      }
    } catch {
    }
  }

  return { models, aliases: {} };
}

function readOpenCodeSelectedModel(versionHome: string): string | null {
  const statePath = resolveOpenCodeXdgPath(versionHome, 'state', 'model.json');
  if (!statePath) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8')) as {
      recent?: Array<{ providerID?: unknown; modelID?: unknown }>;
    };
    const current = parsed.recent?.[0];
    const provider = typeof current?.providerID === 'string' ? current.providerID : '';
    const model = typeof current?.modelID === 'string' ? current.modelID : '';
    if (!model) return null;
    return provider ? `${provider}/${model}` : model;
  } catch {
    return null;
  }
}

function isOpenCode2(version: string | null): boolean {
  return !!version && compareVersions(installedReleaseFor('opencode', version), '2.0.0') >= 0;
}

function parseConfigContent(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('OPENCODE_CONFIG_CONTENT must be a JSON object.');
  }
  return parsed as Record<string, unknown>;
}
