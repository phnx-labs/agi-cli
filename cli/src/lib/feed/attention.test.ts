import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  reconcileAttention,
  attentionFingerprint,
  UNVERIFIED_PROMPT_AGE_MS,
  type PullRequestAttentionSignal,
} from './attention.js';
import {
  buildDeclaredBlock,
  publishBlock,
  readBlock,
  recordAnswer,
  recordContinued,
  removeBlock,
  readResolution,
  blockIdForSession,
  deriveBlockState,
  type OpenBlock,
  type AttentionResolution,
} from './feed.js';
import type { ActiveSession } from '../session/active.js';

function tmpFeedDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agents-attention-test-'));
}

function session(partial: Partial<ActiveSession>): ActiveSession {
  return {
    context: 'terminal',
    kind: 'claude',
    status: 'running',
    host: 'zion',
    ...partial,
  } as ActiveSession;
}

function openQuestionBlock(partial: Partial<OpenBlock> = {}): OpenBlock {
  return {
    blockId: blockIdForSession('sess-1'),
    sessionId: 'sess-1',
    mailboxId: 'mbx-1',
    host: 'zion',
    runtime: 'claude',
    ts: '2026-08-23T10:00:00.000Z',
    kind: 'question',
    questions: [{ text: 'Which reconciliation rule?', options: [{ label: 'Augment' }, { label: 'Replace' }] }],
    ...partial,
  };
}

