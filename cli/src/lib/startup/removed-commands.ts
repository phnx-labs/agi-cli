export const REMOVED_COMMANDS: Readonly<Record<string, string>> = {
  'events audit': 'agents events --include runs',
  'events rotate': '',
  'events stats': 'agents events --limit 0 --json',
  'setup accounts': 'agents accounts add <harness> [name]',
  'setup alias': '',
  'setup beta': '',
  'setup fleet': 'agents devices sync',
  'setup mine': '',
  'setup session-backup': 'bun cli/scripts/provision-session-backup.ts',
  'setup term': 'agents setup tools --tool term',
  'setup url-scheme': 'agents setup',
};

export function removedCommandMessage(tokens: readonly string[]): string | undefined {
  const flag = tokens.findIndex((token) => token.startsWith('-'));
  const words = flag === -1 ? tokens : tokens.slice(0, flag);
  for (let depth = words.length; depth > 0; depth--) {
    const path = words.slice(0, depth).join(' ');
    if (!Object.hasOwn(REMOVED_COMMANDS, path)) continue;
    const replacement = REMOVED_COMMANDS[path];
    return replacement
      ? `error: 'agents ${path}' was removed; use '${replacement}'.`
      : `error: 'agents ${path}' was removed; nothing replaces it.`;
  }
  return undefined;
}
