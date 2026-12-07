import * as path from 'path';
import type { HarnessAdapter } from '../adapter.js';
import { stripForeignConfigDir, slotAwareConfigEnvBash } from '../adapter.js';
import { locateOnPath } from '../models.js';

export const museAdapter: HarnessAdapter = {
  id: 'muse',

  applyExecConfigEnv(result, ctx) {
    if (ctx.versionHome) {
      result.XDG_CONFIG_HOME = path.join(ctx.versionHome, '.config');
      result.XDG_DATA_HOME = path.join(ctx.versionHome, '.local', 'share');
    }
    stripForeignConfigDir(result, ['XDG_CONFIG_HOME', 'XDG_DATA_HOME']);
  },

  shimConfigEnvBash() {
    return `
# Muse Code has no MUSE_CONFIG_DIR. It resolves config via XDG:
#   $XDG_CONFIG_HOME/muse  (settings, skills, hooks, auth)
#   $XDG_DATA_HOME/muse    (sessions, plugins)
# Pin XDG into the version home so managed runs never walk the adopt-time
# ~/.config/muse -> version-home symlink — Muse refuses agent-definition
# sources that are SymlinkOrReparse (exit 1). Same idea as CLAUDE_CONFIG_DIR.
# An account-slot launch has already chosen the home (AGENTS_EXEC_HOME); the pins
# yield to it — see slotAwareConfigEnvBash.
${slotAwareConfigEnvBash([{ env: 'XDG_CONFIG_HOME', rel: '.config' }, { env: 'XDG_DATA_HOME', rel: '.local/share' }], '$VERSION_DIR/home')}
`;
  },


  models: {
    catalog: {
      locate: () => locateOnPath('muse'),
      extract: () => ({
        models: [
          { id: 'muse-spark-1.2', displayName: 'Muse Spark 1.2', isDefault: true },
          { id: 'muse-spark-1.1', displayName: 'Muse Spark 1.1' },
          { id: 'muse-spark-1.2-contributor', displayName: 'Muse Spark 1.2 Contributor' },
        ],
        aliases: {
          spark: 'muse-spark-1.2',
          'spark-1.2': 'muse-spark-1.2',
          'spark-1.1': 'muse-spark-1.1',
          contributor: 'muse-spark-1.2-contributor',
          default: 'muse-spark-1.2',
        },
      }),
    },
    reasoningFlags: (level) => (level === 'auto' ? [] : ['--reasoning-effort', level === 'max' ? 'ultra' : level]),
  },
};
