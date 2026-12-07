import * as fs from 'fs';
import * as path from 'path';
import { agentResourceDirName } from '../agents.js';
import { getHookShimsDir } from '../state.js';

export const ANTIGRAVITY_HOOK_ENTRY = 'agents-cli';
export const ANTIGRAVITY_HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'] as const;
const TOOL_EVENTS = new Set(['PreToolUse', 'PostToolUse']);
const NATIVE_EVENTS: Record<string, string> = { UserPromptSubmit: 'PreInvocation' };

export function antigravityNativeEvent(event: string): string {
  return NATIVE_EVENTS[event] ?? event;
}

export interface AntigravityPlanHook {
  name: string;
  event: string;
  matcher: string;
  command: string;
  timeout: number;
}

export function antigravityHooksPath(versionHome: string): string {
  return path.join(versionHome, agentResourceDirName('antigravity'), 'hooks.json');
}

export function antigravityAdapterPath(): string {
  return path.join(getHookShimsDir(), 'antigravity-adapter.mjs');
}

export function antigravityPlanPath(): string {
  return path.join(getHookShimsDir(), 'antigravity-plan.json');
}

const ADAPTER_SOURCE = `#!/usr/bin/env node
import fs from 'node:fs';
import { spawn } from 'node:child_process';

const event = process.argv[2];
const planPath = process.argv[3];
const TOOLS = {
  run_command: 'Bash', read_file: 'Read', view_file: 'Read', edit_file: 'Edit',
  replace_file_content: 'Edit', multi_replace_file_content: 'MultiEdit',
  write_to_file: 'Write', write_file: 'Write', grep_search: 'Grep', list_dir: 'LS', find_by_name: 'Glob',
};

let raw = '';
try { raw = fs.readFileSync(0, 'utf-8'); } catch {}
let payload = {};
try { payload = JSON.parse(raw) || {}; } catch {}
if (event === 'UserPromptSubmit' && payload.invocationNum > 0) process.exit(0);
let plan = [];
try { plan = JSON.parse(fs.readFileSync(planPath, 'utf-8')).filter((h) => h.event === event); } catch {}

const call = payload.toolCall || {};
const args = call.args || {};
const toolName = TOOLS[call.name] || call.name || '';
const toolInput = { ...args };
if (args.CommandLine !== undefined) toolInput.command = args.CommandLine;
const file = args.Path ?? args.TargetFile ?? args.AbsolutePath ?? args.FilePath;
if (file !== undefined) toolInput.file_path = file;
if (args.Target !== undefined) toolInput.old_string = args.Target;
if (args.TargetContent !== undefined) toolInput.old_string = args.TargetContent;
if (args.Replacement !== undefined) toolInput.new_string = args.Replacement;
if (args.ReplacementContent !== undefined) toolInput.new_string = args.ReplacementContent;
if (args.CodeContent !== undefined) toolInput.content = args.CodeContent;
if (args.Query !== undefined) toolInput.pattern = args.Query;

const claude = {
  ...payload,
  session_id: payload.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID,
  transcript_path: payload.transcriptPath,
  cwd: payload.cwd || process.cwd(),
  hook_event_name: event,
  ...(call.name ? { tool_name: toolName, tool_input: toolInput } : {}),
  ...(payload.lastUserInput !== undefined ? { prompt: payload.lastUserInput } : {}),
  ...(event === 'Stop' ? { stop_hook_active: !!payload.continuationActive } : {}),
};
const input = JSON.stringify(claude);

function matches(matcher) {
  if (!matcher || matcher === '*') return true;
  try { return new RegExp('^(?:' + matcher + ')$').test(toolName); } catch { return matcher === toolName; }
}

function run(hook) {
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-c', hook.command], {
      env: { ...process.env, AGENTS_HOOK_HARNESS: 'antigravity' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), hook.timeout * 1000);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', () => { clearTimeout(timer); resolve({ code: 1, out, err }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function blockReason(result) {
  if (result.code === 2) return (result.err || result.out).trim() || 'Blocked by hook';
  if (result.code !== 0) return null;
  let parsed;
  try { parsed = JSON.parse(result.out.trim()); } catch { return null; }
  const specific = parsed && parsed.hookSpecificOutput;
  if (specific && specific.permissionDecision === 'deny') return specific.permissionDecisionReason || parsed.reason || 'Blocked by hook';
  if (parsed && (parsed.decision === 'block' || parsed.decision === 'deny')) return parsed.reason || 'Blocked by hook';
  return null;
}

const hooks = plan.filter((h) => !call.name || matches(h.matcher));
const results = await Promise.all(hooks.map(run));
const reasons = [];
results.forEach((r, i) => {
  const reason = blockReason(r);
  if (reason) reasons.push(reason);
  else if (r.code !== 0 && r.err.trim()) process.stderr.write(hooks[i].name + ': ' + r.err.trim() + '\\n');
});
if (reasons.length > 0 && event === 'PreToolUse') {
  process.stdout.write(JSON.stringify({ decision: 'deny', reason: reasons.join('\\n') }) + '\\n');
} else if (reasons.length > 0) {
  process.stderr.write(reasons.join('\\n') + '\\n');
}
process.exit(0);
`;

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function antigravityDispatchCommand(event: string): string {
  return `node ${shellQuote(antigravityAdapterPath())} ${event} ${shellQuote(antigravityPlanPath())}`;
}

