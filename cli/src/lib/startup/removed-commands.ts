export const REMOVED_COMMANDS: Readonly<Record<string, string>> = {
  'accounts migrate': 'agents doctor --fix accounts',
  'auth space': '',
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
  'mcp show': 'agents inspect <agent> --mcp <name>',
  'mcp view': 'agents inspect <agent> --mcp <name>',
  'models set': 'agents config set run.<agent@version>.model <model>',
  'models tier': 'agents config list',
  'models tier clear': 'agents config unset run.<agent@version>.tier.<tier>',
  'models tier set': 'agents config set run.<agent@version>.tier.<tier> <model>',
  'plugins info': 'agents inspect <agent> --plugin <name>',
  'plugins marketplaces': 'agents plugins list --marketplaces',
  'plugins show': 'agents inspect <agent> --plugin <name>',
  'plugins view': 'agents inspect <agent> --plugin <name>',
  'projects import': 'agents projects add --from-linear',
  'projects pull': 'agents repos pull --project <name>',
  'projects save': 'agents projects edit <name> --json',
  'projects set': 'agents projects edit <name>',
  'prune': 'agents remove',
  'prune cleanup': 'agents doctor --fix',
  'prune trash': 'agents remove --restore',
  'prune trash empty': '',
  'ps migrate': '',
  'ps migrations': '',
  'ps preview': 'sessions preview <id>',
  'ps relocate': '',
  'purge': 'agents remove',
  'repo': 'agents repos',
  'repos init': 'agents repos add --init',
  'repos status': 'agents repos list',
  'repos sync': 'agents sync <alias>',
  'repos view': 'agents inspect <repo>',
  'rm': 'agents remove',
  'setup accounts': 'agents accounts add <harness> [name]',
  'setup alias': '',
  'setup beta': '',
  'setup fleet': 'agents devices sync',
  'setup mine': '',
  'setup session-backup': 'bun cli/scripts/provision-session-backup.ts',
  'setup term': 'agents setup tools --tool term',
  'setup url-scheme': 'agents setup',
  'sync status': 'agents sync --status',
  'teams active': 'agents teams list --active',
  'teams doctor': 'agents doctor --teams',
  'teams dr': 'agents doctor --teams',
  'teams pr-watch': '',
  'teams remove': 'agents teams disband <team> <teammate>',
  'teams resume': 'agents teams message',
  'teams rm': 'agents teams disband <team> <teammate>',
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
