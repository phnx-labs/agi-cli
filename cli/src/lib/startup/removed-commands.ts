export const REMOVED_COMMANDS: Readonly<Record<string, string>> = {
  'auth space': '',
  'events audit': 'agents events --include runs',
  'events rotate': '',
  'events stats': 'agents events --limit 0 --json',
  'mcp show': 'agents inspect <agent> --mcp <name>',
  'mcp view': 'agents inspect <agent> --mcp <name>',
  'plugins info': 'agents inspect <agent> --plugin <name>',
  'plugins marketplaces': 'agents plugins list --marketplaces',
  'plugins show': 'agents inspect <agent> --plugin <name>',
  'plugins view': 'agents inspect <agent> --plugin <name>',
  'projects import': 'agents projects add --from-linear',
  'projects pull': 'agents repos pull --project <name>',
  'projects save': 'agents projects edit <name> --json',
  'projects set': 'agents projects edit <name>',
  'ps migrate': '',
  'ps migrations': '',
  'ps preview': 'sessions preview <id>',
  'ps relocate': '',
  'repo': 'agents repos',
  'repos init': 'agents repos add --init',
  'repos status': 'agents repos list',
  'repos sync': 'agents sync <alias>',
  'repos view': 'agents inspect <repo>',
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
