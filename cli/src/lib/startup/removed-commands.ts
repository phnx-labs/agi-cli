export const REMOVED_COMMANDS: Readonly<Record<string, string>> = {
  'accounts migrate': 'agents doctor --fix accounts',
  'config budget': 'agents config list',
  'config budget set': 'agents config set budget.<cap> <amount>',
  'events audit': 'agents events --include runs',
  'events rotate': '',
  'events stats': 'agents events --limit 0 --json',
  'harness edit': 'agents harness add <name>',
  'harness fork': 'agents harness add <name> --to-host <agent> --model <model>',
  'harness rename': '',
  'harness show': 'agents harness list <name>',
  'harness view': 'agents harness list <name>',
  'harnesses': 'agents harness',
  'import': 'agents add --import <agent>',
  'models set': 'agents config set run.<agent@version>.model <model>',
  'models tier': 'agents config list',
  'models tier clear': 'agents config unset run.<agent@version>.tier.<tier>',
  'models tier set': 'agents config set run.<agent@version>.tier.<tier> <model>',
  'prune': 'agents remove',
  'prune cleanup': 'agents doctor --fix',
  'prune trash': 'agents remove --restore',
  'prune trash empty': '',
  'purge': 'agents remove',
  'rm': 'agents remove',
  'trash empty': '',
  'trash list': 'agents remove --restore',
  'trash restore': 'agents remove --restore <target>',
  'update': 'agents add --update [target]',
  'update list': 'agents view <agent>',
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