describe('reconcileAttention', () => {
  it.each([
    ['Claude question', 'claude', 'question', [{ label: 'A' }], 'lifecycle', 'question'],
    ['plan review', 'gemini', 'plan_review', undefined, 'lifecycle', 'plan_review'],
    ['prose fallback', 'opencode', 'question', undefined, 'heuristic', 'question'],
    ['no hook event', 'kimi', 'question', [{ label: 'Continue' }], 'lifecycle', 'question'],
    ['older-peer permission claim', 'claude', 'permission', undefined, 'heuristic', 'unverified'],
  ] as const)('%s uses the shared lifecycle projection', (_fixture, kind, reason, options, source, expectedKind) => {
    const item = reconcileAttention({
      session: session({
        kind, sessionId: `fixture-${kind}-${reason}`, activity: 'waiting_input', awaitingReason: reason,
        question: { text: 'Needs operator input', reason, ...(options ? { options: [...options] } : {}) }, lastActivityMs: 9000,
      }),
      nowMs: 10_000,
    });
    expect(item).toMatchObject({ source, state: 'open', kind: expectedKind });
    if (expectedKind === 'unverified') expect(item!.choices).toBeUndefined();
  });

  describe('a notification block is classified by its recorded subtype, never by the fact that it fired (PHNX-3999)', () => {
    const notification = (partial: Partial<OpenBlock>): OpenBlock => ({
      blockId: blockIdForSession('sess-n'), sessionId: 'sess-n', mailboxId: 'sess-n', host: 'zion', runtime: 'claude',
      ts: '2026-09-10T10:00:05.250Z', sourceCursor: { lastActivityMs: Date.parse('2026-09-10T10:00:05.250Z') },
      kind: 'notification', questions: [{ text: 'Claude needs your permission to use Bash', header: 'Permission needed' }],
      ...partial,
    });
    const pending = (partial: Partial<ActiveSession> = {}) => session({
      sessionId: 'sess-n', activity: 'working', pidAlive: true,
      lastEventMs: Date.parse('2026-09-10T10:00:03.000Z'), lastActivityMs: Date.parse('2026-09-10T10:00:05.400Z'), ...partial,
    });
    const now = Date.parse('2026-09-10T10:00:30.000Z');

    it('permission_prompt with an unadvanced transcript is a confirmed permission with the harness choices', () => {
      const item = reconcileAttention({ block: notification({ notificationType: 'permission_prompt' }), session: pending(), nowMs: now });
      expect(item).toMatchObject({ kind: 'permission', source: 'hook', state: 'open', key: 'zion/sess-n/2026-09-10T10:00:05.250Z' });
      expect(item!.choices?.map((c) => c.id)).toEqual(['approve', 'approve-session', 'deny']);
    });

    it('idle_prompt is not a request: the block yields nothing and the finished turn reads as nothing to do', () => {
      const block = notification({ notificationType: 'idle_prompt', questions: [{ text: 'Claude is waiting for your input', header: 'Idle Prompt' }] });
      expect(reconcileAttention({ block, session: pending({ activity: 'idle' }), nowMs: now })).toBeUndefined();
    });

    it('idle_prompt falls through to the turn verdict, so a real question is still surfaced', () => {
      const block = notification({ notificationType: 'idle_prompt' });
      const item = reconcileAttention({
        block,
        session: pending({
          activity: 'idle', lastEventMs: Date.parse('2026-09-10T10:00:05.000Z'),
          turnVerdict: { kind: 'asks', quote: 'Which data directory should I use?', choices: [], atMs: Date.parse('2026-09-10T10:00:09.000Z') },
        }),
        nowMs: now,
      });
      expect(item).toMatchObject({ kind: 'question', source: 'lifecycle', question: { text: 'Which data directory should I use?' } });
      expect(item!.choices).toBeUndefined();
    });

    it('a transcript event stamped after the block resolves a hook-raised prompt (the tool ran, the dialog is gone)', () => {
      const approved = pending({ lastEventMs: Date.parse('2026-09-10T10:00:41.000Z') });
      expect(reconcileAttention({ block: notification({ notificationType: 'permission_prompt' }), session: approved, nowMs: now })).toBeUndefined();
    });

    it('a dead process resolves a hook-raised prompt — nothing can be showing a dialog', () => {
      expect(reconcileAttention({ block: notification({ notificationType: 'permission_prompt' }), session: pending({ pidAlive: false }), nowMs: now })).toBeUndefined();
    });

    it('later evidence never resolves a declared block — the agent said it is stuck until someone answers', () => {
      const declared = notification({ kind: 'declared', notificationType: undefined, questions: [{ text: 'npm token expired' }] });
      const advanced = pending({ lastEventMs: Date.parse('2026-09-10T10:05:00.000Z') });
      expect(reconcileAttention({ block: declared, session: advanced, nowMs: now })).toMatchObject({ kind: 'declared' });
    });

    it('with no transcript cursor to check, a fresh permission_prompt is trusted on the hook\'s word', () => {
      const cloud = pending({ lastEventMs: undefined, pidAlive: undefined });
      const item = reconcileAttention({ block: notification({ notificationType: 'permission_prompt' }), session: cloud, nowMs: now });
      expect(item).toMatchObject({ kind: 'permission' });
    });

    it('with no transcript cursor to check, a stale permission_prompt is "could not verify": findable, no approval buttons, no safe default', () => {
      const cloud = pending({ lastEventMs: undefined, pidAlive: undefined });
      const stale = Date.parse('2026-09-10T10:00:05.250Z') + UNVERIFIED_PROMPT_AGE_MS + 1;
      const item = reconcileAttention({ block: notification({ notificationType: 'permission_prompt', safeDefault: 'deny' }), session: cloud, nowMs: stale });
      expect(item).toMatchObject({ kind: 'unverified', source: 'hook', key: 'zion/sess-n/2026-09-10T10:00:05.250Z' });
      expect(item!.choices).toBeUndefined();
      expect(item!.safeDefault).toBeUndefined();
      expect(item!.question?.text).toBe('Claude needs your permission to use Bash');
    });

    it('a notification whose writer recorded no subtype cannot be answered from a banner', () => {
      const item = reconcileAttention({ block: notification({ notificationType: undefined }), session: pending(), nowMs: now });
      expect(item).toMatchObject({ kind: 'unverified' });
      expect(item!.choices).toBeUndefined();
    });

    it('an elicitation dialog is a question with no invented choices', () => {
      const item = reconcileAttention({ block: notification({ notificationType: 'elicitation_dialog', questions: [{ text: 'The server needs a value for region' }] }), session: pending(), nowMs: now });
      expect(item).toMatchObject({ kind: 'question', source: 'hook' });
      expect(item!.choices).toBeUndefined();
    });
  });
  it('block wins: an open block is authoritative even when the session reports working', () => {
    const item = reconcileAttention({
      block: openQuestionBlock(),
      session: session({ sessionId: 'sess-1', activity: 'working', lastActivityMs: 5000 }),
      nowMs: 10_000,
    });
    expect(item).toBeDefined();
    expect(item!.kind).toBe('question');
    expect(item!.source).toBe('hook');
    expect(item!.state).toBe('open');
    expect(item!.question?.text).toBe('Which reconciliation rule?');
    expect(item!.choices).toEqual([
      { label: 'Augment', id: 'augment' },
      { label: 'Replace', id: 'replace' },
    ]);
  });

  function permissionBlock(sessionId: string, runtime: string): OpenBlock {
    return {
      blockId: blockIdForSession(sessionId), sessionId, mailboxId: sessionId, host: 'zion', runtime,
      ts: '2026-09-07T10:00:05.000Z', sourceCursor: { lastActivityMs: 5_000 },
      kind: 'notification', notificationType: 'permission_prompt', questions: [{ text: 'Permission — run tests' }],
    };
  }

  it('a permission item exposes exactly approve / approve-session / deny for Claude', () => {
    const item = reconcileAttention({
      block: permissionBlock('perm-1', 'claude'),
      session: session({ kind: 'claude', sessionId: 'perm-1', activity: 'working', pidAlive: true, lastEventMs: 4_000, lastActivityMs: 5_100 }),
      nowMs: 10_000,
    });
    expect(item!.kind).toBe('permission');
    expect(item!.choices).toEqual([
      { id: 'approve', label: 'Approve', deliveryKey: '1' },
      { id: 'approve-session', label: 'Approve for session', deliveryKey: '2' },
      { id: 'deny', label: 'Deny', deliveryKey: 'esc' },
    ]);
  });

  it('a non-Claude permission item omits approve-session', () => {
    const item = reconcileAttention({
      block: permissionBlock('perm-2', 'codex'),
      session: session({ kind: 'codex', sessionId: 'perm-2', activity: 'working', pidAlive: true, lastEventMs: 4_000, lastActivityMs: 5_100 }),
      nowMs: 10_000,
    });
    expect(item!.kind).toBe('permission');
    expect(item!.choices?.map((c) => c.id)).toEqual(['approve', 'deny']);
  });

  it('a plan-review item exposes approve / send-back', () => {
    const item = reconcileAttention({
      session: session({
        sessionId: 'plan-choices',
        activity: 'waiting_input',
        awaitingReason: 'plan_review',
        question: { text: 'Plan ready', reason: 'plan_review' },
        lastActivityMs: 4000,
      }),
      nowMs: 10_000,
    });
    expect(item!.choices).toEqual([
      { id: 'approve', label: 'Approve plan', deliveryKey: '1' },
      { id: 'send-back', label: 'Send back', deliveryKey: 'esc' },
    ]);
  });

  it('lifecycle fallback: with no block, a structural plan handoff becomes the attention item', () => {
    const item = reconcileAttention({
      session: session({
        sessionId: 'sess-2',
        activity: 'waiting_input',
        awaitingReason: 'plan_review',
        question: { text: 'Approve this plan?', reason: 'plan_review' },
        lastActivityMs: 4000,
      }),
      nowMs: 10_000,
    });
    expect(item).toBeDefined();
    expect(item!.kind).toBe('plan_review');
    expect(item!.source).toBe('lifecycle');
    expect(item!.key).toBe('zion/sess-2/t4000');
  });

  it('once the Stop hook judges a session, a prose question is the verdict\'s to call, never the last-line guess', () => {
    const prose = session({
      sessionId: 'sess-3', kind: 'claude', activity: 'waiting_input', awaitingReason: 'question',
      question: { text: 'Did that work?', reason: 'question' }, lastActivityMs: 4000,
    });
    expect(reconcileAttention({ session: { ...prose, lastEventMs: 4_000, turnVerdict: { kind: 'done', quote: '', choices: [], atMs: 4_100 } }, nowMs: 10_000 })).toBeUndefined();
    expect(reconcileAttention({ session: { ...prose, lastEventMs: 5_000, turnVerdict: { kind: 'done', quote: '', choices: [], atMs: 4_100 } }, nowMs: 10_000 })).toMatchObject({ source: 'heuristic' });
    expect(reconcileAttention({ session: prose, nowMs: 10_000 })).toMatchObject({ source: 'heuristic', kind: 'question' });
    expect(reconcileAttention({ session: { ...prose, lastEventMs: 4_000, turnVerdict: { kind: 'unjudged', quote: '', choices: [], atMs: 4_100 } }, nowMs: 10_000 }))
      .toMatchObject({ source: 'heuristic', kind: 'question' });
  });

  describe('the Stop hook\'s turn verdict', () => {
    const judged = (turnVerdict: ActiveSession['turnVerdict'], over: Partial<ActiveSession> = {}) => session({
      sessionId: 'sess-tv', kind: 'claude', activity: 'idle', lastEventMs: 5_000, lastActivityMs: 5_000, turnVerdict, ...over,
    });

    it('asks: an open question with the choices the agent offered, keyed by the verdict', () => {
      const item = reconcileAttention({ session: judged({ kind: 'asks', quote: 'Tell me which ones to cancel.', choices: ['8090', 'Apollo'], atMs: 6_000 }), nowMs: 10_000 });
      expect(item).toMatchObject({ kind: 'question', source: 'lifecycle', state: 'open', key: 'zion/sess-tv/v6000', question: { text: 'Tell me which ones to cancel.' } });
      expect(item!.choices!.map((c) => c.label)).toEqual(['8090', 'Apollo']);
    });

    it('not done: an open item headed Not done, so the card turns red', () => {
      const item = reconcileAttention({ session: judged({ kind: 'not_done', quote: 'Waiting for the queue to drain.', choices: [], atMs: 6_000 }), nowMs: 10_000 });
      expect(item).toMatchObject({ kind: 'question', question: { header: 'Not done', text: 'Waiting for the queue to drain.' } });
    });

    it('done, waiting and unjudged open nothing', () => {
      for (const kind of ['done', 'waiting', 'unjudged'] as const) {
        expect(reconcileAttention({ session: judged({ kind, quote: '', choices: [], atMs: 6_000 }), nowMs: 10_000 })).toBeUndefined();
      }
    });

    it('anything after the verdict, or the agent working again, makes it stale', () => {
      const v = { kind: 'asks' as const, quote: 'Ship it?', choices: [], atMs: 6_000 };
      expect(reconcileAttention({ session: judged(v, { lastEventMs: 7_000 }), nowMs: 10_000 })).toBeUndefined();
      expect(reconcileAttention({ session: judged(v, { activity: 'working' }), nowMs: 10_000 })).toBeUndefined();
    });

    it('an unanswered ask never expires on a clock', () => {
      const item = reconcileAttention({ session: judged({ kind: 'asks', quote: 'Ship it?', choices: [], atMs: 6_000 }), nowMs: 6_000 + 3 * 60 * 60_000 });
      expect(item?.state).toBe('open');
    });
  });

  it('a structural question that carried options is lifecycle, not heuristic', () => {
    const item = reconcileAttention({
      session: session({
        sessionId: 'sess-3b',
        activity: 'waiting_input',
        awaitingReason: 'question',
        question: { text: 'Pick one', reason: 'question', options: [{ label: 'A' }, { label: 'B' }] },
        lastActivityMs: 4000,
      }),
      nowMs: 10_000,
    });
    expect(item!.source).toBe('lifecycle');
  });

  it('disagreement: the open block wins over a conflicting session question', () => {
    const item = reconcileAttention({
      block: openQuestionBlock({ questions: [{ text: 'BLOCK: publish the release?' }] }),
      session: session({
        sessionId: 'sess-1',
        activity: 'waiting_input',
        awaitingReason: 'question',
        question: { text: 'SESSION: something else', reason: 'question' },
        lastActivityMs: 5000,
      }),
      nowMs: 10_000,
    });
    expect(item!.question?.text).toBe('BLOCK: publish the release?');
  });

  it('a session that is not waiting on anyone yields no attention item', () => {
    const item = reconcileAttention({
      session: session({ sessionId: 'sess-idle', activity: 'idle', lastActivityMs: 4000 }),
      nowMs: 10_000,
    });
    expect(item).toBeUndefined();
  });

  it('stale resurrection: a resolved generation stays gone while the session sits still', () => {
    const resolution: AttentionResolution = {
      blockId: blockIdForSession('sess-4'),
      generation: 't3000',
      resolvedAt: '2026-08-23T10:05:00.000Z',
      sourceCursor: { lastActivityMs: 3000 },
      reason: 'answered',
    };
    const stale = reconcileAttention({
      session: session({
        sessionId: 'sess-4',
        activity: 'waiting_input',
        awaitingReason: 'question',
        question: { text: 'Which one?', reason: 'question', options: [{ label: 'A' }] },
        lastActivityMs: 3000,
      }),
      resolution,
      nowMs: 10_000,
    });
    expect(stale).toBeUndefined();

    const fresh = reconcileAttention({
      session: session({
        sessionId: 'sess-4',
        activity: 'waiting_input',
        awaitingReason: 'question',
        question: { text: 'A different, later ask?', reason: 'question', options: [{ label: 'A' }] },
        lastActivityMs: 9000,
      }),
      resolution,
      nowMs: 10_000,
    });
    expect(fresh).toBeDefined();
    expect(fresh!.key).toBe('zion/sess-4/t9000');
  });

  it('expiry: a tombstone with reason expired suppresses the decayed heuristic candidate', () => {
    const resolution: AttentionResolution = {
      blockId: blockIdForSession('sess-5'),
      generation: 't7000',
      resolvedAt: '2026-08-23T10:05:00.000Z',
      sourceCursor: { lastActivityMs: 7000 },
      reason: 'expired',
    };
    const item = reconcileAttention({
      session: session({
        sessionId: 'sess-5',
        activity: 'waiting_input',
        awaitingReason: 'question',
        question: { text: 'inferred prose?', reason: 'question' },
        lastActivityMs: 6000,
      }),
      resolution,
      nowMs: 10_000,
    });
    expect(item).toBeUndefined();
  });

  it('a tombstone for a DIFFERENT session never suppresses this one', () => {
    const resolution: AttentionResolution = {
      blockId: blockIdForSession('other-session'),
      generation: 't3000',
      resolvedAt: '2026-08-23T10:05:00.000Z',
      sourceCursor: { lastActivityMs: 9_999_999 },
      reason: 'answered',
    };
    const item = reconcileAttention({
      session: session({
        sessionId: 'sess-6',
        activity: 'waiting_input',
        awaitingReason: 'question',
        question: { text: 'mine', reason: 'question', options: [{ label: 'A' }] },
        lastActivityMs: 3000,
      }),
      resolution,
      nowMs: 10_000,
    });
    expect(item).toBeDefined();
  });

  it('a new declared block is not suppressed when the session cursor is unresolvable', () => {
    const ts = '2026-08-27T12:00:00.000Z';
    const block = buildDeclaredBlock(
      { sessionId: 'sess-cloud', mailboxId: 'mbx', host: 'zion', runtime: 'claude' },
      { text: 'Need a new decision?', ts },
    );
    expect(block.sourceCursor?.lastActivityMs).toBe(Date.parse(ts));

    const resolution: AttentionResolution = {
      blockId: blockIdForSession('sess-cloud'),
      generation: '2026-08-27T11:00:00.000Z',
      resolvedAt: '2026-08-27T11:05:00.000Z',
      sourceCursor: { lastActivityMs: Date.parse('2026-08-27T11:00:00.000Z') },
      reason: 'answered',
    };

    const item = reconcileAttention({
      block,
      session: session({ sessionId: 'sess-cloud', activity: 'working' }),
      resolution,
      nowMs: Date.parse(ts),
    });
    expect(item).toBeDefined();
    expect(item!.kind).toBe('declared');
    expect(item!.key).toBe(`zion/sess-cloud/${ts}`);
    expect(item!.sourceCursor?.lastActivityMs).toBe(Date.parse(ts));
  });

  it('an open block whose generation was already resolved cannot resurrect', () => {
    const block = openQuestionBlock({ generation: 'gen-1', state: 'open', sourceCursor: { lastActivityMs: 3000 } });
    const resolution: AttentionResolution = {
      blockId: block.blockId,
      generation: 'gen-1',
      resolvedAt: '2026-08-23T10:05:00.000Z',
      sourceCursor: { lastActivityMs: 3000 },
      reason: 'answered',
    };
    const item = reconcileAttention({
      block,
      session: session({ sessionId: 'sess-1', activity: 'working', lastActivityMs: 3000 }),
      resolution,
      nowMs: 10_000,
    });
    expect(item).toBeUndefined();
  });

  it('reply capability is derived from the session context / host', () => {
    const q = { text: 'x', reason: 'question' as const, options: [{ label: 'A' }] };
    const base = { activity: 'waiting_input' as const, awaitingReason: 'question' as const, question: q, lastActivityMs: 1 };
    expect(reconcileAttention({ session: session({ sessionId: 'a', context: 'cloud', ...base }), nowMs: 9 })!.replyCapability).toBe('cloud');
    expect(reconcileAttention({ session: session({ sessionId: 'b', context: 'teams', ...base }), nowMs: 9 })!.replyCapability).toBe('team');
    expect(reconcileAttention({ session: session({ sessionId: 'c', host: 'tmux', ...base }), nowMs: 9 })!.replyCapability).toBe('tmux');
    expect(reconcileAttention({ session: session({ sessionId: 'd', context: 'headless', host: 'code', ...base }), nowMs: 9 })!.replyCapability).toBe('none');
  });

  it('a CLI-supplied PR signal raises a review item when a human is needed', () => {
    const pr: PullRequestAttentionSignal = { number: 2954, title: 'feed needs-you', needsHuman: true, reviewDecision: 'REVIEW_REQUIRED' };
    const item = reconcileAttention({
      session: session({ sessionId: 'sess-pr', activity: 'idle', lastActivityMs: 4000 }),
      pullRequest: pr,
      nowMs: 10_000,
    });
    expect(item).toBeDefined();
    expect(item!.kind).toBe('review');
    expect(item!.source).toBe('system');
    expect(item!.question?.text).toContain('#2954');
  });

  it('a PR that needs no human raises nothing', () => {
    const pr: PullRequestAttentionSignal = { number: 1, needsHuman: false };
    const item = reconcileAttention({
      session: session({ sessionId: 'sess-pr2', activity: 'idle', lastActivityMs: 4000 }),
      pullRequest: pr,
      nowMs: 10_000,
    });
    expect(item).toBeUndefined();
  });
});

