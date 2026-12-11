import type { AgentId, Mode } from '../types.js';
import type { ConfiguredDeviceRole } from '../device-config.js';
import type { HarnessModelHooks } from './models.js';

export interface ExecConfigEnvCtx {
  agent: AgentId;
  version: string | null;
  versionHome: string | null;
  interactive: boolean;
  deviceRole?: ConfiguredDeviceRole;
  resolveClaudeSetupToken: (versionHome: string) => string | null;
  /** The run's mode, or null when the harness keeps its own. */
  mode: Mode | null;
  /** The model the run forwards, resolved on demand. */
  resolveModel: () => string | undefined;
}

export interface ShimConfigEnvCtx {
  configDirName: string;
}

export interface ExecLaunchArgsCtx {
  version: string | null;
  resolvedMode: Mode;
  interactive: boolean;
  cwd: string;
  addDirs: string[];
}

export interface HarnessAdapter {
  id: AgentId;


  applyExecConfigEnv?(result: NodeJS.ProcessEnv, ctx: ExecConfigEnvCtx): void;

  shimConfigEnvBash?(ctx: ShimConfigEnvCtx): string;


  shimLaunchArgs?(): string;

  shimExecTail?(launchArgs: string): string;

  execPreModeArgs?(ctx: ExecLaunchArgsCtx): string[] | undefined;

  execModeArgs?(ctx: ExecLaunchArgsCtx): string[] | undefined;

  /** True when the launch carries its model in the environment instead of a model flag. */
  execModelInEnv?(ctx: ExecLaunchArgsCtx): boolean;

  models?: HarnessModelHooks;
}

export const CONFIG_DIR_ENV_KEYS = [
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'COPILOT_HOME',
  'KIMI_CODE_HOME',
  'GROK_HOME',
  'OPENCODE_CONFIG_DIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
] as const;

export function stripForeignConfigDir(result: NodeJS.ProcessEnv, keep: readonly string[] = []): void {
  for (const key of CONFIG_DIR_ENV_KEYS) {
    if (!keep.includes(key)) delete result[key];
  }
}

export function slotAwareConfigEnvBash(
  pins: ReadonlyArray<{ env: string; rel: string }>,
  versionHome: string,
): string {
  const slot = pins.map((p) => `  export ${p.env}="$AGENTS_EXEC_HOME/${p.rel}"`).join('\n');
  const version = pins.map((p) => `  export ${p.env}="${versionHome}/${p.rel}"`).join('\n');
  return `if [ -n "\${AGENTS_EXEC_HOME:-}" ]; then
${slot}
  unset AGENTS_EXEC_HOME
else
${version}
fi`;
}

const REGISTRY = new Map<AgentId, HarnessAdapter>();

function defaultAdapter(id: AgentId): HarnessAdapter {
  return { id };
}

export function registerHarnessAdapter(adapter: HarnessAdapter): void {
  REGISTRY.set(adapter.id, adapter);
}

export function resolveHarnessAdapter(id: AgentId): HarnessAdapter {
  return REGISTRY.get(id) ?? defaultAdapter(id);
}

export function listHarnessAdapters(): AgentId[] {
  return [...REGISTRY.keys()].sort();
}
