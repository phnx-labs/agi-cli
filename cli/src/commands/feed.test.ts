import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import { Command } from 'commander';
import type { OpenBlock } from '../lib/feed/feed.js';
import type { ActiveSession } from '../lib/session/active.js';
import {
  controlFeedSession,
  formatFeedMastheadRight,
  formatFeedRuntime,
  formatFeedReplyHint,
  formatOutcomeHeader,
  isSqliteBusyError,
  loadSessionMetasForFeedEnrichment,
  mergeFeedBlocks,
  parseRemoteFeed,
  prepareLocalFeedBlocks,
  remoteFeedHostsToDial,
  resolveFeedFilter,
  sessionHintsFromActive,
  shouldIncludeLocalFeed,
  registerFeedCommand,
  FEED_POST_HELP,
} from './feed.js';
import { groupBlocksByOutcome } from '../lib/feed-outcome.js';
import { GLYPH } from '../lib/comms-render.js';
import { formatActivityLine } from '../lib/feed/activity.js';

describe('resolveFeedFilter', () => {
  it('defaults to needs and normalizes aliases', () => {
    expect(resolveFeedFilter(undefined)).toBe('needs');
    expect(resolveFeedFilter('')).toBe('needs');
    expect(resolveFeedFilter('bogus')).toBe('needs');
    expect(resolveFeedFilter('needs')).toBe('needs');
    expect(resolveFeedFilter('Updates')).toBe('updates');
    expect(resolveFeedFilter('update')).toBe('updates');
    expect(resolveFeedFilter('ALL')).toBe('all');
  });
});

describe('feed post help', () => {
  it('explains session recovery and the milestone-versus-important delivery policy', () => {
    const program = new Command();
    registerFeedCommand(program);
    const feed = program.commands.find((command) => command.name() === 'feed');
    const post = feed?.commands.find((command) => command.name() === 'post');
    const help = post?.helpInformation() ?? '';

    expect(help).toContain('launch activity / pid registry');
    expect(FEED_POST_HELP).toContain('A milestone is always recorded, but it does not reach');
    expect(FEED_POST_HELP).toContain('Add --level important for a');
    expect(FEED_POST_HELP).toContain('reaches the owner through\nyour account (agents auth login)');
  });
});

describe('feed watch and answer commands', () => {
  it('registers the versioned stream and atomic answer surfaces', () => {
    const program = new Command();
    registerFeedCommand(program);
    const feed = program.commands.find((command) => command.name() === 'feed');
    const watch = feed?.commands.find((command) => command.name() === 'watch');
    const answer = feed?.commands.find((command) => command.name() === 'answer');
    expect(watch?.options.map((option) => option.long)).toEqual(['--json', '--local', '--include-lead']);
    expect(answer?.options.map((option) => option.long)).toEqual(expect.arrayContaining(['--choice', '--text', '--as', '--json']));
  });
});

const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.pid && child.exitCode === null) {
      try { process.kill(child.pid, 'SIGKILL'); } catch {  }
    }
  }
});

function block(id: string, host: string, ts: string, extra?: Partial<OpenBlock>): OpenBlock {
  return {
    blockId: `block-${id}`,
    sessionId: id,
    mailboxId: id,
    host,
    runtime: 'headless',
    ts,
    questions: [{ text: `${id}?` }],
    ...extra,
  };
}

describe('parseRemoteFeed', () => {
  it('keeps valid blocks and stamps the source machine', () => {
    const parsed = parseRemoteFeed(JSON.stringify([
      block('one', 'untrusted-wire-host', '2026-07-13T00:00:00Z'),
      null,
      { blockId: 'broken' },
    ]), 'mac-mini');
    expect(parsed).toHaveLength(1);
    expect(parsed[0].host).toBe('mac-mini');
    expect(parsed[0].sessionId).toBe('one');
  });

  it('returns an empty list for malformed peer output', () => {
    expect(parseRemoteFeed('login banner\n[]', 'mac-mini')).toEqual([]);
    expect(parseRemoteFeed('{}', 'mac-mini')).toEqual([]);
  });

  it('drops blocks whose mailboxId is not a safe path segment', () => {
    const valid = block('ok', 'peer', '2026-07-13T00:00:00Z');
    const crafted = { ...block('evil', 'peer', '2026-07-13T00:00:00Z'), mailboxId: '../../etc/passwd' };
    const dotdot = { ...block('dots', 'peer', '2026-07-13T00:00:00Z'), mailboxId: '..' };
    const parsed = parseRemoteFeed(JSON.stringify([valid, crafted, dotdot]), 'mac-mini');
    expect(parsed.map((b) => b.sessionId)).toEqual(['ok']);
  });
});

