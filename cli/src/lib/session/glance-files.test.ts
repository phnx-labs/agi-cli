import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { claudeSubagentFiles, materializeInlineImages, readSessionSubagents, resolvedSubAgentCount, SUBAGENT_PROMPT_MAX_CHARS } from './glance-files.js';
import type { SessionEvent } from '@phnx-labs/sessions-cli/reader';
import Database from '../sqlite.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'glance-files-'));

function sessionWith(name: string): string {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'session.jsonl');
  fs.writeFileSync(file, '');
  return file;
}

function toolLine(id: string): string {
  return JSON.stringify({
    type: 'assistant',
    timestamp: '2026-10-02T00:00:00.000Z',
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: 'a.ts' } }] },
  }) + '\n';
}

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
});

describe('subagent counts', () => {
  it('keeps the tool-call count when this session has no subagent transcripts', () => {
    expect(resolvedSubAgentCount(undefined, 4)).toBe(4);
    expect(resolvedSubAgentCount([], 4)).toBe(4);
    const file = sessionWith('empty');
    fs.mkdirSync(path.join(path.dirname(file), 'session', 'subagents'), { recursive: true });
    expect(claudeSubagentFiles(file)).toEqual([]);
    expect(resolvedSubAgentCount(claudeSubagentFiles(file), 6)).toBe(6);
  });

  it('counts this session\'s own transcripts, and a growing child is folded in bounded reads', () => {
    const file = sessionWith('kids');
    const dir = path.join(path.dirname(file), 'session', 'subagents');
    fs.mkdirSync(dir, { recursive: true });
    const child = path.join(dir, 'agent-reviewer.jsonl');
    const line = toolLine('toolu_1');
    const total = Math.ceil((300 * 1024) / Buffer.byteLength(line));
    fs.writeFileSync(child, line.repeat(total));
    fs.writeFileSync(child.replace(/\.jsonl$/, '.meta.json'), JSON.stringify({
      agentType: 'code-reviewer', description: 'Review PR 1',
    }));

    const first = readSessionSubagents(file, false, [], 1_000)!;
    expect(first).toHaveLength(1);
    expect(first[0].agentType).toBe('code-reviewer');
    expect(first[0].description).toBe('Review PR 1');
    expect(first[0].toolCount).toBeGreaterThan(0);
    expect(first[0].toolCount).toBeLessThan(total);
    expect(resolvedSubAgentCount(claudeSubagentFiles(file), 6)).toBe(1);

    const second = readSessionSubagents(file, false, [], 1_000)!;
    expect(second[0].toolCount).toBe(total);
    expect(second[0].status).toBe('done');
  });
});

