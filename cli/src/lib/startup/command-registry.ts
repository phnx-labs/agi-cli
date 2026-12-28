import * as os from 'os';
import { findExecutable } from '../platform/exec.js';
import { findShadowingDefinition, shadowFixCommand } from './shadowing-alias.js';

const LOADED_COMMAND_NAMES = [
  'accounts', 'auth', 'view', 'inspect', 'commands', 'hooks', 'skills', 'rules', 'memory',
  'permissions', 'mcp', 'clis', 'subagents', 'plugins', 'add', 'use',
  'remove', 'rm', 'purge', 'update', 'prune', 'import',
  'projects', 'run', '_callback', 'open', 'fork', 'config',
  'models', 'doctor',
  'harness', 'harnesses', 'menubar', 'sync',
  'refresh-rules', 'factory', 'insights', 'trace',
  'events',
  'ssh', 'devices', 'fleet', 'repos', 'repo', 'setup', 'uninstall', 'upgrade',
  'teams', 'cloud', 'ps', 'send', 'feed', 'lead',
  'daemon',
] as const;

const INLINE_COMMAND_NAMES = [
  'perms', 'exec', 'check', 'resources', 'hq', '_internal',
] as const;

export const KNOWN_TOP_LEVEL_COMMANDS: ReadonlySet<string> = new Set<string>([
  ...LOADED_COMMAND_NAMES,
  ...INLINE_COMMAND_NAMES,
]);

export const RETIRED_TOP_LEVEL_COMMANDS: ReadonlySet<string> = new Set([

  'routines',
  'workflows',
  'recordings',
  'jobs',
  'cron',
  'webhook',
  'org',
  'serve',
  'usage',
  'login',
  'logout',
  'budget',
  'bench',
  'mine',
  'cost',
  'output',
  'profiles',
  'snapshot',
  'cp',
  'resume',
  'roster',
  'set',
  'share',
  'artifacts',
  'timeline',
  'status',
  'tickets',
  'alias',
  'inbox',
  'unshare',
  'audit',
  'trends',
  'apply',
  'beta',
  'perf',
  'list',
  'humans',
  'watchdog',
  'reminders',
  'modes',
  'feedback',
  'restore',
  'route',
  'routes',
  'registry',
  'packages',
  'search',
  'install',
  'tmux',
  'message',
  'mailboxes',
  'mailbox',
  'traces',
  'webhooks',
  'logs',
  'trash',
]);

const STANDALONE_TOOL_GROUPS = ['browser', 'computer', 'secrets', 'sessions'] as const;

const MOVED_SESSIONS_VERBS: Readonly<Record<string, string>> = {
  resume: 'agents run auto --resume <id>',
  focus: 'agents ps focus',
  stop: 'agents ps stop',
  detach: 'agents ps detach',
  migrate: 'agents ps migrate',
  migrations: 'agents ps migrations',
  preview: 'agents ps preview',
  watch: 'agents ps watch --json',
  inject: 'agents send --channel session --to <id> --text <text>',
  fork: 'agents fork',
  backfill: '',
  optimize: '',
  stats: 'agents insights resources',
  insights: 'agents insights',
  'backup-setup': 'agents setup session-backup',
};

export const REMOVED_TOOL_GROUPS: ReadonlySet<string> = new Set(STANDALONE_TOOL_GROUPS);

export function removedToolGroupMessage(group: string, rest: readonly string[]): string | undefined {
  if (!REMOVED_TOOL_GROUPS.has(group)) return undefined;
  const verb = group === 'sessions' ? rest.find((arg) => Object.hasOwn(MOVED_SESSIONS_VERBS, arg)) : undefined;
  if (verb !== undefined) {
    const moved = MOVED_SESSIONS_VERBS[verb];
    return moved
      ? `error: 'agents sessions ${verb}' was removed; use '${moved}'.`
      : `error: 'agents sessions ${verb}' was removed; the agents daemon keeps the session index current.`;
  }
  if (group === 'sessions' && rest.some((arg) => arg === '--active' || arg === '--roots')) {
    return rest.includes('--roots')
      ? `error: 'agents sessions --roots' was removed; nothing replaces it.`
      : `error: 'agents sessions --active' was removed; use 'agents ps'.`;
  }
  return standaloneGroupMessage(group);
}

const STANDALONE_CHECK_VERB: Readonly<Record<string, string>> = { browser: 'doctor' };

function standaloneGroupMessage(group: string): string {
  const binary = findExecutable(group);
  const next = binary ? `(${binary} ${STANDALONE_CHECK_VERB[group] ?? '--help'})` : `(none is on PATH)`;
  const shadow = findShadowingDefinition(group, os.homedir());
  const fix = shadow
    ? `~/${shadow.file}:${shadow.line} defines it: delete that ${shadow.kind === 'alias' ? 'line' : 'function'}, then run '${shadowFixCommand(group, shadow)}'.`
    : `If so, remove it from your shell rc file, then run 'unalias ${group}' (or 'unset -f ${group}' for a function).`;
  return [
    `error: 'agents ${group}' was removed; use the standalone '${group}' CLI ${next}.`,
    `If you typed '${group}', a shell alias or function sends it here; 'type ${group}' shows it.`,
    fix,
  ].join('\n');
}

export function isKnownTopLevelCommand(name: string): boolean {
  return KNOWN_TOP_LEVEL_COMMANDS.has(name);
}
