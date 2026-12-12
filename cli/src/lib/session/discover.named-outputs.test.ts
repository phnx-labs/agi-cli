import { afterAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-cli-named-outputs-'));
process.env.HOME = TEST_HOME;
process.env.USERPROFILE = TEST_HOME;

const { scanSessionsIncremental } = await import('./discover.js');
const { applySessionNames } = await import('./active.js');
const { withProducedArtifacts } = await import('./session-cache.js');
const { closeDB } = await import('./db.js');
const { agentConfigDirName } = await import('../agents.js');
type ActiveSession = import('./active.js').ActiveSession;
type AgentId = import('../types.js').AgentId;

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'testdata', 'named-outputs');

afterAll(() => {
  closeDB();
  fs.rmSync(TEST_HOME, { recursive: true, force: true });
});

/** The clip and frame the session rendered with ffmpeg in a shell call, the clip written last. */
function media(folder: string): { clip: string; frame: string } {
  const dir = path.join(TEST_HOME, 'Desktop', folder);
  fs.mkdirSync(dir, { recursive: true });
  const frame = path.join(dir, 'frame.png');
  const clip = path.join(dir, 'clip.mp4');
  fs.writeFileSync(frame, 'png');
  fs.writeFileSync(clip, 'mp4');
  fs.utimesSync(frame, new Date('2026-12-12T05:23:50Z'), new Date('2026-12-12T05:23:50Z'));
  fs.utimesSync(clip, new Date('2026-12-12T05:23:52Z'), new Date('2026-12-12T05:23:52Z'));
  return { clip, frame };
}

async function rowOf(agent: AgentId, sessionId: string, machine?: string): Promise<ActiveSession> {
  await scanSessionsIncremental({ agent });
  const row: ActiveSession = { context: 'terminal', kind: agent, sessionId, ...(machine ? { machine } : {}) };
  applySessionNames([row]);
  return withProducedArtifacts(row);
}

describe('media a session rendered in a shell call and named in its reply reaches its row', () => {
  it('claude: the reply names ~/Desktop/…/clip.mp4 and frame.png; both list newest first with their kind', async () => {
    const { clip, frame } = media('agi-media-test-claude');
    fs.cpSync(path.join(FIXTURES, 'claude'), path.join(TEST_HOME, agentConfigDirName('claude'), 'projects'), { recursive: true });
    const row = await rowOf('claude', 'a4961f21-1366-4aaa-9d74-bdeeba9954ae');
    expect(row.artifacts).toEqual([
      { path: clip, basename: 'clip.mp4', bucket: 'docs', editedAtMs: Date.parse('2026-12-12T05:23:52Z'), kind: 'video' },
      { path: frame, basename: 'frame.png', bucket: 'docs', editedAtMs: Date.parse('2026-12-12T05:23:50Z'), kind: 'image' },
    ]);
  });

  it('codex: the same from its final message; a row running on another machine does not resolve them here', async () => {
    const { clip, frame } = media('agi-media-test-codex');
    fs.cpSync(path.join(FIXTURES, 'codex'), path.join(TEST_HOME, agentConfigDirName('codex'), 'sessions', '2026', '12', '11'), { recursive: true });
    const id = '01a268b6-3246-79c1-9955-a8958729eca5';
    expect((await rowOf('codex', id)).artifacts?.map((a) => [a.path, a.kind])).toEqual([[clip, 'video'], [frame, 'image']]);
    expect((await rowOf('codex', id, 'some-other-box')).artifacts).toBeUndefined();
  });
});