describe('subagent messages', () => {
  function transcript(name: string) {
    const file = sessionWith(name);
    const dir = path.join(path.dirname(file), 'session', 'subagents');
    fs.mkdirSync(dir, { recursive: true });
    const child = path.join(dir, 'agent-review.jsonl');
    const read = (live = true) => readSessionSubagents(file, live, [], 1_000)![0];
    return { child, read };
  }

  function assistant(...content: object[]): string {
    return JSON.stringify({ type: 'assistant', timestamp: '2026-12-10T00:00:00Z', message: { role: 'assistant', content } }) + '\n';
  }

  it('continues a tool run across reads and metadata changes, ignoring thinking and excluding handback from counts', () => {
    const { child, read } = transcript('handback');
    const lines = fs.readFileSync(path.join(__dirname, 'testdata', 'claude-subagent-handback.jsonl'), 'utf8').split('\n');
    fs.writeFileSync(child, lines.slice(0, 3).join('\n') + '\n');
    const before = read();
    fs.writeFileSync(child.replace('.jsonl', '.meta.json'), '{"agentType":"reviewer"}');
    fs.appendFileSync(child, lines.slice(3).join('\n'));
    const row = read();
    expect(row.toolCount).toBe(3);
    expect(row.messages).toEqual([
      { atMs: 1797053016871, kind: 'did', text: 'Ran 1 command' },
      { atMs: 1797053018120, kind: 'said', text: 'Need to read in chunks.' },
      { atMs: 1797053020963, kind: 'did', text: 'Ran 2 commands' },
      { atMs: 1797053210065, kind: 'report', text: '## Verdict: APPROVE (no blocking findings)' },
    ]);
    expect(before.messages?.at(-1)?.text).toBe('Ran 1 command');
    fs.writeFileSync(child, toolLine('new'));
    expect(read().messages?.map(m => m.text)).toEqual(['Read 1 file']);
  });

  it('promotes only the last text on completion, retaining the longer report before trailing tools', () => {
    const { child, read } = transcript('fallback');
    const tools = ['NotebookRead', 'Write', 'MultiEdit', 'NotebookEdit', 'Edit', 'BashOutput', 'Grep', 'Glob', 'WebSearch', 'WebFetch', 'Unknown'];
    fs.writeFileSync(child, assistant({ type: 'text', text: ' Checking\n  now ' }) +
      assistant({ type: 'text', text: 'x'.repeat(1300) }) +
      assistant(...tools.map(name => ({ type: 'tool_use', name, id: name, input: {} }))));
    expect(read(false).messages?.map(m => [m.kind, m.text])).toEqual([
      ['said', 'Checking now'],
      ['report', 'x'.repeat(1200)],
      ['did', 'Read 1 file, edited 4 files, ran 1 command, searched 3 times, fetched 1 page, used 1 other tool'],
    ]);
    expect(read().messages?.[1]).toMatchObject({ kind: 'said', text: 'x'.repeat(400) });
  });

  it('names no report for a finished child until its transcript has been read to the end', () => {
    const { child, read } = transcript('chunked');
    const filler = assistant({ type: 'tool_use', name: 'Read', id: 'r', input: { file_path: 'a.ts' } });
    fs.writeFileSync(child, assistant({ type: 'text', text: 'EARLY' }) +
      filler.repeat(Math.ceil((600 * 1024) / Buffer.byteLength(filler))) +
      assistant({ type: 'text', text: 'FINAL' }));
    const reports: string[][] = [];
    for (let i = 0; i < 4; i++) reports.push(read(false).messages!.filter(m => m.kind === 'report').map(m => m.text));
    expect(reports.slice(0, 2)).toEqual([[], []]);
    expect(reports.at(-1)).toEqual(['FINAL']);
  });

  it('keeps the report and newest five entries when a child resumes', () => {
    const { child, read } = transcript('resumed');
    const report = (message: string) => assistant({ type: 'tool_use', name: 'SubagentHandback', id: 'end', input: { message } });
    fs.writeFileSync(child, report('Done\n\n' + 'x'.repeat(1300)) +
      Array.from({ length: 7 }, (_, i) => assistant({ type: 'text', text: String(i) })).join(''));
    expect(read(false).messages?.map(m => m.text)).toEqual(['Done ' + 'x'.repeat(1195), '2', '3', '4', '5', '6']);
    fs.appendFileSync(child, report('Rechecked.'));
    expect(read(false).messages?.filter(m => m.kind === 'report').map(m => m.text)).toEqual(['Rechecked.']);
  });
});

describe('subagent model and prompt', () => {
  function line(record: Record<string, unknown>): string {
    return JSON.stringify({ timestamp: '2026-10-07T00:00:00.000Z', ...record }) + '\n';
  }
  function reply(model: string, text: string): string {
    return line({ type: 'assistant', uuid: `a-${model}-${text}`, message: { role: 'assistant', model, content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1 } } });
  }

  it('reads the prompt from the first real user turn and the model from the latest reply', () => {
    const file = sessionWith('model-prompt');
    const dir = path.join(path.dirname(file), 'session', 'subagents');
    fs.mkdirSync(dir, { recursive: true });
    const child = path.join(dir, 'agent-explore.jsonl');
    fs.writeFileSync(child, [
      line({ type: 'user', uuid: 'u0', isMeta: true, message: { role: 'user', content: 'injected context' } }),
      line({ type: 'user', uuid: 'u1', message: { role: 'user', content: [
        { type: 'text', text: 'Find   every caller\n\n of  readPullRequestStatus' },
        { type: 'text', text: 'and report  them.' },
      ] } }),
      reply('claude-sonnet-4-5', 'Looking.'),
      line({ type: 'user', uuid: 'u2', message: { role: 'user', content: 'a later turn is not the prompt' } }),
      reply('claude-opus-4-1', 'Done.'),
    ].join(''));

    const [row] = readSessionSubagents(file, false, [], 1_000)!;
    expect(row.prompt).toBe('Find every caller of readPullRequestStatus and report them.');
    expect(row.model).toBe('claude-opus-4-1');

    fs.appendFileSync(child, reply('claude-haiku-4-5', 'More.'));
    const [grown] = readSessionSubagents(file, false, [], 1_000)!;
    expect(grown.model).toBe('claude-haiku-4-5');
    expect(grown.prompt).toBe(row.prompt);
  });

  it('forgets model and prompt when the child transcript is rewritten shorter', () => {
    const file = sessionWith('rewritten');
    const dir = path.join(path.dirname(file), 'session', 'subagents');
    fs.mkdirSync(dir, { recursive: true });
    const child = path.join(dir, 'agent-rewrite.jsonl');
    fs.writeFileSync(child, line({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'the original long prompt text' } }) + reply('claude-opus-4-1', 'Done.'));
    expect(readSessionSubagents(file, false, [], 1_000)![0]).toMatchObject({ prompt: 'the original long prompt text', model: 'claude-opus-4-1' });
    fs.writeFileSync(child, line({ type: 'user', uuid: 'u9', message: { role: 'user', content: 'new' } }));
    const [after] = readSessionSubagents(file, false, [], 1_000)!;
    expect(after.prompt).toBe('new');
    expect(after).not.toHaveProperty('model');
  });

  it('clamps a long prompt and omits both fields when the transcript has neither', () => {
    const file = sessionWith('long-prompt');
    const dir = path.join(path.dirname(file), 'session', 'subagents');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'agent-long.jsonl'),
      line({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'word '.repeat(300) } }));
    fs.writeFileSync(path.join(dir, 'agent-empty.jsonl'), toolLine('toolu_9'));
    const rows = readSessionSubagents(file, false, [], 1_000)!;
    const long = rows.find(r => r.id === 'agent-long')!;
    expect(long.prompt!.length).toBe(SUBAGENT_PROMPT_MAX_CHARS);
    expect(long.prompt!.startsWith('word word')).toBe(true);
    const empty = rows.find(r => r.id === 'agent-empty')!;
    expect(empty).not.toHaveProperty('prompt');
    expect(empty).not.toHaveProperty('model');
  });
});