describe('mergeFeedBlocks', () => {
  it('deduplicates a repeated host/session and sorts newest first', () => {
    const local = block('same', 'zion', '2026-07-13T00:00:00Z');
    const duplicate = { ...local, questions: [{ text: 'remote duplicate' }] };
    const newest = block('new', 'mac-mini', '2026-07-13T01:00:00Z');
    const merged = mergeFeedBlocks([local], [duplicate, newest]);
    expect(merged.map((item) => item.sessionId)).toEqual(['new', 'same']);
    expect(merged[1].questions[0].text).toBe('same?');
  });

  it('does not collapse the same session id on two different hosts', () => {
    expect(mergeFeedBlocks(
      [block('same', 'zion', '2026-07-13T00:00:00Z')],
      [block('same', 'mac-mini', '2026-07-13T00:00:00Z')],
    )).toHaveLength(2);
  });
});

describe('loadSessionMetasForFeedEnrichment (RUSH-2006)', () => {
  it('recognizes SQLITE_BUSY / database-is-locked error shapes', () => {
    expect(isSqliteBusyError(new Error('database is locked'))).toBe(true);
    expect(isSqliteBusyError(Object.assign(new Error('busy'), { code: 'SQLITE_BUSY' }))).toBe(true);
    expect(isSqliteBusyError(new Error('SQLITE_BUSY: database is locked'))).toBe(true);
    expect(isSqliteBusyError(new Error('no such table: sessions'))).toBe(false);
    expect(isSqliteBusyError(null)).toBe(false);
  });

  it('returns empty metas and skippedLock on a lock error instead of throwing', async () => {
    const locked = await loadSessionMetasForFeedEnrichment(async () => {
      throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    });
    expect(locked).toEqual({ metas: [], skippedLock: true });
  });

  it('propagates non-lock errors so real index failures still surface', async () => {
    await expect(loadSessionMetasForFeedEnrichment(async () => {
      throw new Error('no such table: sessions');
    })).rejects.toThrow(/no such table/);
  });

  it('returns loaded metas when the index is free', async () => {
    const ok = await loadSessionMetasForFeedEnrichment(async () => [{ id: 's1' }]);
    expect(ok).toEqual({ metas: [{ id: 's1' }], skippedLock: false });
  });
});

describe('feed host scoping', () => {
  it('includes local by default and scopes explicit host lists', () => {
    expect(shouldIncludeLocalFeed(undefined, 'zion')).toBe(true);
    expect(shouldIncludeLocalFeed(['mac-mini'], 'zion')).toBe(false);
    expect(shouldIncludeLocalFeed(['muqsit@zion.tail.ts.net'], 'zion')).toBe(true);
  });

  it('dials every peer by default and removes self from explicit lists', () => {
    expect(remoteFeedHostsToDial(undefined, 'zion')).toBeUndefined();
    expect(remoteFeedHostsToDial(['zion', 'mac-mini'], 'zion')).toEqual(['mac-mini']);
  });
});

