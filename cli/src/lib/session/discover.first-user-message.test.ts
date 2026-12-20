import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  scanClaudeSession,
  initClaudeParseState,
  applyClaudeLine,
  finalizeClaudeScan,
  serializeClaudeParserState,
  hydrateClaudeParseState,
  scanCodexSessionResumable,
  parseKimiWireMetricsIncremental,
  readGrokMeta,
} from './discover.js';


let TMP: string;
beforeAll(() => { TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-fum-')); });
afterAll(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {  } });

function write(rel: string, lines: object[]): string {
  const p = path.join(TMP, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  return p;
}

const FULL_FIRST = 'Implement PHNX-3621.\n\nAdd the full first-user-turn field. Verbatim, multi-line.';

describe('Claude scanner captures firstUserMessage (parse-state)', () => {
  it('captures the full first genuine user turn, skipping a synthetic first message', async () => {
    const file = write('claude/session.jsonl', [
      { type: 'user', timestamp: '2026-08-31T00:00:00Z', message: { content: '<command-name>/continue</command-name>' } },
      { type: 'user', timestamp: '2026-08-31T00:00:01Z', message: { content: [{ type: 'text', text: FULL_FIRST }] } },
      { type: 'assistant', timestamp: '2026-08-31T00:00:02Z', message: { id: 'a1', content: [{ type: 'text', text: 'on it' }] } },
    ]);
    const scan = await scanClaudeSession(file);
    expect(scan.firstUserMessage).toBe(FULL_FIRST);
    expect(scan.topic).toBe('Implement PHNX-3621.');
  });

  it('survives an incremental resume — serialize + hydrate keep the first-wins turn', () => {
    const state = initClaudeParseState();
    applyClaudeLine(state, { type: 'user', timestamp: '2026-08-31T00:00:00Z', message: { content: [{ type: 'text', text: FULL_FIRST }] } });
    const blob = serializeClaudeParserState(state, 100);
    expect(blob.firstUserMessage).toBe(FULL_FIRST);
    const resumed = hydrateClaudeParseState(blob);
    applyClaudeLine(resumed, { type: 'user', timestamp: '2026-08-31T00:05:00Z', message: { content: [{ type: 'text', text: 'a much later turn' }] } });
    expect(finalizeClaudeScan(resumed).firstUserMessage).toBe(FULL_FIRST);
  });
});

describe('Codex scanner captures firstUserMessage (rollout parse-state)', () => {
  it('captures the full first user turn from a rollout', async () => {
    const file = write('codex/rollout.jsonl', [
      { type: 'session_meta', payload: { id: 'codex-1', timestamp: '2026-08-31T00:00:00Z', cwd: '/repo' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: FULL_FIRST }] } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] } },
    ]);
    const size = fs.statSync(file).size;
    const { scan } = await scanCodexSessionResumable(file, null, fs.statSync(file).mtimeMs, size);
    expect(scan.firstUserMessage).toBe(FULL_FIRST);
    expect(scan.topic).toBe('Implement PHNX-3621.');
  });
});

describe('Kimi scanner captures firstUserMessage (wire stream, first-wins across resume)', () => {
  it('captures it from wire.jsonl and preserves it on an incremental resume', () => {
    const dir = path.join(TMP, 'kimi', 'session_abc');
    fs.mkdirSync(path.join(dir, 'agents', 'main'), { recursive: true });
    const wire = path.join(dir, 'agents', 'main', 'wire.jsonl');
    fs.writeFileSync(wire, JSON.stringify({ type: 'context.append_message', message: { role: 'user', content: FULL_FIRST } }) + '\n');

    const first = parseKimiWireMetricsIncremental(dir, null);
    expect(first.newState.firstUserMessage).toBe(FULL_FIRST);

    fs.appendFileSync(wire, JSON.stringify({ type: 'context.append_message', message: { role: 'user', content: 'a later turn' } }) + '\n');
    const resumed = parseKimiWireMetricsIncremental(dir, first.newState);
    expect(resumed.newState.firstUserMessage).toBe(FULL_FIRST);
    expect(resumed.messageCount).toBe(2);
  });
});

function writeGrokSession(id: string, history: object[]): string {
  const dir = path.join(TMP, 'grok', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({
    info: { id, cwd: '/repo' },
    created_at: '2026-08-31T00:00:00Z',
    generated_title: 'PHNX-3621 work',
  }));
  fs.writeFileSync(path.join(dir, 'chat_history.jsonl'),
    history.map(l => JSON.stringify(l)).join('\n') + '\n');
  return dir;
}

