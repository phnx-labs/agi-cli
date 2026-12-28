import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  DEFAULT_POLICY,
  loadPolicy,
  blockClass,
  isPhoneUrgent,
  isTimedOut,
  applyPolicyToBlock,
} from './feed-policy.js';
import { getAnswerRecord, readResolution, publishBlock, readBlock, listBlocks, recordAnswer, deriveBlockState, blockIdForSession, type OpenBlock } from './feed/feed.js';
import { mailboxDir, readBox } from './mailbox.js';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agents-policy-test-'));
}

function makeBlock(sessionId: string, opts?: Partial<OpenBlock>): OpenBlock {
  return {
    blockId: blockIdForSession(sessionId),
    sessionId,
    mailboxId: sessionId,
    host: 'test-host',
    runtime: 'claude',
    ts: new Date().toISOString(),
    questions: [{ text: 'Deploy?' }],
    ...opts,
  };
}

describe('feed policy', () => {
  it('loads defaults when policy file is missing', () => {
    const dir = tmpDir();
    expect(loadPolicy(dir)).toEqual(DEFAULT_POLICY);
  });

  it('loads custom policy from yaml', () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'feed-policy.yaml'), `approval:
  timeoutMinutes: 10
  safeDefault: "no"
decision:
  timeoutMinutes: 120
phoneNotifyThreshold: high
`, 'utf-8');
    const p = loadPolicy(dir);
    expect(p.approval).toEqual({ timeoutMinutes: 10, safeDefault: 'no' });
    expect(p.decision.timeoutMinutes).toBe(120);
    expect(p.phoneNotifyThreshold).toBe('high');
  });

  it('uses class-specific defaults for partial policy sections', () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'feed-policy.yaml'), 'decision: {}\n', 'utf-8');

    const p = loadPolicy(dir);

    expect(p.approval).toEqual(DEFAULT_POLICY.approval);
    expect(p.decision).toEqual(DEFAULT_POLICY.decision);
  });

  it('classifies blocks', () => {
    expect(blockClass(makeBlock('a', { blockClass: 'approval' }))).toBe('approval');
    expect(blockClass(makeBlock('a', { blockClass: 'decision' }))).toBe('decision');
    expect(blockClass(makeBlock('a', {}))).toBe('approval');
  });

  it('decides phone urgency by cost threshold', () => {
    const policy = loadPolicy(tmpDir());
    expect(isPhoneUrgent(makeBlock('a', { costOfDelay: 'low' }), policy)).toBe(false);
    expect(isPhoneUrgent(makeBlock('a', { costOfDelay: 'high' }), policy)).toBe(true);
    expect(isPhoneUrgent(makeBlock('a', { costOfDelay: 'high', answer: { answeredAt: '', answeredFrom: 'feed' } }), policy)).toBe(false);
  });

  it('times out after configured minutes', () => {
    const now = new Date('2026-01-01T00:35:00.000Z');
    const block = makeBlock('a', { ts: '2026-01-01T00:00:00.000Z', blockClass: 'approval' });
    expect(isTimedOut(block, DEFAULT_POLICY, now)).toBe(true);
    const early = makeBlock('a', { ts: '2026-01-01T00:10:00.000Z', blockClass: 'approval' });
    expect(isTimedOut(early, DEFAULT_POLICY, now)).toBe(false);
  });

  it('keeps an approval open when its default cannot be enqueued and retries once repaired', () => {
    const dir = tmpDir();
    const box = path.join(dir, 'mail');
    const block = makeBlock('approval', { safeDefault: 'deny', ts: '2001-01-01T00:00:00Z' });
    const apply = () => applyPolicyToBlock(readBlock(block.blockId, dir)!, DEFAULT_POLICY, new Date(), dir, box);
    try {
      publishBlock(block, dir);
      fs.writeFileSync(box, '');
      expect(apply().action).toBe('none');
      expect(readBlock(block.blockId, dir)).toEqual(block);
      expect(getAnswerRecord(block.blockId, dir)).toBeUndefined();
      expect(readResolution(block.blockId, dir)).toBeUndefined();
      fs.unlinkSync(box);
      expect(apply().action).toBe('defaulted');
      expect(readResolution(block.blockId, dir)).toMatchObject({ generation: block.ts, reason: 'answered' });
      expect(apply().action).toBe('none');
      expect(readBox(mailboxDir(block.mailboxId, box))).toHaveLength(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('auto-defaults an approval block after timeout', () => {
    const dir = tmpDir();
    const mailboxRoot = tmpDir();
    const ts = '2026-01-01T00:00:00.000Z';
    publishBlock(makeBlock('a', { blockClass: 'approval', safeDefault: 'deny', ts }), dir);
    const policy = DEFAULT_POLICY;
    const now = new Date('2026-01-01T00:35:00.000Z');

    const result = applyPolicyToBlock(readBlock(blockIdForSession('a'), dir)!, policy, now, dir, mailboxRoot);

    expect(result.action).toBe('defaulted');
    const updated = readBlock(blockIdForSession('a'), dir)!;
    expect(updated.answer?.answeredFrom).toBe('policy');
    expect(updated.defaultedAt).toBeTruthy();
    expect(readBox(mailboxDir('a', mailboxRoot)).map((m) => m.text)).toEqual(['deny']);
    expect(fs.existsSync(path.join(dir, 'a'))).toBe(false);
  });

  it('honors a block-level timeout before the global policy timeout', () => {
    const dir = tmpDir();
    const mailboxRoot = tmpDir();
    publishBlock(makeBlock('fast', {
      blockClass: 'approval',
      safeDefault: 'No',
      timeoutMinutes: 5,
      ts: '2026-01-01T00:00:00.000Z',
    }), dir);
    const now = new Date('2026-01-01T00:06:00.000Z');

    const result = applyPolicyToBlock(readBlock(blockIdForSession('fast'), dir)!, DEFAULT_POLICY, now, dir, mailboxRoot);

    expect(result.action).toBe('defaulted');
    expect(readBox(mailboxDir('fast', mailboxRoot)).map((m) => m.text)).toEqual(['No']);
  });

  it('hard-parks a decision block after timeout', () => {
    const dir = tmpDir();
    const ts = '2026-01-01T00:00:00.000Z';
    publishBlock(makeBlock('a', { blockClass: 'decision', ts }), dir);
    const policy = DEFAULT_POLICY;
    const now = new Date('2026-01-01T01:05:00.000Z');

    const result = applyPolicyToBlock(readBlock(blockIdForSession('a'), dir)!, policy, now, dir);

    expect(result.action).toBe('parked');
    const updated = readBlock(blockIdForSession('a'), dir)!;
    expect(updated.parkedAt).toBeTruthy();
  });

  it('does nothing before timeout or after answer', () => {
    const dir = tmpDir();
    publishBlock(makeBlock('a', { blockClass: 'approval', safeDefault: 'deny' }), dir);
    const now = new Date();
    const policy = DEFAULT_POLICY;

    expect(applyPolicyToBlock(readBlock(blockIdForSession('a'), dir)!, policy, now, dir).action).toBe('none');
  });

  it('keeps a pending, unconfirmed answer actionable — a claim never silences escalation', () => {
    const dir = tmpDir();
    publishBlock(makeBlock('p', { blockClass: 'decision', costOfDelay: 'high', ts: '2026-01-01T00:00:00.000Z' }), dir);
    const pending = recordAnswer(blockIdForSession('p'), { answeredFrom: 'feed' }, dir, { pending: true });
    expect(pending.ok).toBe(true);

    const block = readBlock(blockIdForSession('p'), dir)!;
    expect(block.answer).toBeTruthy();
    expect(deriveBlockState(block)).toBe('open');

    expect(isPhoneUrgent(block, DEFAULT_POLICY)).toBe(true);

    const now = new Date('2026-01-01T01:05:00.000Z');
    expect(applyPolicyToBlock(block, DEFAULT_POLICY, now, dir).action).toBe('parked');
  });
});
