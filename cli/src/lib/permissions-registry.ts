import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'yaml';
import * as TOML from 'smol-toml';
import type { AgentId, PermissionSet } from './types.js';


export const GROK_TOOL_BY_CANONICAL: Record<string, string | undefined> = {
  bash: 'bash',
  read: 'read',
  write: 'edit',
  grep: 'grep',
  webfetch: 'webfetch',
};


export const CANONICAL_TO_OPENCLAW_TOOL: Record<string, string> = {
  bash: 'exec',
  read: 'read',
  write: 'write',
  edit: 'write',
  webfetch: 'web_fetch',
  websearch: 'web_search',
};

export const ANTIGRAVITY_ACTION_BY_TOOL: Record<string, string | undefined> = {
  bash: 'command',
  read: 'read_file',
  write: 'write_file',
  webfetch: 'read_url',
};

function invertFirstWins(forward: Record<string, string | undefined>): Record<string, string> {

  const out: Record<string, string> = {};
  for (const [canonical, native] of Object.entries(forward)) {
    if (!native) continue;
    if (!(native in out)) out[native] = canonical;
  }
  return out;
}

const CANONICAL_BY_GROK_TOOL = invertFirstWins(GROK_TOOL_BY_CANONICAL);
const CANONICAL_BY_OPENCLAW_TOOL = invertFirstWins(CANONICAL_TO_OPENCLAW_TOOL);
const CANONICAL_BY_ANTIGRAVITY_ACTION = invertFirstWins(ANTIGRAVITY_ACTION_BY_TOOL);

export const CODEX_RULES_FILENAME = 'agents-deny.rules';
export const CODEX_ASK_RULES_FILENAME = 'agents-ask.rules';

const CANONICAL_TOOL_CASE: Record<string, string> = {
  bash: 'Bash',
  read: 'Read',
  write: 'Write',
  edit: 'Edit',
  grep: 'Grep',
  glob: 'Glob',
  notebookedit: 'NotebookEdit',
  webfetch: 'WebFetch',
  websearch: 'WebSearch',
  mcp: 'Mcp',
  subagent: 'Subagent',
  skill: 'Skill',
};

function titleCaseTool(lower: string): string {
  return CANONICAL_TOOL_CASE[lower] ?? lower;
}

function denormalizeBashPattern(pattern: string): string {
  if (pattern === '*' || pattern === '**') return '*';
  if (pattern.endsWith(' *')) return `${pattern.slice(0, -2)}:*`;
  return pattern;
}

function canonicalRule(lowerTool: string, pattern: string | null): string {
  const tool = titleCaseTool(lowerTool);
  if (pattern === null) return lowerTool === 'bash' ? 'Bash(*)' : `${tool}(**)`;
  return `${tool}(${pattern})`;
}

function permissionSet(allow: string[], deny: string[], ask: string[] = []): PermissionSet | null {
  const uniqueAllow = [...new Set(allow)];
  const uniqueDeny = [...new Set(deny)];
  const uniqueAsk = [...new Set(ask)];
  if (uniqueAllow.length === 0 && uniqueDeny.length === 0 && uniqueAsk.length === 0) return null;
  return {
    name: 'exported',
    allow: uniqueAllow,
    ...(uniqueDeny.length ? { deny: uniqueDeny } : {}),
    ...(uniqueAsk.length ? { ask: uniqueAsk } : {}),
  };
}


export function stripJsonComments(content: string): string {
  // Strip comments only outside strings so schema and MCP URLs survive JSONC parsing.
  let result = '';
  let inString = false;
  let escape = false;
  let i = 0;

  while (i < content.length) {
    const char = content[i];
    const next = content[i + 1];

    if (escape) {
      result += char;
      escape = false;
      i++;
      continue;
    }

    if (char === '\\' && inString) {
      result += char;
      escape = true;
      i++;
      continue;
    }

    if (char === '"') {
      inString = !inString;
      result += char;
      i++;
      continue;
    }

    if (!inString) {
      if (char === '/' && next === '/') {
        while (i < content.length && content[i] !== '\n') {
          i++;
        }
        continue;
      }
      if (char === '/' && next === '*') {
        i += 2;
        while (i < content.length && !(content[i] === '*' && content[i + 1] === '/')) {
          i++;
        }
        i += 2;
        continue;
      }
    }

    result += char;
    i++;
  }

  return result;
}

