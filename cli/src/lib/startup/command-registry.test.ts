import { describe, it, expect } from 'vitest';
import {
  KNOWN_TOP_LEVEL_COMMANDS,
  isKnownTopLevelCommand,
  removedToolGroupMessage,
} from './command-registry.js';
import {
  LAZY_COMMAND_NAMES,
  buildFullCommandTree,
  registerAllCommands,
} from '../../cli/command-registry.js';
import { configureRootCommand } from './root-command.js';
import { Command } from 'commander';

describe('KNOWN_TOP_LEVEL_COMMANDS', () => {
  it('covers every top-level name and alias the real command modules register', async () => {
    const program = await buildFullCommandTree();
    const registered = program.commands.flatMap((c) => [c.name(), ...c.aliases()]);
    const missing = registered.filter((name) => !KNOWN_TOP_LEVEL_COMMANDS.has(name));
    expect(missing).toEqual([]);
  });

  it('includes the lazily-registered groups (teams/cloud)', () => {
    for (const name of LAZY_COMMAND_NAMES) {
      expect(isKnownTopLevelCommand(name)).toBe(true);
    }
  });

  it('includes the aliases and tombstones src/index.ts registers inline', () => {
    for (const name of ['exec', 'check', 'resources', 'hq', 'upgrade', '_internal']) {
      expect(isKnownTopLevelCommand(name)).toBe(true);
    }
  });

  it('rejects a name the CLI does not register', () => {
    expect(isKnownTopLevelCommand('session')).toBe(false);
    expect(isKnownTopLevelCommand('profile')).toBe(false);
    expect(isKnownTopLevelCommand('publish')).toBe(false);
    expect(isKnownTopLevelCommand('webhook')).toBe(false);
    expect(isKnownTopLevelCommand('wallet')).toBe(false);
    expect(isKnownTopLevelCommand('hosts')).toBe(false);
    expect(isKnownTopLevelCommand('lock')).toBe(false);
    expect(isKnownTopLevelCommand('helper')).toBe(false);
    expect(isKnownTopLevelCommand('whoami')).toBe(false);
    expect(isKnownTopLevelCommand('zzzznotacommand')).toBe(false);
    expect(isKnownTopLevelCommand('')).toBe(false);
  });

  it('keeps harness (provider profiles) and does not revive the old profiles tree', async () => {
    const program = await buildFullCommandTree();
    expect(program.commands.some((command) => command.name() === 'profile')).toBe(false);
    expect(program.commands.some((command) => command.name() === 'profiles')).toBe(false);

    const harness = program.commands.find((command) => command.name() === 'harness');
    expect(harness).toBeDefined();
    expect(harness!.commands.map((command) => command.name())).toContain('list');
  });

  it('does not recognize the removed defaults and export commands', () => {
    expect(isKnownTopLevelCommand('defaults')).toBe(false);
    expect(isKnownTopLevelCommand('export')).toBe(false);
  });

  it('does not recognize removed surface-prune top-level names', () => {
    for (const name of ['login', 'logout', 'budget', 'bench', 'mine', 'cost', 'output', 'profiles', 'snapshot', 'cp', 'resume', 'roster', 'status', 'tickets', 'alias', 'inbox', 'unshare', 'audit', 'trends', 'apply', 'beta', 'usage', 'commands', 'hooks', 'skills', 'rules', 'memory', 'permissions', 'perms', 'subagents', 'clis']) {
      expect(isKnownTopLevelCommand(name)).toBe(false);
    }
  });

  it('keeps pruned names in RETIRED so distance-1 typos do not auto-correct into live commands', async () => {
    const { RETIRED_TOP_LEVEL_COMMANDS } = await import('./command-registry.js');
    const { closestTopLevelCommand } = await import('./spellcheck.js');
    expect(RETIRED_TOP_LEVEL_COMMANDS.has('cp')).toBe(true);
    expect(closestTopLevelCommand('cp', KNOWN_TOP_LEVEL_COMMANDS)).toEqual({ closest: 'mcp', minDist: 1 });
    for (const name of ['login', 'logout', 'budget', 'bench', 'mine', 'cost', 'output', 'profiles', 'snapshot', 'cp', 'webhook', 'resume', 'roster', 'status', 'tickets', 'alias', 'inbox', 'unshare', 'audit', 'trends', 'apply', 'beta', 'usage', 'commands', 'hooks', 'skills', 'rules', 'memory', 'permissions', 'perms', 'subagents', 'clis']) {
      expect(RETIRED_TOP_LEVEL_COMMANDS.has(name)).toBe(true);
    }
  });

  it('registerAllCommands loads the same visible tree onto an existing program', async () => {
    const program = configureRootCommand(new Command(), 'agents', '0.0.0');
    await registerAllCommands(program);
    const names = program.commands.map((command) => command.name());
    expect(names).toContain('ssh');
    expect(names).toContain('repos');
    expect(names).toContain('ps');
    expect(names).toContain('send');
  });
});

describe('removedToolGroupMessage', () => {
  it('says the daemon keeps the index current for the retired sessions index verbs', () => {
    for (const verb of ['backfill', 'optimize']) {
      expect(removedToolGroupMessage('sessions', [verb, 'tools'])).toBe(
        `error: 'agents sessions ${verb}' was removed; the agents daemon keeps the session index current.`,
      );
    }
    expect(removedToolGroupMessage('sessions', ['--roots'])).toBe(
      "error: 'agents sessions --roots' was removed; nothing replaces it.",
    );
    expect(removedToolGroupMessage('sessions', ['stop', 'abc'])).toBe(
      "error: 'agents sessions stop' was removed; use 'agents ps stop'.",
    );
  });
});
