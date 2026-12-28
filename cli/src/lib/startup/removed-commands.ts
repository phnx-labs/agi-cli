export const REMOVED_COMMANDS: Readonly<Record<string, string>> = {
  'clis': 'agents inspect <target> --clis',
  'clis install': 'agents setup tools',
  'commands': 'agents inspect <target> --commands',
  'events audit': 'agents events --include runs',
  'events rotate': '',
  'events stats': 'agents events --limit 0 --json',
  'hooks': 'agents inspect <target> --hooks',
  'hooks profile': 'agents insights perf hooks',
  'memory': 'agents inspect <target> --memory',
  'permissions': 'agents inspect <target> --permissions',
  'perms': 'agents inspect <target> --permissions',
  'rules': 'agents inspect <target> --rules',
  'rules switch': 'agents config set rules.<agent@version>.preset <name>',
  'skills': 'agents inspect <target> --skills',
  'subagents': 'agents inspect <target> --subagents',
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