describe('attentionFingerprint', () => {
  it('clusters identical asks and separates different ones', () => {
    const a = attentionFingerprint('question', { text: 'Publish now?', options: [{ label: 'yes' }, { label: 'no' }] });
    const b = attentionFingerprint('question', { text: 'Publish now?', options: [{ label: 'yes' }, { label: 'no' }] });
    const c = attentionFingerprint('question', { text: 'Different ask?' });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});

describe('feed lifecycle emission (real store, no mocking)', () => {
  it('answer advances the block to answered and writes an answered tombstone that suppresses a stale re-read', () => {
    const dir = tmpFeedDir();
    const block = buildDeclaredBlock(
      { sessionId: 'live-1', mailboxId: 'mbx', host: 'zion', runtime: 'claude' },
      { text: 'Publish the release?', safeDefault: 'wait' },
    );
    publishBlock(block, dir);
    const blockId = blockIdForSession('live-1');

    expect(deriveBlockState(readBlock(blockId, dir)!)).toBe('open');

    const res = recordAnswer(blockId, { answeredFrom: 'feed', answeredBy: 'operator' }, dir);
    expect(res).toEqual({ ok: true, record: readBlock(blockId, dir)!.answer });

    const answered = readBlock(blockId, dir)!;
    expect(deriveBlockState(answered)).toBe('answered');

    const tombstone = readResolution(blockId, dir);
    expect(tombstone?.reason).toBe('answered');
    expect(tombstone?.generation).toBe(block.generation);

    const item = reconcileAttention({
      block: answered,
      session: session({
        sessionId: 'live-1',
        activity: 'waiting_input',
        awaitingReason: 'question',
        question: { text: 'Publish the release?', reason: 'question' },
        lastActivityMs: 1000,
      }),
      resolution: tombstone,
      nowMs: 10_000,
    });
    expect(item).toBeUndefined();
  });

  it('continued advances the block to continued and writes a continued tombstone', () => {
    const dir = tmpFeedDir();
    const block = buildDeclaredBlock(
      { sessionId: 'live-2', mailboxId: 'mbx', host: 'zion', runtime: 'claude' },
      { text: 'Merge it?' },
    );
    publishBlock(block, dir);
    const blockId = blockIdForSession('live-2');

    recordAnswer(blockId, { answeredFrom: 'terminal' }, dir);
    recordContinued(blockId, dir);

    expect(deriveBlockState(readBlock(blockId, dir)!)).toBe('continued');
    expect(readResolution(blockId, dir)?.reason).toBe('continued');
  });

  it('clearing an unanswered open block records a session_advanced tombstone before removal', () => {
    const dir = tmpFeedDir();
    const block = buildDeclaredBlock(
      { sessionId: 'live-3', mailboxId: 'mbx', host: 'zion', runtime: 'claude' },
      { text: 'Still stuck?' },
    );
    publishBlock(block, dir);
    const blockId = blockIdForSession('live-3');

    expect(removeBlock(blockId, dir)).toBe(true);
    expect(readBlock(blockId, dir)).toBeUndefined();
    expect(readResolution(blockId, dir)?.reason).toBe('session_advanced');
  });
});

describe('attention urgency (PHNX-4369)', () => {
  const nowMs = Date.parse('2026-08-23T10:05:00.000Z');
  const sess = (partial: Partial<ActiveSession> = {}) => session({ sessionId: 'sess-1', ...partial });
  const permission = (text: string) => openQuestionBlock({
    kind: 'notification', notificationType: 'permission_prompt',
    sourceCursor: { lastActivityMs: Date.parse('2026-08-23T10:00:00.000Z') },
    questions: [{ text, header: 'Approval needed' }],
  });

  it('a permission that runs npm publish is urgent and says why, whatever the ticket priority', () => {
    const item = reconcileAttention({
      block: permission('Claude needs approval to run Bash: cd cli && npm publish --tag next'),
      session: sess({ lastEventMs: Date.parse('2026-08-23T09:59:00.000Z'), ticket: { id: 'PHNX-1' } } as Partial<ActiveSession>),
      ticketPriority: () => 4,
      nowMs,
    })!;
    expect(item).toMatchObject({ kind: 'permission', urgency: 'urgent', urgencyReason: 'Blocks a release (npm publish)' });
  });

  it('a command ask is matched on its command, not on a path that happens to say merge', () => {
    const item = reconcileAttention({ block: permission('Claude needs approval to run Edit: src/merge.ts'), session: sess({ lastEventMs: 1 }), nowMs })!;
    expect(item).toMatchObject({ urgency: 'normal' });
    expect(item.urgencyReason).toBeUndefined();
  });

  it('a question that asks to merge or deploy is urgent', () => {
    const item = reconcileAttention({ block: openQuestionBlock({ questions: [{ text: 'Ready to merge PR #12 into main?' }] }), session: sess(), nowMs })!;
    expect(item).toMatchObject({ urgency: 'urgent', urgencyReason: 'Blocks a merge' });
  });

  it.each([
    [1, 'urgent', 'Urgent ticket PHNX-3890'],
    [2, 'high', 'High ticket PHNX-3890'],
    [3, 'normal', undefined],
    [0, 'normal', undefined],
    [4, 'low', 'Low ticket PHNX-3890'],
    [undefined, 'normal', undefined],
  ])('Linear priority %s maps to %s', (priority, urgency, reason) => {
    const asked: string[] = [];
    const item = reconcileAttention({
      block: openQuestionBlock(),
      session: sess({ ticket: { id: 'PHNX-3890' } } as Partial<ActiveSession>),
      ticketPriority: (id) => { asked.push(id); return priority; },
      nowMs,
    })!;
    expect(asked).toEqual(['PHNX-3890']);
    expect(item.urgency).toBe(urgency);
    expect(item.urgencyReason).toBe(reason);
  });

  it('a session with nothing open never looks its ticket up', () => {
    const asked: string[] = [];
    expect(reconcileAttention({
      session: sess({ ticket: { id: 'PHNX-1' } } as Partial<ActiveSession>),
      ticketPriority: (id) => { asked.push(id); return 1; },
      nowMs,
    })).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it('a block that names its ticket is ranked by it when the session row carries none', () => {
    const item = reconcileAttention({ block: openQuestionBlock({ ticket: 'PHNX-9' }), session: sess(), ticketPriority: () => 2, nowMs })!;
    expect(item).toMatchObject({ urgency: 'high', urgencyReason: 'High ticket PHNX-9' });
  });
});
