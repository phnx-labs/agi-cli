import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import {
  antigravityTranscriptForDb,
  antigravityUserRequest,
  listAntigravityConversations,
  parseAntigravityTranscript,
  readAntigravitySummaries,
  readAntigravityTitle,
} from './antigravity.js';
import { readAntigravityMeta } from './discover.js';
import { toolEvidenceSourcePath } from './tool-store.js';

const FIXTURE = fileURLToPath(new URL('./testdata/antigravity-cli', import.meta.url));
const PROBE = 'd29a31e7-1a6d-406f-a17f-ed4e00638df2';
const HEALTH = '6c1f0b3e-2a4d-4c8e-9f17-3b5a7d9e1c20';
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixtureCopyWithDb(id: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-root-'));
  roots.push(root);
  fs.cpSync(FIXTURE, root, { recursive: true });
  fs.mkdirSync(path.join(root, 'conversations'));
  fs.writeFileSync(path.join(root, 'conversations', `${id}.db`), '');
  return root;
}

describe('agy conversation store', () => {
  it('indexes a brain-only conversation with title, cwd, times, turns and tokens', () => {
    const [conversation] = listAntigravityConversations(FIXTURE).filter((c) => c.id === HEALTH);
    expect(conversation.dbPath).toBeUndefined();
    expect(conversation.transcriptPath).toContain(`brain/${HEALTH}/.system_generated/logs/transcript.jsonl`);

    const result = readAntigravityMeta(conversation, readAntigravitySummaries(FIXTURE)!.get(HEALTH))!;
    expect(result.meta).toMatchObject({
      id: HEALTH,
      agent: 'antigravity',
      label: 'Repo Health "Quick" Check',
      topic: 'What is the health of this repo?',
      firstUserMessage: 'What is the health of this repo?',
      cwd: '/work/demo',
      project: 'demo',
      model: 'gemini-4-neon-high',
      timestamp: '2026-12-07T08:35:41.000Z',
      lastActivity: '2026-12-07T08:46:40.100Z',
      messageCount: 2,
      inputTokens: 24317 + 26394,
      outputTokens: 507 + 851,
      cacheReadTokens: 24318,
      durationMs: (10 * 60 + 57) * 1000,
    });
    expect(result.assistantContent).toContain('one healthy service');
  });

  it('decodes the JSON-encoded tool arguments into normalized tool calls', () => {
    const transcript = parseAntigravityTranscript(path.join(FIXTURE, 'brain', HEALTH, '.system_generated', 'logs', 'transcript.jsonl'))!;
    const tools = transcript.events.filter((e) => e.type === 'tool_use');
    expect(tools).toEqual([
      expect.objectContaining({ tool: 'Read', path: '/work/demo/docs/ARCH.md', args: { Path: '/work/demo/docs/ARCH.md', StartLine: 1 } }),
      expect.objectContaining({ tool: 'Bash', command: 'git log -n 20 --oneline', content: 'List recent git history' }),
    ]);
  });

  it('falls back to the first request when agy wrote no title, and keeps the db as the session file', () => {
    const root = fixtureCopyWithDb(PROBE);
    const conversation = listAntigravityConversations(root).find((c) => c.id === PROBE)!;
    expect(conversation.annotationPath).toBeUndefined();
    const result = readAntigravityMeta(conversation, readAntigravitySummaries(root)!.get(PROBE))!;
    expect(result.meta).toMatchObject({
      filePath: path.join(root, 'conversations', `${PROBE}.db`),
      label: undefined,
      topic: 'say hi',
      lastUserMessage: 'say bye',
      cwd: '/tmp/agyprobe-tUi8is',
      messageCount: 4,
    });
    expect(toolEvidenceSourcePath(result.meta.filePath, 'antigravity')).toBe(path.join(root, 'brain', PROBE, '.system_generated', 'logs', 'transcript_full.jsonl'));
    expect(antigravityTranscriptForDb(result.meta.filePath)).toBe(conversation.transcriptPath);
  });

  it('keeps the request when transcript.jsonl truncated its closing tag', () => {
    expect(antigravityUserRequest('<USER_REQUEST>\n/plan You are helping the founder')).toBe('/plan You are helping the founder');
    expect(antigravityUserRequest('<USER_REQUEST>\n/plan Research question M\n<truncated 2667 bytes>\nn strategies</PLAN>\n</ADDITIONAL_METADATA>')).toBe('/plan Research question M');
  });

  it('reports an unreadable summaries db as unknown, so the scan retries instead of stamping the row final', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-root-'));
    roots.push(root);
    fs.writeFileSync(path.join(root, 'conversation_summaries.db'), 'not a sqlite file');
    expect(readAntigravitySummaries(root)).toBeUndefined();
  });

  it('reads the protobuf-text title annotation', () => {
    expect(readAntigravityTitle(path.join(FIXTURE, 'annotations', `${HEALTH}.pbtxt`))).toBe('Repo Health "Quick" Check');
  });
});
