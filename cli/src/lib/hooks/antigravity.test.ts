import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import {
  ANTIGRAVITY_HOOK_ENTRY,
  antigravityAdapterPath,
  antigravityHooksPath,
  antigravityPlanPath,
  readAntigravityWiring,
  writeAntigravityHooks,
  type AntigravityPlanHook,
} from './antigravity.js';

let tmp: string;
let versionHome: string;
const savedShims = process.env.AGENTS_HOOK_SHIMS_DIR;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hooks-'));
  versionHome = path.join(tmp, 'home');
  process.env.AGENTS_HOOK_SHIMS_DIR = path.join(tmp, 'shims');
});

afterEach(() => {
  if (savedShims === undefined) delete process.env.AGENTS_HOOK_SHIMS_DIR;
  else process.env.AGENTS_HOOK_SHIMS_DIR = savedShims;
  fs.rmSync(tmp, { recursive: true, force: true });
});

function script(name: string, body: string): string {
  const p = path.join(tmp, name);
  fs.writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return p;
}

const AGY_PRE_TOOL = {
  conversationId: 'c0ffee00-0000-4000-8000-000000000001',
  transcriptPath: '/x/brain/c0ffee00/.system_generated/logs/transcript_full.jsonl',
  cwd: '/tmp/work',
  hookEventName: 'PreToolUse',
  toolCall: { name: 'run_command', id: 't1', args: { CommandLine: 'rm -rf /tmp/work/x', WaitMsBeforeAsync: 500 } },
};

function dispatch(event: string, payload: unknown): { stdout: string; stderr: string; status: number | null } {
  const res = spawnSync(process.execPath, [antigravityAdapterPath(), event, antigravityPlanPath()], {
    input: JSON.stringify(payload),
    encoding: 'utf-8',
  });
  return { stdout: res.stdout, stderr: res.stderr, status: res.status };
}

describe('antigravity hooks.json', () => {
  it('merges its named entry and leaves other owners alone', () => {
    const hooksPath = antigravityHooksPath(versionHome);
    fs.mkdirSync(path.dirname(hooksPath), { recursive: true });
    const orca = { Stop: [{ type: 'command', command: 'orca.sh', timeout: 10 }] };
    fs.writeFileSync(hooksPath, JSON.stringify({ 'orca-status': orca }));

    const plan: AntigravityPlanHook[] = [
      { name: 'guard', event: 'PreToolUse', matcher: 'Bash', command: '/bin/true', timeout: 10 },
      { name: 'start', event: 'SessionStart', matcher: '', command: '/bin/true', timeout: 5 },
    ];
    expect(writeAntigravityHooks(versionHome, plan)).toEqual([]);

    const written = JSON.parse(fs.readFileSync(hooksPath, 'utf-8'));
    expect(written['orca-status']).toEqual(orca);
    expect(Object.keys(written[ANTIGRAVITY_HOOK_ENTRY]).sort()).toEqual(['PreToolUse', 'SessionStart']);
    expect(written[ANTIGRAVITY_HOOK_ENTRY].PreToolUse[0].matcher).toBe('*');
    expect(written[ANTIGRAVITY_HOOK_ENTRY].SessionStart[0].type).toBe('command');

    const wiring = readAntigravityWiring(versionHome);
    expect(wiring.wired(plan[0])).toBe(true);
    expect(wiring.wired({ ...plan[0], command: '/bin/other' })).toBe(false);

    expect(writeAntigravityHooks(versionHome, [])).toEqual([]);
    const cleared = JSON.parse(fs.readFileSync(hooksPath, 'utf-8'));
    expect(cleared).toEqual({ 'orca-status': orca });
  });

  it('registers prompt hooks under PreInvocation, the event agy fires for a prompt', () => {
    const plan: AntigravityPlanHook[] = [
      { name: 'prompt', event: 'UserPromptSubmit', matcher: '', command: '/bin/true', timeout: 5 },
    ];
    expect(writeAntigravityHooks(versionHome, plan)).toEqual([]);
    const written = JSON.parse(fs.readFileSync(antigravityHooksPath(versionHome), 'utf-8'));
    expect(Object.keys(written[ANTIGRAVITY_HOOK_ENTRY])).toEqual(['PreInvocation']);
    expect(readAntigravityWiring(versionHome).wired(plan[0])).toBe(true);
  });

  it('refuses to overwrite an unparseable hooks.json', () => {
    const hooksPath = antigravityHooksPath(versionHome);
    fs.mkdirSync(path.dirname(hooksPath), { recursive: true });
    fs.writeFileSync(hooksPath, '{ not json');
    expect(writeAntigravityHooks(versionHome, [])[0]).toMatch(/Failed to parse/);
    expect(fs.readFileSync(hooksPath, 'utf-8')).toBe('{ not json');
  });
});