function readJson(configPath: string): Record<string, unknown> | null {
  if (!fs.existsSync(configPath)) return null;
  try {
    const raw = fs.readFileSync(configPath, 'utf-8');
    const parsed = JSON.parse(configPath.endsWith('.jsonc') ? stripJsonComments(raw) : raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function readYaml(configPath: string): Record<string, unknown> | null {
  if (!fs.existsSync(configPath)) return null;
  try {
    const parsed = yaml.parse(fs.readFileSync(configPath, 'utf-8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function readToml(configPath: string): Record<string, unknown> | null {
  if (!fs.existsSync(configPath)) return null;
  try {
    return TOML.parse(fs.readFileSync(configPath, 'utf-8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function existingOr(preferred: string, alternate: string): string {
  return !fs.existsSync(preferred) && fs.existsSync(alternate) ? alternate : preferred;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

function convertCodexRulesByDecision(content: string, wanted: 'forbidden' | 'prompt'): string[] {
  const rules: string[] = [];
  const marker = 'prefix_rule';
  let searchFrom = 0;
  while (searchFrom < content.length) {
    const start = content.indexOf(marker, searchFrom);
    if (start < 0) break;
    const open = content.indexOf('(', start + marker.length);
    if (open < 0) break;
    const bodyEnd = findMatchingCloser(content, open, '(', ')');
    if (bodyEnd < 0) {
      searchFrom = open + 1;
      continue;
    }
    const body = content.slice(open + 1, bodyEnd);
    searchFrom = bodyEnd + 1;

    const decision = body.match(/decision\s*=\s*"((?:\\.|[^"\\])*)"/);
    if (!decision || decision[1] !== wanted) continue;

    const patternKw = body.search(/pattern\s*=/);
    if (patternKw < 0) continue;
    const arrayStart = body.indexOf('[', patternKw);
    if (arrayStart < 0) continue;
    const arrayEnd = findMatchingCloser(body, arrayStart, '[', ']');
    if (arrayEnd < 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.slice(arrayStart, arrayEnd + 1));
    } catch {
      continue;
    }
    if (!Array.isArray(parsed)) continue;
    const parts = parsed.filter((p): p is string => typeof p === 'string' && p.length > 0);
    if (parts.length === 0) continue;
    rules.push(`Bash(${parts.join(' ')}:*)`);
  }
  return rules;
}

function findMatchingCloser(source: string, openIdx: number, open: string, close: string): number {
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = openIdx; i < source.length; i++) {
    const c = source[i];
    if (inString) {
      if (escape) {
        escape = false;
        continue;
      }
      if (c === '\\') {
        escape = true;
        continue;
      }
      if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      continue;
    }
    if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function readCodexRulesFile(configPath: string, filename: string, decision: 'forbidden' | 'prompt'): string[] {
  const rulesPath = path.join(path.dirname(configPath), 'rules', filename);
  if (!fs.existsSync(rulesPath)) return [];
  try {
    return convertCodexRulesByDecision(fs.readFileSync(rulesPath, 'utf-8'), decision);
  } catch {
    return [];
  }
}

function readCodexDenyRules(configPath: string): string[] {
  return readCodexRulesFile(configPath, CODEX_RULES_FILENAME, 'forbidden');
}

function readCodexAskRules(configPath: string): string[] {
  return readCodexRulesFile(configPath, CODEX_ASK_RULES_FILENAME, 'prompt');
}

function droidAskRules(config: Record<string, unknown>): string[] {
  const block = config.permissionRules;
  if (!block || typeof block !== 'object' || Array.isArray(block)) return [];
  const rules = (block as { rules?: unknown }).rules;
  if (!Array.isArray(rules)) return [];
  const ask: string[] = [];
  for (const rule of rules) {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) continue;
    const r = rule as { decision?: unknown; match?: { prefix?: unknown } };
    if (r.decision !== 'ask') continue;
    const prefix = r.match?.prefix;
    if (!Array.isArray(prefix) || prefix.length === 0) continue;
    if (!prefix.every((part): part is string => typeof part === 'string' && part.length > 0)) continue;
    ask.push(`Bash(${prefix.join(' ')}:*)`);
  }
  return ask;
}


interface PermissionTarget {
  home(home: string): string;
  project?: (cwd: string) => string;
  toCanonical(configPath: string): PermissionSet | null;
  lossyBecause: string;
  altSuffixes?: string[];
  ask: true | { reason: string };
}

export const PERMISSION_TARGETS: Partial<Record<AgentId, PermissionTarget>> = {
  claude: {
    home: (h) => path.join(h, '.claude', 'settings.json'),
    project: (cwd) => path.join(cwd, '.claude', 'settings.json'),
    lossyBecause: 'canonical Write(...) is written as Edit(...), so it reads back as Edit',
    ask: true,
    toCanonical(configPath) {
      const config = readJson(configPath);
      const perms = config?.permissions;
      if (!perms || typeof perms !== 'object' || Array.isArray(perms)) return null;
      const p = perms as Record<string, unknown>;
      const set = permissionSet(stringList(p.allow), stringList(p.deny), stringList(p.ask));
      const dirs = stringList(p.additionalDirectories);
      if (set && dirs.length) set.additionalDirectories = dirs;
      return set;
    },
  },

  opencode: {
    home: (h) => existingOr(
      path.join(h, '.config', 'opencode', 'opencode.jsonc'),
      path.join(h, '.config', 'opencode', 'opencode.json'),
    ),
    project: (cwd) => existingOr(path.join(cwd, 'opencode.jsonc'), path.join(cwd, 'opencode.json')),
    altSuffixes: [
      path.join('.config', 'opencode', 'opencode.jsonc'),
      path.join('.config', 'opencode', 'opencode.json'),
      'opencode.jsonc',
      'opencode.json',
    ],
    lossyBecause: 'OpenCode gates Bash only, so non-Bash rules were never written',
    ask: true,
    toCanonical(configPath) {
      const config = readJson(configPath);
      const permission = config?.permission;
      if (!permission || typeof permission !== 'object' || Array.isArray(permission)) return null;
      const bash = (permission as Record<string, unknown>).bash;
      if (!bash || typeof bash !== 'object' || Array.isArray(bash)) return null;
      const allow: string[] = [];
      const deny: string[] = [];
      const ask: string[] = [];
      for (const [pattern, action] of Object.entries(bash as Record<string, unknown>)) {
        if (action === 'allow') allow.push(`Bash(${pattern})`);
        else if (action === 'deny') deny.push(`Bash(${pattern})`);
        else if (action === 'ask') ask.push(`Bash(${pattern})`);
      }
      return permissionSet(allow, deny, ask);
    },
  },

  codex: {
    home: (h) => path.join(h, '.codex', 'config.toml'),
    project: (cwd) => path.join(cwd, '.codex', 'config.toml'),
    lossyBecause:
      'sandbox mode widens into representative blanket grants; deny round-trips from agents-deny.rules and ask from agents-ask.rules, both as Bash(prefix:*)',
    ask: true,
    toCanonical(configPath) {
      const config = readToml(configPath);
      const allow: string[] = [];
      if (config) {
        const sandboxMode = config.sandbox_mode;
        if (config.approval_policy === 'never' || sandboxMode === 'danger-full-access') {
          allow.push('Bash(*)', 'Read(**)', 'Write(**)', 'Edit(**)');
        } else if (sandboxMode === 'workspace-write') {
          allow.push('Bash(*)', 'Read(**)');
        }
        const sw = config.sandbox_workspace_write;
        if (sw && typeof sw === 'object' && !Array.isArray(sw) && (sw as Record<string, unknown>).network_access) {
          allow.push('WebSearch(*)', 'WebFetch(*)');
        }
      }
      return permissionSet(allow, readCodexDenyRules(configPath), readCodexAskRules(configPath));
    },
  },

  cursor: {
    home: (h) => path.join(h, '.cursor', 'cli-config.json'),
    lossyBecause: 'canonical Bash reads back from Shell(...) and Edit was written as Write(...)',
    ask: { reason: 'Cursor permissions are allow and deny lists; cli-config.json has no ask list' },
    toCanonical(configPath) {
      const config = readJson(configPath);
      const perms = config?.permissions;
      if (!perms || typeof perms !== 'object' || Array.isArray(perms)) return null;
      const p = perms as Record<string, unknown>;
      const back = (rule: string): string =>
        rule.startsWith('Shell') ? rule.replace(/^Shell/, 'Bash') : rule;
      return permissionSet(stringList(p.allow).map(back), stringList(p.deny).map(back));
    },
  },

  antigravity: {
    home: (h) => path.join(h, '.gemini', 'antigravity-cli', 'settings.json'),
    lossyBecause: 'only command/read_file/write_file/read_url map, so other canonical tools were never written',
    ask: true,
    toCanonical(configPath) {
      const config = readJson(configPath);
      const perms = config?.permissions;
      if (!perms || typeof perms !== 'object' || Array.isArray(perms)) return null;
      const p = perms as Record<string, unknown>;
      const back = (entries: string[]): string[] => {
        const out: string[] = [];
        for (const entry of entries) {
          const m = entry.match(/^(\w+)\((.*)\)$/);
          if (!m) continue;
          const lowerTool = CANONICAL_BY_ANTIGRAVITY_ACTION[m[1]];
          if (!lowerTool) continue;
          const pattern = lowerTool === 'bash' ? denormalizeBashPattern(m[2]) : m[2];
          out.push(canonicalRule(lowerTool, pattern));
        }
        return out;
      };
      return permissionSet(back(stringList(p.allow)), back(stringList(p.deny)), back(stringList(p.ask)));
    },
  },

  grok: {
    home: (h) => path.join(h, '.grok', 'config.toml'),
    lossyBecause: 'canonical Write is written as Grok `edit`, so it reads back as Edit',
    ask: true,
    toCanonical(configPath) {
      const config = readToml(configPath);
      const permission = config?.permission;
      if (!permission || typeof permission !== 'object' || Array.isArray(permission)) return null;
      const rules = (permission as Record<string, unknown>).rules;
      if (!Array.isArray(rules)) return null;
      const allow: string[] = [];
      const deny: string[] = [];
      const ask: string[] = [];
      for (const rule of rules) {
        if (!rule || typeof rule !== 'object' || Array.isArray(rule)) continue;
        const r = rule as { action?: unknown; tool?: unknown; pattern?: unknown };
        if (typeof r.tool !== 'string') continue;
        const lowerTool = CANONICAL_BY_GROK_TOOL[r.tool];
        if (!lowerTool) continue;
        const raw = typeof r.pattern === 'string' ? r.pattern : null;
        const pattern = raw === null ? null : lowerTool === 'bash' ? denormalizeBashPattern(raw) : raw;
        const canonical = canonicalRule(lowerTool, pattern);
        if (r.action === 'deny') deny.push(canonical);
        else if (r.action === 'ask') ask.push(canonical);
        else if (r.action === 'allow') allow.push(canonical);
      }
      return permissionSet(allow, deny, ask);
    },
  },

  kimi: {
    home: (h) => path.join(h, '.kimi-code', 'config.toml'),
    lossyBecause: 'each Bash arg-glob was written as two picomatch patterns, which collapse back to one rule',
    ask: true,
    toCanonical(configPath) {
      const config = readToml(configPath);
      const permission = config?.permission;
      if (!permission || typeof permission !== 'object' || Array.isArray(permission)) return null;
      const rules = (permission as Record<string, unknown>).rules;
      if (!Array.isArray(rules)) return null;
      const allow: string[] = [];
      const deny: string[] = [];
      const ask: string[] = [];
      for (const rule of rules) {
        if (!rule || typeof rule !== 'object' || Array.isArray(rule)) continue;
        const r = rule as { decision?: unknown; pattern?: unknown };
        if (typeof r.pattern !== 'string') continue;
        const canonical = kimiPatternToCanonical(r.pattern);
        if (!canonical) continue;
        if (r.decision === 'deny') deny.push(canonical);
        else if (r.decision === 'ask') ask.push(canonical);
        else if (r.decision === 'allow') allow.push(canonical);
      }
      return permissionSet(allow, deny, ask);
    },
  },

  droid: {
    home: (h) => path.join(h, '.factory', 'settings.json'),
    lossyBecause: 'Droid gates shell commands only, so non-Bash rules were never written',
    ask: true,
    toCanonical(configPath) {
      const config = readJson(configPath);
      if (!config) return null;
      const back = (commands: string[]): string[] =>
        commands.map((c) => (c === '*' ? 'Bash(*)' : `Bash(${denormalizeBashPattern(c)})`));
      return permissionSet(
        back(stringList(config.commandAllowlist)),
        back(stringList(config.commandDenylist)),
        droidAskRules(config),
      );
    },
  },

  copilot: {
    home: (h) => path.join(h, '.copilot', 'permissions-config.json'),
    lossyBecause: 'approvals are per working directory and read/write are whole-tool kinds with no path',
    ask: { reason: 'Copilot stores pre-approved tool_approvals only; there is no per-rule ask list' },
    toCanonical(configPath) {
      const config = readJson(configPath);
      const locations = config?.locations;
      if (!locations || typeof locations !== 'object' || Array.isArray(locations)) return null;
      const allow: string[] = [];
      for (const location of Object.values(locations as Record<string, unknown>)) {
        if (!location || typeof location !== 'object' || Array.isArray(location)) continue;
        const approvals = (location as Record<string, unknown>).tool_approvals;
        if (!Array.isArray(approvals)) continue;
        for (const approval of approvals) {
          if (!approval || typeof approval !== 'object' || Array.isArray(approval)) continue;
          const a = approval as { kind?: unknown; commandIdentifiers?: unknown; serverName?: unknown; toolName?: unknown };
          if (a.kind === 'commands') {
            for (const id of stringList(a.commandIdentifiers)) allow.push(`Bash(${id})`);
          } else if (a.kind === 'read') {
            allow.push('Read(**)');
          } else if (a.kind === 'write') {
            allow.push('Write(**)');
          } else if (a.kind === 'mcp' && typeof a.serverName === 'string') {
            allow.push(`Mcp(${typeof a.toolName === 'string' ? `${a.serverName}.${a.toolName}` : a.serverName})`);
          }
        }
      }
      return permissionSet(allow, []);
    },
  },


  openclaw: {
    home: (h) => path.join(h, '.openclaw', 'openclaw.json'),
    lossyBecause: 'OpenClaw gates whole tools, so only blanket rules were written and all read back as blanket',
    ask: { reason: 'OpenClaw ask is an exec mode (allowlist on miss), not a per-command ask rule' },
    toCanonical(configPath) {
      const config = readJson(configPath);
      const tools = config?.tools;
      if (!tools || typeof tools !== 'object' || Array.isArray(tools)) return null;
      const t = tools as Record<string, unknown>;
      const back = (ids: string[]): string[] =>
        ids.flatMap((id) => {
          const lowerTool = CANONICAL_BY_OPENCLAW_TOOL[id];
          return lowerTool ? [canonicalRule(lowerTool, null)] : [];
        });
      return permissionSet(back(stringList(t.alsoAllow)), back(stringList(t.deny)));
    },
  },

  hermes: {
    home: (h) => path.join(h, '.hermes', 'config.yaml'),
    lossyBecause: 'Hermes gates shell commands only, so non-Bash rules were never written',
    ask: { reason: 'Hermes has a global approvals mode plus allow and deny lists, not a per-command ask list' },
    toCanonical(configPath) {
      const config = readYaml(configPath);
      if (!config) return null;
      const approvals = config.approvals;
      const denyList = approvals && typeof approvals === 'object' && !Array.isArray(approvals)
        ? stringList((approvals as Record<string, unknown>).deny)
        : [];
      const back = (commands: string[]): string[] =>
        commands.map((c) => (c === '*' ? 'Bash(*)' : `Bash(${denormalizeBashPattern(c)})`));
      return permissionSet(back(stringList(config.command_allowlist)), back(denyList));
    },
  },
};

function kimiPatternToCanonical(pattern: string): string | null {
  const m = pattern.match(/^([\w-]+)\((.*)\)$/);
  if (!m) {
    const lower = pattern.toLowerCase();
    return lower in CANONICAL_TOOL_CASE ? canonicalRule(lower, null) : pattern;
  }
  const lowerTool = m[1].toLowerCase();
  let arg = m[2];
  if (lowerTool === 'bash') {
    if (arg.endsWith('*/**')) arg = arg.slice(0, -'*/**'.length) + ':*';
    else if (arg.endsWith('*')) arg = arg.slice(0, -1) + ':*';
    if (arg === ':*') return 'Bash(*)';
  }
  return canonicalRule(lowerTool, arg);
}

export function readCanonicalPermissions(
  agent: AgentId,
  scope: 'user' | 'project' = 'user',
  cwd?: string,
  home?: string,
): PermissionSet | null {
  const target = PERMISSION_TARGETS[agent];
  if (!target) return null;
  if (scope === 'project') {
    if (!target.project) return null;
    return target.toCanonical(target.project(cwd ?? process.cwd()));
  }
  return target.toCanonical(target.home(home ?? os.homedir()));
}
