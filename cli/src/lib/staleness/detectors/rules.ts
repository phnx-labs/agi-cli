import * as fs from 'fs';
import * as path from 'path';
import type { AgentId } from '../../types.js';
import { AGENTS, agentResourceDirName } from '../../agents.js';
import { capableAgents } from '../../capabilities.js';
import { getActiveRulesPreset } from '../../state.js';
import type { ResourceDetector, DetectArgs } from './types.js';
import { lazyAgentMap } from '../writers/lazy-map.js';

function buildRulesDetector(agent: AgentId): ResourceDetector {
  return {
    kind: 'rules',
    agent,
    list({ version, versionHome }: DetectArgs): string[] {
      const cap = AGENTS[agent].capabilities.rules;
      if (cap === false) return [];
      const agentDir = path.join(versionHome, agentResourceDirName(agent));
      const instrFile = path.join(agentDir, cap.file);
      if (!fs.existsSync(instrFile)) return [];
      return [getActiveRulesPreset(agent, version)];
    },
  };
}

export const rulesDetectors = lazyAgentMap<ResourceDetector>(() => {
  const m: Partial<Record<AgentId, ResourceDetector>> = {};
  for (const agent of capableAgents('rules')) m[agent] = buildRulesDetector(agent);
  return m;
});