function readHooksFile(hooksPath: string): Record<string, unknown> | 'unparseable' | null {
  if (!fs.existsSync(hooksPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(hooksPath, 'utf-8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : 'unparseable';
  } catch {
    return 'unparseable';
  }
}

export function writeAntigravityHooks(versionHome: string, plan: AntigravityPlanHook[]): string[] {
  const hooksPath = antigravityHooksPath(versionHome);
  const existing = readHooksFile(hooksPath);
  if (existing === 'unparseable') return [`Failed to parse ${hooksPath}; left it untouched`];
  const config = existing ?? {};

  const events = ANTIGRAVITY_HOOK_EVENTS.filter((event) => plan.some((h) => h.event === event));
  if (events.length === 0) {
    if (!(ANTIGRAVITY_HOOK_ENTRY in config)) return [];
    delete config[ANTIGRAVITY_HOOK_ENTRY];
  } else {
    const entry: Record<string, unknown> = {};
    for (const event of events) {
      const timeout = Math.max(...plan.filter((h) => h.event === event).map((h) => h.timeout)) + 5;
      const hook = { type: 'command', command: antigravityDispatchCommand(event), timeout };
      entry[antigravityNativeEvent(event)] = TOOL_EVENTS.has(event) ? [{ matcher: '*', hooks: [hook] }] : [hook];
    }
    config[ANTIGRAVITY_HOOK_ENTRY] = entry;
  }

  try {
    fs.mkdirSync(getHookShimsDir(), { recursive: true });
    fs.writeFileSync(antigravityAdapterPath(), ADAPTER_SOURCE, { mode: 0o755 });
    fs.writeFileSync(antigravityPlanPath(), JSON.stringify(plan, null, 2) + '\n');
    fs.mkdirSync(path.dirname(hooksPath), { recursive: true });
    fs.writeFileSync(hooksPath, JSON.stringify(config, null, 2) + '\n');
  } catch (err) {
    return [`Failed to write antigravity hooks: ${(err as Error).message}`];
  }
  return [];
}

export interface AntigravityWiring {
  hooksPath: string;
  missing: boolean;
  unparseable: boolean;
  wired: (hook: Omit<AntigravityPlanHook, 'timeout'>) => boolean;
}

export function readAntigravityWiring(versionHome: string): AntigravityWiring {
  const hooksPath = antigravityHooksPath(versionHome);
  const config = readHooksFile(hooksPath);
  if (config === null || config === 'unparseable') {
    return { hooksPath, missing: config === null, unparseable: config === 'unparseable', wired: () => false };
  }
  const entry = config[ANTIGRAVITY_HOOK_ENTRY];
  const dispatched = new Set<string>();
  if (entry && typeof entry === 'object') {
    for (const event of ANTIGRAVITY_HOOK_EVENTS) {
      const list = (entry as Record<string, unknown>)[antigravityNativeEvent(event)];
      if (!Array.isArray(list)) continue;
      const commands = list.flatMap((item: { command?: unknown; hooks?: Array<{ command?: unknown }> }) =>
        Array.isArray(item?.hooks) ? item.hooks.map((h) => h?.command) : [item?.command]);
      if (commands.includes(antigravityDispatchCommand(event))) dispatched.add(event);
    }
  }
  let plan: AntigravityPlanHook[] = [];
  try {
    plan = JSON.parse(fs.readFileSync(antigravityPlanPath(), 'utf-8'));
  } catch {  }
  return {
    hooksPath,
    missing: false,
    unparseable: false,
    wired: (hook) =>
      dispatched.has(hook.event) &&
      fs.existsSync(antigravityAdapterPath()) &&
      plan.some((p) => p.event === hook.event && p.matcher === hook.matcher && p.command === hook.command),
  };
}
