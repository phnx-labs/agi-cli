export const REMOVED_COMMANDS: Readonly<Record<string, string>> = {
  'daemon disable': 'agents config set daemon.enabled false',
  'daemon doctor': 'agents doctor',
  'daemon enable': 'agents config set daemon.enabled true',
  'daemon index': '',
  'daemon logs level': 'agents config set daemon.logLevel <level>',
  'daemon reload': 'agents daemon restart',
  'daemon services': 'agents daemon',
  'daemon services disable': 'agents config set daemon.services.<id> false',
  'daemon services enable': 'agents config set daemon.services.<id> true',
  'daemon services list': 'agents daemon',
  'daemon services restart': 'agents daemon restart <id>',
  'daemon status': 'agents daemon',
  'events audit': 'agents events --include runs',
  'events rotate': '',
  'events stats': 'agents events --limit 0 --json',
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
