export const REMOVED_COMMANDS: Readonly<Record<string, string>> = {
  'auth space': '',
  'events audit': 'agents events --include runs',
  'events rotate': '',
  'events stats': 'agents events --limit 0 --json',
  'ps migrate': '',
  'ps migrations': '',
  'ps preview': 'sessions preview <id>',
  'ps relocate': '',
  'sync status': 'agents sync --status',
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