describe('Grok scanner captures firstUserMessage (bounded chat_history read)', () => {
  it('recovers the first user turn from chat_history.jsonl without the full-file parse', () => {
    const dir = writeGrokSession('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', [
      { type: 'user', content: [{ type: 'text', text: FULL_FIRST }] },
      { type: 'assistant', content: 'ack' },
    ]);

    const result = readGrokMeta(path.join(dir, 'summary.json'));
    expect(result?.meta.firstUserMessage).toBe(FULL_FIRST);
    expect(result?.meta.topic).toBe('PHNX-3621 work');
  });

  it('skips production Grok scaffolding and returns the prompt_index <user_query> turn', () => {
    const genuine = '## Mission\nIndependently design the product-facing compute tier model.';
    const userInfoDump = '<user_info>\nOS Version: linux\nWorkspace Path: /repo\n<rules>never store this dump as the first user turn</rules>\n</user_info>';
    const dir = writeGrokSession('bbbbbbbb-cccc-dddd-eeee-ffffffffffff', [
      { type: 'system', content: 'You are Grok. System prompt.' },
      { type: 'user', content: [{ type: 'text', text: userInfoDump }] },
      {
        type: 'user',
        synthetic_reason: 'system_reminder',
        content: [{ type: 'text', text: '<system-reminder>\nThe following skills are available for use.\n</system-reminder>' }],
      },
      {
        type: 'user',
        prompt_index: 0,
        content: [{ type: 'text', text: `<user_query>\n${genuine}\n</user_query>` }],
      },
      { type: 'assistant', content: 'ack' },
    ]);

    const result = readGrokMeta(path.join(dir, 'summary.json'));
    expect(result?.meta.firstUserMessage).toBe(genuine);
    expect(result?.meta.firstUserMessage).not.toMatch(/<user_info>/i);
    expect(result?.meta.firstUserMessage).not.toMatch(/OS Version/);
    expect(result?.meta.firstUserMessage).not.toMatch(/never store this dump/);
    expect(result?.meta.firstUserMessage).not.toMatch(/<user_query>/i);
  });
});

describe('the index keeps what the person typed: the latest message and the ticket', () => {
  const SUMMARY = 'This session is being continued from a previous conversation that ran out of context. The Codex session ran GPT-6.3.';
  const GOALS = '## Goals (1, ranked)\n### 1. Rush Cloud\nRung 1 (PHNX-4697): call the studio';

  it('Claude: a compaction summary and hook context are neither the latest message nor the ticket', async () => {
    const file = write('claude/typed.jsonl', [
      { type: 'user', timestamp: '2026-12-19T00:00:00Z', message: { content: [{ type: 'text', text: 'Fix ENG-42: the pill padding.' }] } },
      { type: 'user', timestamp: '2026-12-19T00:01:00Z', isCompactSummary: true, message: { content: SUMMARY } },
      { type: 'user', timestamp: '2026-12-19T00:02:00Z', message: { content: [{ type: 'text', text: 'now ship it' }] } },
      { type: 'user', timestamp: '2026-12-19T00:03:00Z', message: { content: GOALS } },
    ]);
    const scan = await scanClaudeSession(file);
    expect(scan.lastUserMessage).toBe('now ship it');
    expect(scan.ticketId).toBe('ENG-42');
  });

  it('Codex: developer instructions are neither the first ask, the latest message nor the ticket', async () => {
    const file = write('codex/typed.jsonl', [
      { type: 'session_meta', payload: { id: 'codex-2', timestamp: '2026-12-19T00:00:00Z', cwd: '/repo' } },
      { type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'You are Codex, an agent based on GPT-6.' }] } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Inspect session activity' }] } },
      { type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: GOALS }] } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'make the page easier to read' }] } },
    ]);
    const size = fs.statSync(file).size;
    const { scan } = await scanCodexSessionResumable(file, null, fs.statSync(file).mtimeMs, size);
    expect(scan.firstUserMessage).toBe('Inspect session activity');
    expect(scan.lastUserMessage).toBe('make the page easier to read');
    expect(scan.ticketId).toBeUndefined();
  });

  it('Claude: a resumed scan keeps the latest typed turn when the appended turns are injected', () => {
    const state = initClaudeParseState();
    applyClaudeLine(state, { type: 'user', timestamp: '2026-12-19T00:00:00Z', message: { content: [{ type: 'text', text: 'Fix ENG-42 please' }] } });
    const resumed = hydrateClaudeParseState(serializeClaudeParserState(state, 100));
    applyClaudeLine(resumed, { type: 'user', timestamp: '2026-12-19T00:01:00Z', isCompactSummary: true, message: { content: SUMMARY } });
    applyClaudeLine(resumed, { type: 'user', timestamp: '2026-12-19T00:02:00Z', message: { content: GOALS } });
    const scan = finalizeClaudeScan(resumed);
    expect(scan.lastUserMessage).toBe('Fix ENG-42 please');
    expect(scan.ticketId).toBe('ENG-42');
  });

  it('Codex: a resumed scan keeps the latest typed turn across an appended developer message', async () => {
    const lines = [
      { type: 'session_meta', payload: { id: 'codex-3', timestamp: '2026-12-19T00:00:00Z', cwd: '/repo' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'first ask' }] } },
    ];
    const file = write('codex/resume.jsonl', lines);
    const first = await scanCodexSessionResumable(file, null, fs.statSync(file).mtimeMs, fs.statSync(file).size);
    fs.appendFileSync(file, [
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'second ask' }] } },
      { type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'You are Codex, an agent based on GPT-6.' }] } },
    ].map(l => JSON.stringify(l)).join('\n') + '\n');
    const resumed = await scanCodexSessionResumable(file, first.newState, fs.statSync(file).mtimeMs, fs.statSync(file).size);
    expect(resumed.mode).toBe('incremental');
    const { scan } = resumed;
    expect(scan.firstUserMessage).toBe('first ask');
    expect(scan.lastUserMessage).toBe('second ask');
    expect(scan.ticketId).toBeUndefined();
  });
});
