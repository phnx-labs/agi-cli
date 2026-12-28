import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Command } from 'commander';
import { describe, expect, it } from 'vitest';
import { buildFullCommandTree } from '../../cli/command-registry.js';
import { REMOVED_COMMANDS, removedCommandMessage } from './removed-commands.js';

const CLI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

function resolveCommand(program: Command, words: readonly string[]): Command | undefined {
  let current: Command | undefined = program;
  for (const word of words) {
    current = current?.commands.find((c) => c.name() === word || c.aliases().includes(word));
  }
  return current;
}

describe('removedCommandMessage', () => {
  it('names the replacement for a removed command and anything nested under it', () => {
    const expected = "error: 'agents events audit' was removed; use 'agents events --include runs'.";
    expect(removedCommandMessage(['events', 'audit'])).toBe(expected);
    expect(removedCommandMessage(['events', 'audit', 'verify', '--json'])).toBe(expected);
  });

  it('points a removed agents verb at the standalone tool, or says nothing replaces it', () => {
    expect(removedCommandMessage(['ps', 'preview', '4b2f1a9c', '--json'])).toBe("error: 'agents ps preview' was removed; use 'sessions preview <id>'.");
    expect(removedCommandMessage(['auth', 'space', 'list'])).toBe("error: 'agents auth space' was removed; nothing replaces it.");
  });

  it('leaves live commands and flag values alone', () => {
    expect(removedCommandMessage(['events'])).toBeUndefined();
    expect(removedCommandMessage(['events', 'logs', 'stats'])).toBeUndefined();
    expect(removedCommandMessage(['events', '--module', 'audit'])).toBeUndefined();
  });

  it('never shadows a command that is still registered, and never points at one that is not', async () => {
    const program = await buildFullCommandTree();
    for (const [removed, replacement] of Object.entries(REMOVED_COMMANDS)) {
      expect(resolveCommand(program, removed.split(' ')), removed).toBeUndefined();
      if (!replacement.startsWith('agents ')) continue;
      const words = replacement.slice('agents '.length).split(' ');
      const end = words.findIndex((word) => !/^[a-z][a-z-]*$/.test(word));
      const command = resolveCommand(program, words.slice(0, end === -1 ? undefined : end));
      expect(command, replacement).toBeDefined();
      const known = new Set(command!.options.map((option) => option.long));
      for (const word of words) if (word.startsWith('--')) expect(known, replacement).toContain(word);
    }
  });

  it('names the owning command for every folded setup subcommand, AGI Menu argv shapes untouched', () => {
    expect(removedCommandMessage(['setup', 'term', '--install-only'])).toBe("error: 'agents setup term' was removed; use 'agents setup tools --tool term'.");
    expect(removedCommandMessage(['setup', 'fleet', '--yes'])).toBe("error: 'agents setup fleet' was removed; use 'agents devices sync'.");
    expect(removedCommandMessage(['setup', 'url-scheme', 'register'])).toBe("error: 'agents setup url-scheme' was removed; use 'agents setup'.");
    expect(removedCommandMessage(['setup', 'mine', 'init', 'jack'])).toBe("error: 'agents setup mine' was removed; nothing replaces it.");
    for (const argv of [['setup', 'status', '--tool', 'all', '--json'], ['setup', 'browser', '--install-only'], ['setup', 'secrets', '--terminal'], ['setup', 'tools', '--tool', 'term']]) {
      expect(removedCommandMessage(argv), argv.join(' ')).toBeUndefined();
    }
  });

  it('makes the real CLI exit 1 on stderr without running anything', () => {
    const run = spawnSync('bun', [path.join(CLI_ROOT, 'src', 'index.ts'), 'events', 'stats', '--json'], { encoding: 'utf-8' });
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain("'agents events stats' was removed; use 'agents events --limit 0 --json'.");
  });
});