describe('antigravity dispatcher', () => {
  it('turns an exit-2 guard into the deny JSON agy honors', () => {
    const guard = script('guard.sh', 'echo "rm is blocked" >&2; exit 2');
    writeAntigravityHooks(versionHome, [
      { name: 'guard', event: 'PreToolUse', matcher: 'Bash', command: guard, timeout: 10 },
    ]);
    const res = dispatch('PreToolUse', AGY_PRE_TOOL);
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual({ decision: 'deny', reason: 'rm is blocked' });
  });

  it('hands hooks a Claude-shaped payload', () => {
    const out = path.join(tmp, 'seen.json');
    const capture = script('capture.sh', `cat > ${out}`);
    writeAntigravityHooks(versionHome, [
      { name: 'capture', event: 'PreToolUse', matcher: 'Bash|Write', command: capture, timeout: 10 },
    ]);
    const res = dispatch('PreToolUse', AGY_PRE_TOOL);
    expect(res.stdout).toBe('');
    const seen = JSON.parse(fs.readFileSync(out, 'utf-8'));
    expect(seen).toMatchObject({
      session_id: AGY_PRE_TOOL.conversationId,
      transcript_path: AGY_PRE_TOOL.transcriptPath,
      cwd: '/tmp/work',
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'rm -rf /tmp/work/x' },
    });
  });

  it('runs prompt hooks once per turn, on the first model invocation', () => {
    const out = path.join(tmp, 'prompts.jsonl');
    const capture = script('capture.sh', `cat >> ${out}; echo >> ${out}`);
    writeAntigravityHooks(versionHome, [
      { name: 'capture', event: 'UserPromptSubmit', matcher: '', command: capture, timeout: 10 },
    ]);
    const invocation = (invocationNum: number) => ({
      conversationId: AGY_PRE_TOOL.conversationId,
      cwd: '/tmp/work',
      hookEventName: 'PreInvocation',
      invocationNum,
      lastUserInput: 'Create odds.txt with the odd numbers from 1 to 19.',
    });
    dispatch('UserPromptSubmit', invocation(0));
    dispatch('UserPromptSubmit', invocation(1));
    dispatch('UserPromptSubmit', invocation(2));
    const seen = fs.readFileSync(out, 'utf-8').trim().split('\n').map((l) => JSON.parse(l));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      session_id: AGY_PRE_TOOL.conversationId,
      hook_event_name: 'UserPromptSubmit',
      prompt: 'Create odds.txt with the odd numbers from 1 to 19.',
    });
  });

  it('skips hooks whose matcher names another tool', () => {
    const guard = script('guard.sh', 'exit 2');
    writeAntigravityHooks(versionHome, [
      { name: 'guard', event: 'PreToolUse', matcher: 'Edit', command: guard, timeout: 10 },
    ]);
    expect(dispatch('PreToolUse', AGY_PRE_TOOL).stdout).toBe('');
  });

  it('honors a Claude JSON deny and ignores a passing hook', () => {
    const deny = script('deny.sh', `echo '{"hookSpecificOutput":{"permissionDecision":"deny","permissionDecisionReason":"no edits"}}'`);
    const pass = script('pass.sh', 'exit 0');
    writeAntigravityHooks(versionHome, [
      { name: 'pass', event: 'PreToolUse', matcher: '', command: pass, timeout: 10 },
      { name: 'deny', event: 'PreToolUse', matcher: 'Edit', command: deny, timeout: 10 },
    ]);
    const edit = { ...AGY_PRE_TOOL, toolCall: { name: 'edit_file', id: 't2', args: { Path: '/a', Target: 'x', Replacement: 'y' } } };
    expect(JSON.parse(dispatch('PreToolUse', edit).stdout)).toEqual({ decision: 'deny', reason: 'no edits' });
  });
});
