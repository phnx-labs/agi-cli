import { ensureFeedPublishHook } from './feed.js';
import { ensureActivityLogHook } from './activity.js';
import { iterHooksCapableVersions, parseHookManifest, registerHooksToSettings } from '../hooks/install.js';
import { getVersionHomePath } from '../installations/versions.js';

export function repairFeedHooks(): string[] {
  const setupWarnings: string[] = [];
  const hookInstall = ensureFeedPublishHook();
  const activityInstall = ensureActivityLogHook();
  if (hookInstall.error) setupWarnings.push(hookInstall.error);
  if (activityInstall.error) setupWarnings.push(activityInstall.error);
  if (!hookInstall.error || !activityInstall.error) {
    const manifest = parseHookManifest({ warn: false });
    for (const { agent, version } of iterHooksCapableVersions({ agent: 'claude' })) {
      const result = registerHooksToSettings(agent, getVersionHomePath(agent, version), manifest);
      if (result.errors.length > 0) {
        setupWarnings.push(`${agent}@${version}: ${result.errors.join('; ')}`);
      }
    }
  }
  return setupWarnings;
}