describe('OpenCode subagents', () => {
  function openCodeDb(): string {
    const dbPath = path.join(tmp, 'opencode.db');
    const db = new Database(dbPath);
    db.exec(fs.readFileSync(path.join(import.meta.dirname, 'testdata', 'opencode-v2-subagents.sql'), 'utf8'));
    db.close();
    return dbPath;
  }

  it('lists the child sessions OpenCode linked by parent_id, with their state, title and age', () => {
    const dbPath = openCodeDb();
    const rows = readSessionSubagents(`${dbPath}#ses_parent0000000000000000001`, true, [], 1797709600000);
    expect(rows).toEqual([
      {
        id: 'ses_child00000000000000000001', agentType: 'general', description: 'Review the launch plan', status: 'done',
        startedAtMs: 1797701000000, endedAtMs: 1797705000000, toolCount: 2, model: 'gemini-4-neon',
        prompt: 'Review the launch plan and return a verdict.', resultExcerpt: '### Verdict: `pass` All citations check out.',
        transcriptPath: `${dbPath}#ses_child00000000000000000001`,
      },
      expect.objectContaining({ id: 'ses_child00000000000000000002', description: 'Fix the citations', status: 'running', toolCount: 0, prompt: 'Fix the four citations.' }),
    ]);
  });

  it('settles every child once the parent is gone, and keeps a failure the caller already saw', () => {
    const dbPath = openCodeDb();
    const file = `${dbPath}#ses_parent0000000000000000001`;
    expect(readSessionSubagents(file, false, [], 1797709600000)?.map(r => r.status)).toEqual(['done', 'done']);
    expect(readSessionSubagents(file, true, [], 1797709600000, new Set(['ses_child00000000000000000002']))?.map(r => r.status)).toEqual(['done', 'failed']);
    expect(readSessionSubagents(`${dbPath}#ses_child00000000000000000001`, true)).toEqual([]);
  });
});

describe('pasted images', () => {
  it('writes one private file and drops the inline bytes, including a refused session id', () => {
    const root = path.join(tmp, 'images');
    const png = Buffer.from('hello-image');
    const kept: SessionEvent = { type: 'attachment', mediaType: 'image/png', _imageData: png.toString('base64') };
    materializeInlineImages([kept], 'sess1', root);
    expect(kept._imageData).toBeUndefined();
    expect(kept.path).toMatch(/sess1\/[a-f0-9]{64}\.png$/);
    expect(fs.statSync(kept.path!).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(kept.path!)).mode & 0o777).toBe(0o700);
    expect(fs.readFileSync(kept.path!).equals(png)).toBe(true);

    const again: SessionEvent = { type: 'attachment', mediaType: 'image/png', _imageData: png.toString('base64') };
    materializeInlineImages([again], 'sess1', root);
    expect(again.path).toBe(kept.path);
    expect(fs.readdirSync(path.dirname(kept.path!))).toHaveLength(1);

    const refused: SessionEvent = { type: 'attachment', mediaType: 'image/png', _imageData: png.toString('base64') };
    materializeInlineImages([refused], '../sess1', root);
    expect(refused._imageData).toBeUndefined();
    expect(refused.path).toBeUndefined();
  });
});
