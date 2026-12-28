
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { AGENTS, ALL_AGENT_IDS, agentResourceDirName } from '../agents.js';
import { getResolvedRulesDir, getUserRulesDir, getProjectAgentsDir } from '../state.js';
import { getEffectiveHome } from '../installations/store.js';
import type { AgentId } from '../types.js';

type InstructionsScope = 'user' | 'project';

interface InstalledInstructions {
  agentId: AgentId;
  scope: InstructionsScope;
  path: string;
  exists: boolean;
}

interface DiscoveredInstructions {
  agentId: AgentId;
  sourcePath: string;
  filename: string;
}

const CENTRAL_RULES_FILENAME = 'AGENTS.md';
const RULES_DOC_FILENAME = 'README.md';

function isSyncableRuleMarkdown(filename: string): boolean {
  return filename.endsWith('.md') && filename !== RULES_DOC_FILENAME;
}

export function getCentralRulesFileName(agentId: AgentId): string {
  const agent = AGENTS[agentId];
  const instrFile = agent.instructionsFile;

  const filename = instrFile.includes('/') ? path.basename(instrFile) : instrFile;

  if (filename !== CENTRAL_RULES_FILENAME) {
    return CENTRAL_RULES_FILENAME;
  }
  return filename;
}

function getUserConfigDir(agentId: AgentId): string {
  const home = getEffectiveHome(agentId);
  return path.join(home, agentResourceDirName(agentId));
}

export function getInstructionsPath(agentId: AgentId, scope: InstructionsScope, cwd: string = process.cwd()): string {
  const agent = AGENTS[agentId];
  if (scope === 'user') {
    return path.join(getUserConfigDir(agentId), agent.instructionsFile);
  }
  const projectAgentsDir = getProjectAgentsDir(cwd);
  if (projectAgentsDir) {
    const projectRulesDir = path.join(projectAgentsDir, 'rules');
    const centralName = getCentralRulesFileName(agentId);
    const candidates = [
      path.join(projectRulesDir, centralName),
      path.join(projectRulesDir, agent.instructionsFile),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  const rootPath = path.join(cwd, agent.instructionsFile);
  if (fs.existsSync(rootPath)) {
    return rootPath;
  }
  return path.join(cwd, `.${agentId}`, agent.instructionsFile);
}

export function instructionsExists(agentId: AgentId, scope: InstructionsScope = 'user', cwd: string = process.cwd()): boolean {
  const instructionsPath = getInstructionsPath(agentId, scope, cwd);
  return fs.existsSync(instructionsPath);
}

export function discoverInstructionsFromRepo(repoPath: string): DiscoveredInstructions[] {
  const instructions: DiscoveredInstructions[] = [];

  const rulesDir = path.join(repoPath, 'rules');
  if (!fs.existsSync(rulesDir)) {
    return instructions;
  }

  for (const agentId of ALL_AGENT_IDS) {
    const agent = AGENTS[agentId];
    const possibleNames = [
      `${agentId}.md`,
      agent.instructionsFile,
    ].filter(name => name !== 'AGENTS.md');

    for (const filename of possibleNames) {
      const sourcePath = path.join(rulesDir, filename);
      if (fs.existsSync(sourcePath)) {
        instructions.push({
          agentId,
          sourcePath,
          filename,
        });
        break;
      }
    }
  }

  return instructions;
}

export function listInstalledInstructionsWithScope(
  agentId: AgentId,
  cwd: string = process.cwd(),
  options?: { home?: string }
): InstalledInstructions[] {
  const results: InstalledInstructions[] = [];
  const agent = AGENTS[agentId];

  const home = options?.home || getEffectiveHome(agentId);
  const userConfigDir = path.join(home, agentResourceDirName(agentId));
  const userPath = path.join(userConfigDir, agent.instructionsFile);
  results.push({
    agentId,
    scope: 'user',
    path: userPath,
    exists: fs.existsSync(userPath),
  });

  const projectPath = getInstructionsPath(agentId, 'project', cwd);
  results.push({
    agentId,
    scope: 'project',
    path: projectPath,
    exists: fs.existsSync(projectPath),
  });

  return results;
}

export function getInstructionsContent(agentId: AgentId, scope: InstructionsScope = 'user', cwd: string = process.cwd()): string | null {
  const instructionsPath = getInstructionsPath(agentId, scope, cwd);
  if (!fs.existsSync(instructionsPath)) {
    return null;
  }
  try {
    return fs.readFileSync(instructionsPath, 'utf-8');
  } catch {
    return null;
  }
}

export function listCentralRules(): string[] {
  const seen = new Set<string>();
  for (const dir of [getUserRulesDir(), getResolvedRulesDir()]) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).filter((f) => isSyncableRuleMarkdown(f))) {
      seen.add(f);
    }
  }
  return Array.from(seen);
}