describe('prepareLocalFeedBlocks', () => {
  it('does not apply suppression side effects when local feed is excluded', () => {
    const prepared = prepareLocalFeedBlocks([
      block('remote-stall', 'mac-mini', '2026-07-13T00:00:00Z', {
        questions: [{ text: 'Should I continue?' }],
      }),
    ], { includeLocal: false });

    expect(prepared.visible).toHaveLength(0);
    expect(prepared.dispatch).toEqual([]);
    expect(prepared.filter.suppressed[0]).toMatchObject({
      blockId: 'block-remote-stall',
      suppressed: false,
    });
  });

  it('keeps suppressed blocks visible in --all while dispatch ignores them', () => {
    const stall = block('stall-all', 'zion', '2026-07-13T00:00:00Z', {
      questions: [{ text: 'What next?' }],
    });

    const prepared = prepareLocalFeedBlocks([stall], { includeLocal: false, all: true });

    expect(prepared.visible.map((b) => b.sessionId)).toEqual(['stall-all']);
    expect(prepared.dispatch).toEqual([]);
  });

  describe('an ask whose session has ended', () => {
    const nowMs = Date.parse('2026-12-24T12:00:00Z');
    const decision = (id: string, ts: string) => block(id, 'zion', ts, {
      kind: 'declared',
      questions: [{ header: 'Decision', text: 'Approve option (a) for AWS Secrets Manager, or keep option (b)?' }],
    });
    const months = decision('2c98d076-f8d1-4eb4-ab68-00ed316924ed', '2026-09-13T09:01:08Z');
    const yesterday = decision('fd0fd62c-ac1b-4b94-b61b-24f49aa4670a', '2026-12-23T10:31:32Z');
    const longLived = decision('12069272', '2026-12-01T00:00:00Z');
    const sessions = [{ sessionId: '12069272-aaaa-bbbb-cccc-000000000000' }] as ActiveSession[];

    it('leaves the inbox and the dispatch list after 7 days, and --all still shows it', () => {
      const prepared = prepareLocalFeedBlocks([months, yesterday, longLived], { includeLocal: false, sessions, nowMs });
      expect(prepared.visible.map((b) => b.sessionId)).toEqual([yesterday.sessionId, '12069272']);
      expect(prepared.dispatch.map((b) => b.sessionId)).toEqual([yesterday.sessionId, '12069272']);

      const all = prepareLocalFeedBlocks([months, yesterday, longLived], { includeLocal: false, all: true, sessions, nowMs });
      expect(all.visible.map((b) => b.sessionId)).toEqual([months.sessionId, yesterday.sessionId, '12069272']);
    });

    it('is kept when the caller did not say which sessions are live', () => {
      const prepared = prepareLocalFeedBlocks([months], { includeLocal: false, nowMs });
      expect(prepared.visible.map((b) => b.sessionId)).toEqual([months.sessionId]);
    });
  });
});

describe('formatOutcomeHeader', () => {
  it('renders the rollup the operator sees at a glance', () => {
    const groups = groupBlocksByOutcome([
      block('a', 'zion', '2026-07-13T00:00:00Z', { ticket: 'RUSH-1125' }),
      block('b', 'zion', '2026-07-13T00:00:00Z', {
        ticket: 'RUSH-1125',
        answer: { answeredAt: 't', answeredFrom: 'cli' },
      }),
    ]);
    expect(formatOutcomeHeader(groups[0])).toBe('RUSH-1125 · 2 agents · 1 needs you · 1 answered');
  });

  it('counts unique agents in every state so needs-you never exceeds agents', () => {
    const groups = groupBlocksByOutcome([
      block('a-first', 'zion', '2026-07-13T00:00:00Z', { ticket: 'RUSH-1993', mailboxId: 'agent-a' }),
      block('a-second', 'zion', '2026-07-13T00:00:01Z', { ticket: 'RUSH-1993', mailboxId: 'agent-a' }),
      block('b', 'zion', '2026-07-13T00:00:02Z', { ticket: 'RUSH-1993', mailboxId: 'agent-b' }),
    ]);
    expect(groups[0].counts).toMatchObject({ agents: 2, open: 2 });
    expect(formatOutcomeHeader(groups[0])).toBe('RUSH-1993 · 2 agents · 2 needs you');
  });

  it('assigns an agent with several blocks to one most-actionable state', () => {
    const groups = groupBlocksByOutcome([
      block('open', 'zion', '2026-07-13T00:00:00Z', { ticket: 'RUSH-1993', mailboxId: 'agent-a' }),
      block('answered', 'zion', '2026-07-13T00:00:01Z', {
        ticket: 'RUSH-1993', mailboxId: 'agent-a', answer: { answeredAt: 't', answeredFrom: 'cli' },
      }),
    ]);
    expect(groups[0].counts).toEqual({ agents: 1, open: 1, answered: 0, parked: 0 });
  });
});

describe('formatFeedRuntime', () => {
  it('uses the known host app instead of generic terminal', () => {
    expect(formatFeedRuntime({ runtime: 'ghostty' })).toBe('Ghostty');
    expect(formatFeedRuntime({ runtime: 'code' })).toBe('VS Code');
    expect(formatFeedRuntime({ runtime: 'terminal' })).toBe('terminal');
    expect(formatFeedRuntime({ runtime: 'codium' })).toBe('VSCodium');
  });
});

