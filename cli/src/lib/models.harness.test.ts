import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AGENT_IDS, type AgentId } from './types.js';

const FIXTURES = path.join(path.dirname(new URL(import.meta.url).pathname), 'testdata', 'models');
const VERSION = '1.0.0';
const CLI_NAMES = ['claude', 'codex', 'opencode', 'openclaw', 'agy', 'kimi', 'cursor-agent', 'muse', 'droid', 'copilot', 'amp', 'goose', 'hermes', 'warp', 'grok'];
const LEVELS = ['auto', 'AUTO', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

const CURRENT_TRIPLE: Record<string, string> = {
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'linux-x64': 'x86_64-unknown-linux-musl',
  'linux-arm64': 'aarch64-unknown-linux-musl',
};

let TMP: string;
const saved: Record<string, string | undefined> = {};

async function freshModels() {
  vi.resetModules();
  return import('./models.js');
}

function fakeCli(name: string, expectGrokHome?: string): string {
  const grokHomeProbe = expectGrokHome ? `[ "$GROK_HOME" = "${expectGrokHome}" ] && echo grok-home-forwarded\n` : '';
  return `#!/bin/sh\nf="${FIXTURES}/${name} $*.txt"\n[ -f "$f" ] || exit 1\nwhile IFS= read -r line || [ -n "$line" ]; do printf '%s\\n' "$line"; done < "$f"\n${grokHomeProbe}exit 0\n`;
}

function writeExec(file: string, body: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, { mode: 0o755 });
}

const versionDir = (agent: AgentId) => path.join(TMP, '.agents', '.history', 'versions', agent, VERSION);
const versionHome = (agent: AgentId) => path.join(versionDir(agent), 'home');
const pathBin = () => path.join(TMP, 'bin');
const rel = (p: string) => path.relative(TMP, p);

function installEverySource(agent: AgentId, opts: { grokBytes?: number } = {}): void {
  const dir = versionDir(agent);
  const claudePkg = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code');
  fs.mkdirSync(path.join(claudePkg, 'bin'), { recursive: true });
  fs.copyFileSync(path.join(FIXTURES, 'claude-cli.js'), path.join(claudePkg, 'cli.js'));
  fs.writeFileSync(path.join(claudePkg, 'bin', 'claude.exe'), 'binary');
  const codexBin = path.join(dir, 'node_modules', '@openai', 'codex', 'vendor', 'aarch64-pc-windows-msvc', 'codex', 'codex');
  fs.mkdirSync(path.dirname(codexBin), { recursive: true });
  fs.copyFileSync(path.join(FIXTURES, 'codex-binary.txt'), codexBin);
  for (const name of CLI_NAMES) writeExec(path.join(dir, 'node_modules', '.bin', name), fakeCli(name));
  const grokBin = path.join(versionHome(agent), '.grok', 'downloads', `grok-${VERSION}`);
  writeExec(grokBin, fakeCli('grok', path.join(versionHome(agent), '.grok')) + '#'.repeat(opts.grokBytes ?? 1_100_000) + '\n');
}

function installPathBins(): void {
  for (const name of CLI_NAMES) writeExec(path.join(pathBin(), name), fakeCli(name));
}

function writeJson(file: string, data: unknown, prefix = ''): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, prefix + JSON.stringify(data));
}