describe('formatFeedMastheadRight', () => {
  it('counts blocks and unique mailbox agents', () => {
    expect(formatFeedMastheadRight([
      block('a', 'zion', '2026-07-13T00:00:00Z'),
      block('b', 'zion', '2026-07-13T00:00:00Z'),
      block('a-again', 'zion', '2026-07-13T00:00:00Z', { mailboxId: 'a', sessionId: 'a-again', blockId: 'block-a-again' }),
    ])).toBe('3 blocks · 2 agents');
    expect(formatFeedMastheadRight([block('solo', 'zion', '2026-07-13T00:00:00Z')])).toBe('1 block · 1 agent');
  });
});

describe('formatFeedReplyHint', () => {
  it('points an open block at feed answer with its attention key', () => {
    const hint = formatFeedReplyHint({
      host: 'zion', sessionId: 'sess-1', generation: 'gen-9', ts: '2026-07-13T00:00:00Z',
    });
    expect(hint).toBe('↳ ag feed answer zion/sess-1/gen-9 --text "…"');
    expect(formatFeedReplyHint({
      host: 'zion', sessionId: 'sess-1', ts: '2026-07-13T00:00:00Z',
    })).toBe('↳ ag feed answer zion/sess-1/2026-07-13T00:00:00Z --text "…"');
    expect(hint.startsWith('↳')).toBe(true);
    expect(GLYPH.ask).toBe('▲');
    expect(GLYPH.delivered).toBe('✓');
  });
});

describe('controlFeedSession', () => {
  it('kills a real local process by pid', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    children.push(child);
    expect(child.pid).toBeTypeOf('number');

    const result = await controlFeedSession('kill', 'runaway-agent', [{
      sessionId: 'session-runaway',
      mailboxId: 'runaway-agent',
      pid: child.pid,
      runtime: 'headless',
    }]);

    expect(result).toBe(`killed pid ${child.pid}`);
    await new Promise((resolve) => child.once('exit', resolve));
    if (process.platform === 'win32') {
      expect(child.exitCode).not.toBeNull();
    } else {
      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBe('SIGTERM');
    }
  });
});

describe('sessionHintsFromActive', () => {
  it('maps session ticket/PR/worktree into enrichment hints', () => {
    const hints = sessionHintsFromActive([
      {
        sessionId: 'sess-1',
        agentId: 'agent-1',
        ticket: { id: 'RUSH-9' },
        pr: { number: 12, url: 'https://github.com/x/y/pull/12' },
        worktree: { slug: 'rush-9-fix' },
      },
    ]);
    expect(hints[0]).toMatchObject({
      sessionId: 'sess-1',
      agentId: 'agent-1',
      mailboxId: 'agent-1',
      ticketId: 'RUSH-9',
      prNumber: 12,
      worktreeSlug: 'rush-9-fix',
    });
  });

  it('maps session cwd into project hint, worktree-aware', () => {
    const hints = sessionHintsFromActive([
      {
        sessionId: 'sess-wt',
        agentId: 'agent-wt',
        cwd: '/home/muqsit/src/agents-cli/.agents/worktrees/feature-x',
      },
      {
        sessionId: 'sess-plain',
        cwd: '/home/muqsit/src/sidecar',
      },
    ]);
    expect(hints[0].project).toBe('agents-cli');
    expect(hints[1].project).toBe('sidecar');
  });
});

describe('formatActivityLine', () => {
  it('renders checklist milestone events', () => {
    const base = { v: 1, ts: new Date().toISOString(), sessionId: 's', mailboxId: 's', host: 'zion', runtime: 'headless' } as const;
    const taskCompleted = formatActivityLine({ ...base, event: 'task.completed', tier: 'milestone', agent: 'claude', detail: 'Write tests 2/3 done' });
    expect(taskCompleted).toContain('task completed');
    expect(taskCompleted).toContain('Write tests 2/3 done');

    const checklistCreated = formatActivityLine({ ...base, event: 'checklist.created', tier: 'milestone', agent: 'claude', detail: '3 tasks' });
    expect(checklistCreated).toContain('checklist created');
    expect(checklistCreated).toContain('3 tasks');
  });
});