describe('models.ts per-harness behavior (pinned for every AgentId)', () => {
  beforeEach(() => {
    TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-models-harness-'));
    for (const key of ['HOME', 'PATH', 'AGENTS_REAL_HOME', 'XDG_STATE_HOME', 'AGENTS_SYNC_MACHINE_ID']) saved[key] = process.env[key];
    process.env.HOME = TMP;
    process.env.AGENTS_REAL_HOME = TMP;
    process.env.AGENTS_SYNC_MACHINE_ID = 'testbox';
    process.env.PATH = pathBin();
    delete process.env.XDG_STATE_HOME;
    fs.mkdirSync(pathBin(), { recursive: true });
  });
  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(TMP, { recursive: true, force: true });
  });

  it('buildReasoningFlags maps every level per harness', async () => {
    const { buildReasoningFlags } = await freshModels();
    const table = Object.fromEntries(AGENT_IDS.map((agent) => [
      agent,
      Object.fromEntries(LEVELS.map((level) => [level, buildReasoningFlags(agent, level).join(' ')])),
    ]));
    expect(table).toMatchInlineSnapshot(`
      {
        "amp": {
          "AUTO": "",
          "auto": "",
          "high": "",
          "low": "",
          "max": "",
          "medium": "",
          "minimal": "",
          "xhigh": "",
        },
        "antigravity": {
          "AUTO": "",
          "auto": "",
          "high": "--effort high",
          "low": "--effort low",
          "max": "--effort max",
          "medium": "--effort medium",
          "minimal": "--effort minimal",
          "xhigh": "--effort xhigh",
        },
        "claude": {
          "AUTO": "--effort auto",
          "auto": "--effort auto",
          "high": "--effort high",
          "low": "--effort low",
          "max": "--effort max",
          "medium": "--effort medium",
          "minimal": "--effort minimal",
          "xhigh": "--effort xhigh",
        },
        "codex": {
          "AUTO": "",
          "auto": "",
          "high": "-c model_reasoning_effort=high",
          "low": "-c model_reasoning_effort=low",
          "max": "-c model_reasoning_effort=high",
          "medium": "-c model_reasoning_effort=medium",
          "minimal": "-c model_reasoning_effort=minimal",
          "xhigh": "-c model_reasoning_effort=high",
        },
        "copilot": {
          "AUTO": "",
          "auto": "",
          "high": "",
          "low": "",
          "max": "",
          "medium": "",
          "minimal": "",
          "xhigh": "",
        },
        "cursor": {
          "AUTO": "",
          "auto": "",
          "high": "",
          "low": "",
          "max": "",
          "medium": "",
          "minimal": "",
          "xhigh": "",
        },
        "droid": {
          "AUTO": "",
          "auto": "",
          "high": "-r high",
          "low": "-r low",
          "max": "-r high",
          "medium": "-r medium",
          "minimal": "-r minimal",
          "xhigh": "-r high",
        },
        "goose": {
          "AUTO": "",
          "auto": "",
          "high": "",
          "low": "",
          "max": "",
          "medium": "",
          "minimal": "",
          "xhigh": "",
        },
        "grok": {
          "AUTO": "",
          "auto": "",
          "high": "--reasoning-effort high",
          "low": "--reasoning-effort low",
          "max": "--reasoning-effort high",
          "medium": "--reasoning-effort medium",
          "minimal": "--reasoning-effort minimal",
          "xhigh": "--reasoning-effort high",
        },
        "hermes": {
          "AUTO": "",
          "auto": "",
          "high": "",
          "low": "",
          "max": "",
          "medium": "",
          "minimal": "",
          "xhigh": "",
        },
        "kimi": {
          "AUTO": "",
          "auto": "",
          "high": "",
          "low": "",
          "max": "",
          "medium": "",
          "minimal": "",
          "xhigh": "",
        },
        "muse": {
          "AUTO": "",
          "auto": "",
          "high": "--reasoning-effort high",
          "low": "--reasoning-effort low",
          "max": "--reasoning-effort ultra",
          "medium": "--reasoning-effort medium",
          "minimal": "--reasoning-effort minimal",
          "xhigh": "--reasoning-effort xhigh",
        },
        "openclaw": {
          "AUTO": "",
          "auto": "",
          "high": "",
          "low": "",
          "max": "",
          "medium": "",
          "minimal": "",
          "xhigh": "",
        },
        "opencode": {
          "AUTO": "",
          "auto": "",
          "high": "",
          "low": "",
          "max": "",
          "medium": "",
          "minimal": "",
          "xhigh": "",
        },
        "warp": {
          "AUTO": "",
          "auto": "",
          "high": "",
          "low": "",
          "max": "",
          "medium": "",
          "minimal": "",
          "xhigh": "",
        },
      }
    `);
  });

  it('locateModelSource finds nothing when nothing is installed', async () => {
    const { locateModelSource } = await freshModels();
    for (const agent of AGENT_IDS) expect(locateModelSource(agent, VERSION)).toBeNull();
  });

  it('locateModelSource picks each harness source when every candidate exists', async () => {
    for (const agent of AGENT_IDS) installEverySource(agent);
    installPathBins();
    const { locateModelSource } = await freshModels();
    const table = Object.fromEntries(AGENT_IDS.map((agent) => {
      const src = locateModelSource(agent, VERSION);
      return [agent, src ? `${src.kind} ${rel(src.path)}` : null];
    }));
    expect(table).toMatchInlineSnapshot(`
      {
        "amp": null,
        "antigravity": "cli .agents/.history/versions/antigravity/1.0.0/node_modules/.bin/agy",
        "claude": "bundle .agents/.history/versions/claude/1.0.0/node_modules/@anthropic-ai/claude-code/cli.js",
        "codex": "binary .agents/.history/versions/codex/1.0.0/node_modules/@openai/codex/vendor/aarch64-pc-windows-msvc/codex/codex",
        "copilot": null,
        "cursor": "cli bin/cursor-agent",
        "droid": null,
        "goose": null,
        "grok": "cli .agents/.history/versions/grok/1.0.0/home/.grok/downloads/grok-1.0.0",
        "hermes": null,
        "kimi": "cli .agents/.history/versions/kimi/1.0.0/node_modules/.bin/kimi",
        "muse": "cli bin/muse",
        "openclaw": "cli .agents/.history/versions/openclaw/1.0.0/node_modules/.bin/openclaw",
        "opencode": "cli .agents/.history/versions/opencode/1.0.0/node_modules/.bin/opencode",
        "warp": null,
      }
    `);
  });

  it('locateModelSource falls back to PATH only where a harness allows it', async () => {
    installPathBins();
    const { locateModelSource } = await freshModels();
    const table = Object.fromEntries(AGENT_IDS.map((agent) => {
      const src = locateModelSource(agent, VERSION);
      return [agent, src ? `${src.kind} ${rel(src.path)}` : null];
    }));
    expect(table).toMatchInlineSnapshot(`
      {
        "amp": null,
        "antigravity": "cli bin/agy",
        "claude": null,
        "codex": null,
        "copilot": null,
        "cursor": "cli bin/cursor-agent",
        "droid": null,
        "goose": null,
        "grok": null,
        "hermes": null,
        "kimi": "cli bin/kimi",
        "muse": "cli bin/muse",
        "openclaw": "cli bin/openclaw",
        "opencode": null,
        "warp": null,
      }
    `);
  });

  it('locateModelSource uses the Claude native binary when no bundle ships, and rejects a small grok download', async () => {
    installEverySource('claude');
    fs.rmSync(path.join(versionDir('claude'), 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js'));
    installEverySource('grok', { grokBytes: 10 });
    const { locateModelSource } = await freshModels();
    expect(locateModelSource('claude', VERSION)).toEqual({
      kind: 'binary',
      path: path.join(versionDir('claude'), 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
    });
    expect(locateModelSource('grok', VERSION)).toBeNull();
  });

  it('locateModelSource prefers the codex binary for the current platform triple', async () => {
    const triple = CURRENT_TRIPLE[`${process.platform}-${process.arch}`];
    if (!triple) return;
    const vendor = path.join(versionDir('codex'), 'node_modules', '@openai', 'codex', 'vendor');
    for (const t of ['aarch64-pc-windows-msvc', triple]) writeExec(path.join(vendor, t, 'codex', 'codex'), 'binary');
    const { locateModelSource } = await freshModels();
    expect(locateModelSource('codex', VERSION)).toEqual({ kind: 'binary', path: path.join(vendor, triple, 'codex', 'codex') });
  });

  it('getModelCatalog extracts each harness catalog from its source', async () => {
    for (const agent of AGENT_IDS) installEverySource(agent);
    installPathBins();
    const { getModelCatalog } = await freshModels();
    const table = Object.fromEntries(AGENT_IDS.map((agent) => {
      const catalog = getModelCatalog(agent, VERSION);
      if (!catalog) return [agent, null];
      return [agent, {
        source: catalog.source,
        aliases: catalog.aliases,
        models: catalog.models.map(({ pricing: _pricing, ...m }) => JSON.parse(JSON.stringify(m))),
      }];
    }));
    expect(table).toMatchInlineSnapshot(`
      {
        "amp": null,
        "antigravity": {
          "aliases": {},
          "models": [
            {
              "displayName": "Gemini 3 Pro (High)",
              "id": "Gemini 3 Pro (High)",
              "isDefault": true,
            },
            {
              "displayName": "Claude Sonnet 4.5 (Thinking)",
              "id": "Claude Sonnet 4.5 (Thinking)",
              "isDefault": false,
            },
          ],
          "source": "cli",
        },
        "claude": {
          "aliases": {
            "haiku": "claude-haiku-4-5",
            "opus": "claude-opus-4-5",
            "sonnet": "claude-sonnet-4-5",
          },
          "models": [
            {
              "id": "claude-fable-5-2",
              "isDefault": false,
              "perCloud": {
                "bedrock": "us.anthropic.claude-fable-5-2-v1:0",
                "firstParty": "claude-fable-5-2",
                "mantle": null,
              },
            },
            {
              "alias": "haiku",
              "displayName": "Haiku 4.5",
              "id": "claude-haiku-4-5",
              "isDefault": true,
            },
            {
              "alias": "opus",
              "displayName": "Opus 4.5",
              "id": "claude-opus-4-5",
              "isDefault": true,
              "perCloud": {
                "bedrock": "us.anthropic.claude-opus-4-5-v1:0",
                "firstParty": "claude-opus-4-5",
                "foundry": "claude-opus-4-5",
                "mantle": null,
                "vertex": "claude-opus-4-5@20251101",
              },
            },
            {
              "alias": "sonnet",
              "displayName": "Sonnet 4.5",
              "id": "claude-sonnet-4-5",
              "isDefault": true,
            },
          ],
          "source": "bundle",
        },
        "codex": {
          "aliases": {},
          "models": [
            {
              "defaultReasoningLevel": "medium",
              "description": "Optimized for coding",
              "displayName": "GPT-5.1 Codex",
              "id": "gpt-5.1-codex",
              "reasoningLevels": [
                {
                  "description": "Fast",
                  "effort": "low",
                },
                {
                  "effort": "medium",
                },
                {
                  "description": "Deep",
                  "effort": "high",
                },
              ],
            },
            {
              "description": "Fast",
              "displayName": "Codex Mini",
              "id": "gpt-5.1-codex-mini",
              "reasoningLevels": [
                {
                  "description": "Fast",
                  "effort": "low",
                },
                {
                  "effort": "medium",
                },
                {
                  "description": "Deep",
                  "effort": "high",
                },
              ],
            },
          ],
          "source": "binary",
        },
        "copilot": null,
        "cursor": {
          "aliases": {},
          "models": [
            {
              "displayName": "Auto",
              "id": "auto",
              "isDefault": true,
            },
            {
              "displayName": "GPT-5",
              "id": "gpt-5",
              "isDefault": true,
            },
            {
              "displayName": "Claude 4.5 Sonnet",
              "id": "sonnet-4.5",
              "isDefault": false,
            },
          ],
          "source": "cli",
        },
        "droid": null,
        "goose": null,
        "grok": {
          "aliases": {},
          "models": [
            {
              "id": "grok-4.5",
              "isDefault": true,
            },
            {
              "id": "grok-code-fast-1",
              "isDefault": false,
            },
            {
              "id": "grok-home-forwarded",
              "isDefault": false,
            },
          ],
          "source": "cli",
        },
        "hermes": null,
        "kimi": {
          "aliases": {},
          "models": [
            {
              "displayName": "Kimi K2",
              "id": "moonshot/kimi-k2",
              "isDefault": false,
            },
            {
              "id": "moonshot/kimi-k2-turbo",
              "isDefault": true,
            },
          ],
          "source": "cli",
        },
        "muse": {
          "aliases": {
            "contributor": "muse-spark-1.2-contributor",
            "default": "muse-spark-1.2",
            "spark": "muse-spark-1.2",
            "spark-1.1": "muse-spark-1.1",
            "spark-1.2": "muse-spark-1.2",
          },
          "models": [
            {
              "displayName": "Muse Spark 1.2",
              "id": "muse-spark-1.2",
              "isDefault": true,
            },
            {
              "displayName": "Muse Spark 1.1",
              "id": "muse-spark-1.1",
            },
            {
              "displayName": "Muse Spark 1.2 Contributor",
              "id": "muse-spark-1.2-contributor",
            },
          ],
          "source": "cli",
        },
        "openclaw": {
          "aliases": {},
          "models": [
            {
              "displayName": "Claude Opus 4.5",
              "id": "anthropic/claude-opus-4-5",
              "isDefault": true,
            },
            {
              "id": "openai/gpt-5",
              "isDefault": false,
            },
          ],
          "source": "cli",
        },
        "opencode": {
          "aliases": {},
          "models": [
            {
              "displayName": "Big Pickle",
              "id": "opencode/big-pickle",
            },
            {
              "description": "deprecated",
              "displayName": "Claude Sonnet 4.5",
              "id": "anthropic/claude-sonnet-4-5",
            },
          ],
          "source": "cli",
        },
        "warp": null,
      }
    `);
  });

  it('resolveConfiguredModel reads each harness native config file', async () => {
    for (const agent of AGENT_IDS) {
      const home = versionHome(agent);
      writeJson(path.join(home, '.claude', 'settings.json'), { model: 'claude-dir' });
      writeJson(path.join(home, '.config', 'amp', 'settings.json'), { model: 'nested-config-dir' });
      writeJson(path.join(home, '.config', 'opencode', 'opencode.jsonc'), { model: 'opencode-jsonc' }, '// comment\n');
      writeJson(path.join(home, '.config', 'opencode', 'opencode.json'), { model: 'opencode-json' });
      const { agentConfigDirName } = await import('./agents.js');
      writeJson(path.join(home, agentConfigDirName(agent), 'settings.json'), { model: `${agent}-settings` });
    }
    const { resolveConfiguredModel } = await freshModels();
    const table = Object.fromEntries(AGENT_IDS.map((agent) => [agent, resolveConfiguredModel(agent, VERSION)]));
    expect(table).toMatchInlineSnapshot(`
      {
        "amp": {
          "model": "amp-settings",
          "source": "config",
        },
        "antigravity": {
          "model": "antigravity-settings",
          "source": "config",
        },
        "claude": {
          "model": "claude-settings",
          "source": "config",
        },
        "codex": {
          "model": "codex-settings",
          "source": "config",
        },
        "copilot": {
          "model": "copilot-settings",
          "source": "config",
        },
        "cursor": {
          "model": "cursor-settings",
          "source": "config",
        },
        "droid": {
          "model": "droid-settings",
          "source": "config",
        },
        "goose": {
          "model": "goose-settings",
          "source": "config",
        },
        "grok": {
          "model": "grok-settings",
          "source": "config",
        },
        "hermes": {
          "model": "hermes-settings",
          "source": "config",
        },
        "kimi": {
          "model": "kimi-settings",
          "source": "config",
        },
        "muse": {
          "model": "muse-settings",
          "source": "config",
        },
        "openclaw": {
          "model": "openclaw-settings",
          "source": "config",
        },
        "opencode": {
          "model": "opencode-jsonc",
          "source": "config",
        },
        "warp": {
          "model": "warp-settings",
          "source": "config",
        },
      }
    `);
  });

  it('resolveConfiguredModel reads a native model selection only where a harness records one', async () => {
    for (const agent of AGENT_IDS) {
      writeJson(path.join(versionHome(agent), '.local', 'state', 'opencode', 'model.json'), {
        recent: [{ providerID: 'anthropic', modelID: 'claude-sonnet-4-5' }],
      });
    }
    const { resolveConfiguredModel } = await freshModels();
    const table = Object.fromEntries(AGENT_IDS.map((agent) => [agent, resolveConfiguredModel(agent, VERSION)]));
    expect(table).toMatchInlineSnapshot(`
      {
        "amp": null,
        "antigravity": null,
        "claude": null,
        "codex": null,
        "copilot": null,
        "cursor": null,
        "droid": null,
        "goose": null,
        "grok": null,
        "hermes": null,
        "kimi": null,
        "muse": null,
        "openclaw": null,
        "opencode": {
          "model": "anthropic/claude-sonnet-4-5",
          "source": "cli-default",
        },
        "warp": null,
      }
    `);
  });
});
