import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ActiveSession } from '../session/active.js';
import { isTmuxInstalled, runTmux } from '../tmux/binary.js';
import { createSession, killAll } from '../tmux/session.js';
import { BRACKETED_PASTE_START, BRACKETED_PASTE_END } from '../terminal/inject.js';
import {
  blockIdForSession, confirmAnswerResolution, deriveBlockState, getAnswerRecord, getBlockReceipts,
  latestMessageReceipt, publishBlock, readBlock, readResolution, recordAnswer, recordMessageReceipt,
  rollbackAnswerClaim, RELEASE_TOKEN_STALE_MS,
  type OpenBlock,
} from './feed.js';
import { reconcileAttention } from './attention.js';
import { readTabDelivery } from './tab-delivery.js';
import { isOpenQuestionBlock, resolveAnswerRoute } from '../answer-router.js';
import { groupBlocksByOutcome } from '../feed-outcome.js';
import { enqueue, mailboxDir, readBox, sweepExpired } from '../mailbox.js';
import { resetPullRequestStatusCache } from './pr-status.js';
import {
  answerOwnerIsLocal, checkAnswerDelivery, claimAndRouteAttentionAnswer, classifyReceipt,
  forwardFeedAnswer, parseAttentionKey, remoteAnswerArgv, STRANDED_CLAIM_MS,
} from './answer.js';

let tmp: string;
const originalPath = process.env.PATH;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'answer-delivery-'));
  resetPullRequestStatusCache();
});
afterEach(() => {
  process.env.PATH = originalPath;
  fs.rmSync(tmp, { recursive: true, force: true });
});

function dir(name: string): string {
  const made = path.join(tmp, name);
  fs.mkdirSync(made, { recursive: true });
  return made;
}

function script(binDir: string, name: string, body: string): string {
  const file = path.join(binDir, name);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  process.env.PATH = `${binDir}${path.delimiter}${originalPath}`;
  return file;
}

function recordedArgv(file: string): string[] {
  const raw = fs.readFileSync(file, 'utf8');
  return raw.split('\0').slice(0, -1);
}

function parkedSession(sessionId: string, over: Partial<ActiveSession> = {}): ActiveSession {
  return {
    context: 'terminal', kind: 'claude', host: 'worker', sessionId, agentId: sessionId,
    status: 'running', ...over,
  } as ActiveSession;
}

function questionBlock(sessionId: string, over: Partial<OpenBlock> = {}): OpenBlock {
  return {
    blockId: blockIdForSession(sessionId), sessionId, mailboxId: sessionId, host: 'worker',
    runtime: 'claude', ts: '2026-09-13T10:00:00.000Z',
    questions: [{ text: 'What next?' }], ...over,
  };
}


describe('attention key', () => {
  it('parses host, session and generation, and refuses a malformed key', () => {
    expect(parseAttentionKey('zion/sess-1/gen-9')).toEqual({ host: 'zion', sessionId: 'sess-1', generation: 'gen-9' });
    expect(() => parseAttentionKey('nohostorgeneration')).toThrow('Malformed attention key');
    expect(() => parseAttentionKey('zion/sess-1/')).toThrow('Malformed attention key');
  });

  it('treats a `.local` suffix as this machine, not a remote hop', () => {
    expect(answerOwnerIsLocal('Yosemite-M4.local', 'yosemite-m4')).toBe(true);
    expect(answerOwnerIsLocal('mac-mini', 'yosemite-m4')).toBe(false);
  });
});


describe('forwardFeedAnswer over a real ssh child', () => {
  function fakeSsh(bin: string): void {
    script(bin, 'ssh', 'for last; do :; done\nexec sh -c "$last"');
  }

  it('preserves a multiline answer and shell metacharacters byte-for-byte', async () => {
    const bin = dir('bin');
    const argvFile = path.join(tmp, 'argv');
    fakeSsh(bin);
    script(bin, 'agents', [
      `: > "${argvFile}"`,
      `for a in "$@"; do printf '%s\\0' "$a" >> "${argvFile}"; done`,
      `printf '{"status":"delivered","delivery":"receipt","resolved":false,"attentionKey":"%s","receipt":{"msgId":"m1","status":"queued","at":"2026-09-13T00:00:00.000Z"}}\\n' "$3"`,
    ].join('\n'));

    const answer = 'line one\nline two $(whoami) `id` "quoted" \'single\' ; rm -rf / && echo $HOME | cat > /tmp/x';
    const result = await forwardFeedAnswer({
      host: 'worker', attentionKey: 'worker/sess-remote/gen-1', text: answer, timeoutMs: 10_000,
    });

    expect(result.status).toBe('delivered');
    const argv = recordedArgv(argvFile);
    expect(argv).toEqual(['feed', 'answer', 'worker/sess-remote/gen-1', '--json', '--text', answer]);
    expect(argv[5]).toContain('$(whoami)');
    expect(argv[5]).toContain('\n');
    expect(fs.existsSync('/tmp/x')).toBe(false);
  });

  it('reports a timeout as UNKNOWN, not a confirmed failure — the remote may have delivered', async () => {
    const bin = dir('bin');
    script(bin, 'ssh', 'sleep 20');
    const startedAt = Date.now();
    const result = await forwardFeedAnswer({
      host: 'worker', attentionKey: 'worker/sess-slow/gen-1', text: 'go', timeoutMs: 400,
    });
    expect(result.status).toBe('unknown');
    expect(result.delivery).toBe('unconfirmed');
    expect(result.resolved).toBe(false);
    expect(result.reason).toMatch(/Check delivery rather than resending/);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it('never trusts a receipt that is about a different attention key', async () => {
    const bin = dir('bin');
    fakeSsh(bin);
    script(bin, 'agents', `printf '{"status":"delivered","delivery":"receipt","resolved":false,"attentionKey":"worker/someone-else/gen-9"}\\n'`);
    const result = await forwardFeedAnswer({
      host: 'worker', attentionKey: 'worker/sess-mine/gen-1', text: 'go', timeoutMs: 10_000,
    });
    expect(result.status).toBe('unknown');
    expect(result.delivery).toBe('unconfirmed');
    expect(result.receipt).toBeUndefined();
    expect(result.reason).toMatch(/reported 'worker\/someone-else\/gen-9', not 'worker\/sess-mine\/gen-1'/);
  });

  it('treats a delivered-then-truncated remote reply as unknown, not a safe retry', async () => {
    const bin = dir('bin');
    fakeSsh(bin);
    script(bin, 'agents', 'echo "panic: connection reset" >&2\nexit 1');
    const result = await forwardFeedAnswer({
      host: 'worker', attentionKey: 'worker/sess-mine/gen-1', text: 'go', timeoutMs: 10_000,
    });
    expect(result.status).toBe('unknown');
    expect(result.reason).toMatch(/no JSON receipt/);
  });

  it('reports an ssh failure as UNKNOWN — non-delivery is unprovable once dispatched', async () => {
    const bin = dir('bin');
    script(bin, 'ssh', 'echo "ssh: connect to host worker port 22: No route to host" >&2\nexit 255');
    const result = await forwardFeedAnswer({
      host: 'worker', attentionKey: 'worker/sess-mine/gen-1', text: 'go', timeoutMs: 10_000,
    });
    expect(result.status).toBe('unknown');
    expect(result.delivery).toBe('unconfirmed');
    expect(result.reason).toMatch(/No route to host/);
  });

  it('refuses a remote result whose receipt is about a different ask', async () => {
    const bin = dir('bin');
    script(bin, 'ssh', 'for last; do :; done\nexec sh -c "$last"');
    script(bin, 'agents', `printf '{"status":"delivered","delivery":"receipt","resolved":false,"attentionKey":"worker/sess-mine/gen-1","receipt":{"msgId":"m1","status":"queued","at":"x","generation":"SOME-OTHER-ASK"}}\\n'`);
    const result = await forwardFeedAnswer({
      host: 'worker', attentionKey: 'worker/sess-mine/gen-1', text: 'go', timeoutMs: 10_000,
    });
    expect(result.status).toBe('unknown');
    expect(result.reason).toMatch(/receipt for ask 'SOME-OTHER-ASK'/);
  });

  it('refuses a remote result calling a dropped message a delivery', async () => {
    const bin = dir('bin');
    script(bin, 'ssh', 'for last; do :; done\nexec sh -c "$last"');
    script(bin, 'agents', `printf '{"status":"delivered","delivery":"receipt","resolved":false,"attentionKey":"worker/sess-mine/gen-1","receipt":{"msgId":"m1","status":"dropped","at":"x"}}\\n'`);
    const result = await forwardFeedAnswer({
      host: 'worker', attentionKey: 'worker/sess-mine/gen-1', text: 'go', timeoutMs: 10_000,
    });
    expect(result.status).toBe('unknown');
    expect(result.reason).toMatch(/delivery 'receipt' for a 'dropped' message/);
  });

  it('rejects a shape-invalid remote reply that claims a receipt without one', async () => {
    const bin = dir('bin');
    fakeSsh(bin);
    script(bin, 'agents', `printf '{"status":"delivered","delivery":"receipt","resolved":false,"attentionKey":"worker/sess-mine/gen-1"}\\n'`);
    const result = await forwardFeedAnswer({
      host: 'worker', attentionKey: 'worker/sess-mine/gen-1', text: 'go', timeoutMs: 10_000,
    });
    expect(result.status).toBe('unknown');
    expect(result.reason).toMatch(/claimed a receipt without one/);
  });

  it('carries --check through to the remote as a read-only request', () => {
    expect(remoteAnswerArgv({ attentionKey: 'w/s/g', check: true })).toEqual(
      ['agents', 'feed', 'answer', 'w/s/g', '--json', '--check'],
    );
  });
});


describe('answer targeting', () => {
  it('never answers a different session that is also pending', async () => {
    const feedRoot = dir('feed');
    const mailboxRoot = dir('mail');
    const mine = parkedSession('mine');
    const theirs = parkedSession('theirs');
    publishBlock(questionBlock('mine'), feedRoot);
    publishBlock(questionBlock('theirs'), feedRoot);
    const key = reconcileAttention({ block: questionBlock('mine'), session: mine, nowMs: Date.now() })!.key;

    await claimAndRouteAttentionAnswer({
      attentionKey: key, text: 'for mine only', operator: { verified: false, label: 'op' },
      feedRoot, mailboxRoot, sessions: [theirs, mine],
    });

    expect(fs.readdirSync(path.join(mailboxRoot, 'mine', 'inbox'))).toHaveLength(1);
    expect(fs.existsSync(path.join(mailboxRoot, 'theirs'))).toBe(false);
    expect(getAnswerRecord(blockIdForSession('theirs'), feedRoot)).toBeUndefined();
  });

  it('refuses a stale key once the session has moved to a new question', async () => {
    const feedRoot = dir('feed');
    const mailboxRoot = dir('mail');
    const session = parkedSession('moved');
    const first = questionBlock('moved', { questions: [{ text: 'Ship it?' }] });
    publishBlock(first, feedRoot);
    const staleKey = reconcileAttention({ block: first, session, nowMs: Date.now() })!.key;

    const second = questionBlock('moved', { ts: '2026-09-13T11:00:00.000Z', questions: [{ text: 'Roll back?' }] });
    publishBlock(second, feedRoot);

    await expect(claimAndRouteAttentionAnswer({
      attentionKey: staleKey, text: 'yes', operator: { verified: false, label: 'op' },
      feedRoot, mailboxRoot, sessions: [session],
    })).rejects.toThrow(/no longer the open request/);
    expect(getAnswerRecord(blockIdForSession('moved'), feedRoot)).toBeUndefined();
    expect(fs.existsSync(path.join(mailboxRoot, 'moved'))).toBe(false);
  });

  it('names the missing session instead of scanning every other one', async () => {
    await expect(claimAndRouteAttentionAnswer({
      attentionKey: 'worker/ghost/gen-1', text: 'hi', operator: { verified: false },
      feedRoot: dir('feed'), mailboxRoot: dir('mail'), sessions: [parkedSession('other')],
    })).rejects.toThrow("No live session 'ghost' here");
  });
});


describe('PR enrichment', () => {
  function stallingGh(bin: string, marker: string): void {
    script(bin, 'gh', `touch "${marker}"\nsleep 20`);
  }

  it('answers an ordinary question without ever running gh', async () => {
    const bin = dir('bin');
    const feedRoot = dir('feed');
    const mailboxRoot = dir('mail');
    const marker = path.join(tmp, 'gh-ran');
    stallingGh(bin, marker);

    const session = parkedSession('with-pr', { cwd: tmp, pr: { number: 7, url: 'https://example.test/pr/7' } } as Partial<ActiveSession>);
    publishBlock(questionBlock('with-pr'), feedRoot);
    const key = reconcileAttention({ block: questionBlock('with-pr'), session, nowMs: Date.now() })!.key;

    const startedAt = Date.now();
    const result = await claimAndRouteAttentionAnswer({
      attentionKey: key, text: 'ship it', operator: { verified: false, label: 'op' },
      feedRoot, mailboxRoot, sessions: [session],
    });

    expect(result.status).toBe('delivered');
    expect(fs.existsSync(marker)).toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  });

  it('still enriches when the key IS a PR review, so the fallback was narrowed and not deleted', async () => {
    const bin = dir('bin');
    const feedRoot = dir('feed');
    const mailboxRoot = dir('mail');
    script(bin, 'gh', `printf '{"number":7,"title":"Fix it","state":"OPEN","isDraft":false,"reviewDecision":"REVIEW_REQUIRED","mergeable":"MERGEABLE","statusCheckRollup":[]}'`);

    const session = parkedSession('review-me', {
      cwd: tmp, activity: 'working', pr: { number: 7, url: 'https://example.test/pr/7' },
    } as Partial<ActiveSession>);
    const key = `worker/review-me/pr7:REVIEW_REQUIRED`;

    const result = await claimAndRouteAttentionAnswer({
      attentionKey: key, text: 'approving', operator: { verified: false, label: 'op' },
      feedRoot, mailboxRoot, sessions: [session],
    });
    expect(result.status).toBe('delivered');
    const inbox = path.join(mailboxRoot, 'review-me', 'inbox');
    const delivered = JSON.parse(fs.readFileSync(path.join(inbox, fs.readdirSync(inbox)[0]), 'utf8')) as { text: string };
    expect(delivered.text).toBe('approving');
  });
});


describe('claims reconciled against real receipts', () => {
  it('a repeat answer reports the FIRST delivery\'s real receipt and enqueues nothing new', async () => {
    const feedRoot = dir('feed');
    const mailboxRoot = dir('mail');
    const session = parkedSession('once');
    publishBlock(questionBlock('once'), feedRoot);
    const key = reconcileAttention({ block: questionBlock('once'), session, nowMs: Date.now() })!.key;
    const common = { attentionKey: key, operator: { verified: false, label: 'op' }, feedRoot, mailboxRoot, sessions: [session] };

    const first = await claimAndRouteAttentionAnswer({ ...common, text: 'first' });
    const second = await claimAndRouteAttentionAnswer({ ...common, text: 'second' });

    expect(first.status).toBe('delivered');
    expect(second.status).toBe('already_answered');
    expect(second.receipt?.msgId).toBe(first.receipt?.msgId);
    expect(fs.readdirSync(path.join(mailboxRoot, 'once', 'inbox'))).toHaveLength(1);
    expect(getBlockReceipts(blockIdForSession('once'), feedRoot)).toHaveLength(1);
  });

  it('a queued receipt is delivery, never resolution — and dropped/expired are failures', () => {
    expect(classifyReceipt({ msgId: 'm', status: 'queued', at: 'x' })).toEqual({ delivery: 'receipt', resolved: false });
    expect(classifyReceipt({ msgId: 'm', status: 'consumed', at: 'x' })).toEqual({ delivery: 'receipt', resolved: true });
    expect(classifyReceipt({ msgId: 'm', status: 'continued', at: 'x' })).toEqual({ delivery: 'receipt', resolved: true });
    expect(classifyReceipt({ msgId: 'm', status: 'dropped', at: 'x' })).toEqual({ delivery: 'failed', resolved: false });
    expect(classifyReceipt({ msgId: 'm', status: 'expired', at: 'x' })).toEqual({ delivery: 'failed', resolved: false });
  });

  it('reports a dropped receipt as a failure rather than an answered item', async () => {
    const feedRoot = dir('feed');
    const mailboxRoot = dir('mail');
    const session = parkedSession('dead-letter');
    const block = questionBlock('dead-letter');
    publishBlock(block, feedRoot);
    const key = reconcileAttention({ block, session, nowMs: Date.now() })!.key;
    recordAnswer(block.blockId, { answeredFrom: 'feed', answeredBy: 'op' }, feedRoot);
    recordMessageReceipt(block.blockId, { msgId: 'm1', status: 'dropped', at: '2026-09-13T10:05:00.000Z', generation: block.ts, attempt: getAnswerRecord(block.blockId, feedRoot)!.answeredAt }, feedRoot);

    const result = await claimAndRouteAttentionAnswer({
      attentionKey: key, text: 'retry', operator: { verified: false, label: 'op' },
      feedRoot, mailboxRoot, sessions: [session],
    });
    expect(result.status).toBe('failed');
    expect(result.delivery).toBe('failed');
    expect(result.resolved).toBe(false);
    expect(latestMessageReceipt(block.blockId, feedRoot)?.status).toBe('dropped');
  });

  it('preserves a newer generation when releasing the previous claim', () => {
    const root = dir('feed');
    const block = questionBlock('replacement');
    publishBlock(block, root);
    const claim = recordAnswer(block.blockId, { answeredFrom: 'feed' }, root, { pending: true });
    if (!claim.ok) throw new Error('expected claim');
    const next = { ...block, generation: 'second' };
    publishBlock(next, root);
    expect(rollbackAnswerClaim(block.blockId, claim.record.answeredAt, block, undefined, root)).toBe(false);
    expect(readBlock(block.blockId, root)).toEqual(next);
    expect(getAnswerRecord(block.blockId, root)).toBeUndefined();
  });

  it('reuses an automatic delivery after the writer exits without confirming it', async () => {
    const feedRoot = dir('feed');
    const mailboxRoot = dir('mail');
    const session = parkedSession('auto');
    const block = questionBlock('auto', { generation: 'first' });
    publishBlock(block, feedRoot);
    publishBlock(questionBlock('next'), feedRoot);
    const key = reconcileAttention({ block, session, nowMs: Date.now() })!.key;
    const obstacle = path.join(feedRoot, 'resolutions', block.blockId + '.json');
    fs.mkdirSync(obstacle, { recursive: true });
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import { listBlocks } from './feed.ts';
      import { filterBlocksForFeed } from '../ask-classifier.ts';
      const [root, mailboxRoot] = process.argv.slice(-2);
      filterBlocksForFeed(listBlocks(root), { root, mailboxRoot, apply: true });
    `, feedRoot, mailboxRoot], { cwd: import.meta.dirname, encoding: 'utf8' });
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stderr)).toEqual({ event: 'feed.stall.confirm.failed', blockId: block.blockId });
    expect(readBox(mailboxDir('next', mailboxRoot))).toHaveLength(1);
    fs.rmdirSync(obstacle);
    const marker = getAnswerRecord(block.blockId, feedRoot)!;
    const box = mailboxDir(block.mailboxId, mailboxRoot);
    const messages = readBox(box);
    expect(messages).toMatchObject([{ generation: block.generation, attempt: marker.answeredAt }]);
    expect(readResolution(block.blockId, feedRoot)).toBeUndefined();
    const answeredAt = new Date(Date.now() - STRANDED_CLAIM_MS - 1000).toISOString();
    fs.writeFileSync(path.join(feedRoot, 'answered', block.blockId + '.json'), JSON.stringify({ ...marker, answeredAt }));
    const result = await claimAndRouteAttentionAnswer({
      attentionKey: key, text: messages[0].text, operator: { verified: false }, feedRoot, mailboxRoot, sessions: [session],
    });
    expect(result.status).toBe('delivered');
    expect(result.receipt?.msgId).toBe(messages[0].msgId);
    expect(readBox(box)).toEqual(messages);
  });

  it('adopts a claim a kill stranded, completes it once, and does not double-enqueue', async () => {
    const feedRoot = dir('feed');
    const mailboxRoot = dir('mail');
    const session = parkedSession('stranded');
    const block = questionBlock('stranded');
    publishBlock(block, feedRoot);
    const key = reconcileAttention({ block, session, nowMs: Date.now() })!.key;

    const markerDir = path.join(feedRoot, 'answered');
    fs.mkdirSync(markerDir, { recursive: true });
    fs.writeFileSync(path.join(markerDir, `${block.blockId}.json`), JSON.stringify({
      answeredAt: new Date(Date.now() - STRANDED_CLAIM_MS - 5_000).toISOString(),
      answeredFrom: 'feed', answeredBy: 'killed-run',
    }));
    expect(latestMessageReceipt(block.blockId, feedRoot)).toBeUndefined();

    const common = { attentionKey: key, text: 'finish it', operator: { verified: false, label: 'op' }, feedRoot, mailboxRoot, sessions: [session] };
    const adopted = await claimAndRouteAttentionAnswer(common);
    expect(adopted.status).toBe('delivered');
    expect(adopted.receipt?.status).toBe('queued');

    const again = await claimAndRouteAttentionAnswer(common);
    expect(again.status).toBe('already_answered');
    expect(fs.readdirSync(path.join(mailboxRoot, 'stranded', 'inbox'))).toHaveLength(1);
  });

  it('leaves a FRESH claim alone — an in-flight delivery is never adopted', async () => {
    const feedRoot = dir('feed');
    const mailboxRoot = dir('mail');
    const session = parkedSession('inflight');
    const block = questionBlock('inflight');
    publishBlock(block, feedRoot);
    const key = reconcileAttention({ block, session, nowMs: Date.now() })!.key;
    recordAnswer(block.blockId, { answeredFrom: 'feed', answeredBy: 'holder' }, feedRoot);

    const result = await claimAndRouteAttentionAnswer({
      attentionKey: key, text: 'me too', operator: { verified: false, label: 'op' },
      feedRoot, mailboxRoot, sessions: [session],
    });
    expect(result.status).toBe('unknown');
    expect(result.delivery).toBe('unconfirmed');
    expect(result.reason).toMatch(/Check delivery rather than resending/);
    expect(fs.existsSync(path.join(mailboxRoot, 'inflight'))).toBe(false);
  });
});

describe('stranded-claim replay is bound to the ask and the rail', () => {
  function strandClaim(blockId: string, feedRoot: string, ageMs: number): string {
    const answeredAt = new Date(Date.now() - ageMs).toISOString();
    const dir = path.join(feedRoot, 'answered');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${blockId}.json`), JSON.stringify({
      answeredAt, answeredFrom: 'feed', answeredBy: 'killed-run',
    }));
    return answeredAt;
  }

  it.each(['inbox', 'processing', 'consumed'])('checks the actual answer in %s before replay', async state => {
    for (const same of [true, false]) {
      const id = same ? 'same' : 'different';
      const feedRoot = dir('feed');
      const mailboxRoot = dir('mail');
      const session = parkedSession(id);
      const block = questionBlock(id);
      publishBlock(block, feedRoot);
      const attentionKey = reconcileAttention({ block, session, nowMs: Date.now() })!.key;
      const attempt = strandClaim(block.blockId, feedRoot, STRANDED_CLAIM_MS + 5000);
      const box = mailboxDir(id, mailboxRoot);
      const text = 'Yes, continue.';
      const msgId = enqueue(box, { to: id, text, blockId: block.blockId, generation: block.ts, attempt });
      const name = msgId + '.json';
      if (state !== 'inbox') fs.renameSync(path.join(box, 'inbox', name), path.join(box, state, name));
      const result = await claimAndRouteAttentionAnswer({
        attentionKey, text: same ? text : 'No, stop', operator: { verified: false }, feedRoot, mailboxRoot, sessions: [session],
      });
      expect(result.status).toBe(same ? 'delivered' : 'already_answered');
      expect(result.receipt).toMatchObject({ msgId, attempt, status: state === 'consumed' ? 'consumed' : 'queued' });
      if (!same) expect(result.reason).toContain(JSON.stringify(text));
      expect(readBox(box)).toMatchObject([{ text, msgId, state }]);
    }
  });

  it.each(['swept', 'not yet swept'])('answers again when the stranded message has expired and is %s', async state => {
    const feedRoot = dir('feed');
    const mailboxRoot = dir('mail');
    const session = parkedSession('expired');
    const block = questionBlock('expired');
    publishBlock(block, feedRoot);
    const attentionKey = reconcileAttention({ block, session, nowMs: Date.now() })!.key;
    const attempt = strandClaim(block.blockId, feedRoot, STRANDED_CLAIM_MS + 5_000);
    const box = mailboxDir('expired', mailboxRoot);
    enqueue(box, { to: 'expired', text: 'Yes, continue.', blockId: block.blockId, generation: block.ts, attempt, ttlSeconds: 0.001 });
    await new Promise(resolve => setTimeout(resolve, 10));
    if (state === 'swept') expect(sweepExpired(box, 'expired', new Date(), feedRoot)).toBe(1);

    const common = { attentionKey, operator: { verified: false, label: 'op' }, feedRoot, mailboxRoot, sessions: [session] };
    const first = await claimAndRouteAttentionAnswer({ ...common, text: 'No, stop' });
    expect(first).toMatchObject({ status: 'delivered', receipt: { status: 'queued' } });
    const second = await claimAndRouteAttentionAnswer({ ...common, text: 'No, stop' });
    expect(second).toMatchObject({ status: 'already_answered', receipt: { msgId: first.receipt!.msgId } });
    expect(readBox(box)).toMatchObject([
      { text: 'Yes, continue.', state: 'consumed', dropped: 'expired' },
      { text: 'No, stop', state: 'inbox' },
    ]);
  });

  it("lets a person answer again when the agent never read their first answer and it expired", async () => {
    const feedRoot = dir('feed');
    const mailboxRoot = dir('mail');
    const session = parkedSession('unread');
    const block = questionBlock('unread');
    publishBlock(block, feedRoot);
    const attentionKey = reconcileAttention({ block, session, nowMs: Date.now() })!.key;
    const common = { attentionKey, operator: { verified: false, label: 'op' }, feedRoot, mailboxRoot, sessions: [session] };
    expect((await claimAndRouteAttentionAnswer({ ...common, text: 'first' })).status).toBe('delivered');

    const held = readBlock(block.blockId, feedRoot)!;
    const answeredAt = strandClaim(block.blockId, feedRoot, 25 * 3_600_000);
    publishBlock({ ...held, ...(held.answer ? { answer: { ...held.answer, answeredAt } } : {}) }, feedRoot);
    const box = mailboxDir('unread', mailboxRoot);
    expect(sweepExpired(box, 'unread', new Date(Date.now() + 25 * 3_600_000), feedRoot)).toBe(1);

    const retry = await claimAndRouteAttentionAnswer({ ...common, text: 'second' });
    expect(retry).toMatchObject({ status: 'delivered', receipt: { status: 'queued' } });
    expect((await claimAndRouteAttentionAnswer({ ...common, text: 'third' })).status).toBe('already_answered');
    expect(readBox(box).filter(msg => !msg.dropped).map(msg => msg.text)).toEqual(['second']);
  });

  it("does not mistake an OLD question's queued message for this question's delivery", async () => {
    const feedRoot = dir('feed');
    const mailboxRoot = dir('mail');
    const session = parkedSession('two-asks');

    enqueue(mailboxDir('two-asks', mailboxRoot), {
      to: 'two-asks', text: 'answer to the FIRST question', blockId: blockIdForSession('two-asks'),
      generation: '2026-09-13T10:00:00.000Z', attempt: '2026-09-13T10:00:01.000Z',
    });

    const q2 = questionBlock('two-asks', { ts: '2026-09-13T12:00:00.000Z', questions: [{ text: 'Second question?' }] });
    publishBlock(q2, feedRoot);
    const q2Key = reconcileAttention({ block: q2, session, nowMs: Date.now() })!.key;
    strandClaim(q2.blockId, feedRoot, STRANDED_CLAIM_MS + 5_000);

    const result = await claimAndRouteAttentionAnswer({
      attentionKey: q2Key, text: 'answer to the SECOND question',
      operator: { verified: false, label: 'op' }, feedRoot, mailboxRoot, sessions: [session],
    });
    expect(result.status).toBe('delivered');

    const spool = readBox(mailboxDir('two-asks', mailboxRoot));
    expect(spool).toHaveLength(2);
    expect(spool.map((m) => m.text).sort()).toEqual([
      'answer to the FIRST question', 'answer to the SECOND question',
    ]);
  });

  it('keeps a parked headless agent on its resume rail when a stranded claim is retried', async () => {
    const feedRoot = dir('feed');
    const mailboxRoot = dir('mail');
    const session = parkedSession('parked-headless', {
      context: 'headless', status: 'input_required', activity: 'waiting_input',
      awaitingReason: 'question', tty: false,
    } as Partial<ActiveSession>);
    const block = questionBlock('parked-headless');
    publishBlock(block, feedRoot);
    const key = reconcileAttention({ block, session, nowMs: Date.now() })!.key;

    recordAnswer(block.blockId, { answeredFrom: 'feed', answeredBy: 'killed-run' }, feedRoot, { pending: true });
    const claimed = readBlock(block.blockId, feedRoot)!;
    expect(claimed.answer).toBeDefined();
    expect(deriveBlockState(claimed)).toBe('open');
    expect(isOpenQuestionBlock(claimed)).toBe(true);
    expect(resolveAnswerRoute({ mailboxId: 'parked-headless', answer: 'go', block: claimed, session }).kind)
      .toBe('resume');

    expect(groupBlocksByOutcome([claimed])[0].counts.open).toBe(1);
    expect(fs.existsSync(path.join(mailboxRoot, 'parked-headless'))).toBe(false);
    expect(key).toContain('parked-headless');
  });

  it('lets exactly ONE of two concurrent adopters take a stranded claim', async () => {
    const feedRoot = dir('feed');
    const mailboxRoot = dir('mail');
    const session = parkedSession('contended');
    const block = questionBlock('contended');
    publishBlock(block, feedRoot);
    const key = reconcileAttention({ block, session, nowMs: Date.now() })!.key;
    strandClaim(block.blockId, feedRoot, STRANDED_CLAIM_MS + 5_000);

    const common = { attentionKey: key, operator: { verified: false, label: 'op' }, feedRoot, mailboxRoot, sessions: [session] };
    const results = await Promise.all([
      claimAndRouteAttentionAnswer({ ...common, text: 'adopter A' }),
      claimAndRouteAttentionAnswer({ ...common, text: 'adopter B' }),
    ]);

    expect(results.filter((r) => r.status === 'delivered')).toHaveLength(1);
    expect(fs.readdirSync(path.join(mailboxRoot, 'contended', 'inbox'))).toHaveLength(1);
    const answered = fs.readdirSync(path.join(feedRoot, 'answered'));
    expect(answered.filter((f) => f.endsWith('.release'))).toEqual([]);
  });
});

const bunPath = (() => {
  const res = spawnSync('bun', ['--version'], { stdio: 'ignore' });
  return res.status === 0 ? 'bun' : null;
})();

describe('claim release under REAL concurrency', () => {
  it.skipIf(!bunPath)('lets exactly one of six real processes adopt a stranded claim', async () => {
    const feedRoot = dir('feed');
    const outFile = path.join(tmp, 'adopters.txt');
    const blockId = blockIdForSession('multiproc');
    const answeredDir = path.join(feedRoot, 'answered');
    fs.mkdirSync(answeredDir, { recursive: true });
    const answeredAt = '2026-09-13T10:00:00.000Z';
    fs.writeFileSync(path.join(answeredDir, `${blockId}.json`), JSON.stringify({
      answeredAt, answeredFrom: 'feed', answeredBy: 'killed-run',
    }));
    publishBlock(questionBlock('multiproc'), feedRoot);

    const feedModule = new URL('./feed.ts', import.meta.url).pathname;
    const worker = path.join(tmp, 'adopt-worker.ts');
    fs.writeFileSync(worker, [
      `import { rollbackAnswerClaim, recordAnswer, getAnswerRecord } from ${JSON.stringify(feedModule)};`,
      "import * as fs from 'node:fs';",
      'const [feedRoot, blockId, answeredAt, outFile, gate] = process.argv.slice(2);',
      "const block = JSON.parse(fs.readFileSync(`${feedRoot}/${blockId}.json`, 'utf8'));",
      '// Busy-wait on a shared gate so the children collide instead of queueing.',
      'while (!fs.existsSync(gate)) { /* spin */ }',
      'const released = rollbackAnswerClaim(blockId, answeredAt, { ...block, state: "open", answer: undefined }, undefined, feedRoot);',
      'let outcome = "lost-release";',
      'if (released) {',
      '  const retaken = recordAnswer(blockId, { answeredFrom: "feed", answeredBy: `pid${process.pid}` }, feedRoot, { pending: true });',
      '  outcome = retaken.ok && getAnswerRecord(blockId, feedRoot) ? "adopted" : "lost-retake";',
      '}',
      'fs.appendFileSync(outFile, `${outcome}\\n`);',
    ].join('\n'));

    const gate = path.join(tmp, 'GO');
    const children = Array.from({ length: 6 }, () =>
      spawn(bunPath as string, [worker, feedRoot, blockId, answeredAt, outFile, gate], {
        stdio: 'ignore', env: process.env,
      }));
    const exits = children.map((child) => new Promise<void>((resolve) => {
      child.once('close', () => resolve());
      child.once('error', () => resolve());
    }));
    await new Promise((r) => setTimeout(r, 1_500));
    fs.writeFileSync(gate, '');
    await Promise.all(exits);

    const lines = fs.readFileSync(outFile, 'utf8').trim().split('\n').filter(Boolean);
    expect(lines).toHaveLength(6);
    expect(lines.filter((line) => line === 'adopted')).toHaveLength(1);
    expect(getAnswerRecord(blockId, feedRoot)).toBeDefined();
    expect(fs.readdirSync(answeredDir).filter((f) => f.endsWith('.release'))).toEqual([]);
  }, 60_000);

  it('reclaims a release token whose owner died holding it', () => {
    const feedRoot = dir('feed');
    const blockId = blockIdForSession('wedged');
    const answeredDir = path.join(feedRoot, 'answered');
    fs.mkdirSync(answeredDir, { recursive: true });
    const answeredAt = '2026-09-13T10:00:00.000Z';
    fs.writeFileSync(path.join(answeredDir, `${blockId}.json`), JSON.stringify({
      answeredAt, answeredFrom: 'feed', answeredBy: 'killed-run',
    }));
    const block = questionBlock('wedged');
    publishBlock(block, feedRoot);

    const token = path.join(answeredDir, `${blockId}.${answeredAt.replace(/[^0-9A-Za-z]/g, '')}.release`);
    fs.writeFileSync(token, JSON.stringify({ pid: 999_999, host: os.hostname(), at: Date.now() }));

    expect(rollbackAnswerClaim(blockId, answeredAt, { ...block, state: 'open', answer: undefined }, undefined, feedRoot))
      .toBe(true);
    expect(getAnswerRecord(blockId, feedRoot)).toBeUndefined();
    expect(fs.existsSync(token)).toBe(false);
  });

  it('treats a token another process has created but not yet filled as held (PHNX-4131)', () => {
    const feedRoot = dir('feed');
    const blockId = blockIdForSession('half-written-token');
    const answeredDir = path.join(feedRoot, 'answered');
    fs.mkdirSync(answeredDir, { recursive: true });
    const answeredAt = '2026-09-13T10:00:00.000Z';
    fs.writeFileSync(path.join(answeredDir, `${blockId}.json`), JSON.stringify({
      answeredAt, answeredFrom: 'feed', answeredBy: 'killed-run',
    }));
    const block = questionBlock('half-written-token');
    publishBlock(block, feedRoot);
    const token = path.join(answeredDir, `${blockId}.${answeredAt.replace(/[^0-9A-Za-z]/g, '')}.release`);
    fs.writeFileSync(token, '');

    expect(rollbackAnswerClaim(blockId, answeredAt, { ...block, state: 'open', answer: undefined }, undefined, feedRoot))
      .toBe(false);
    expect(getAnswerRecord(blockId, feedRoot)).toBeDefined();
    expect(fs.existsSync(token)).toBe(true);

    const old = new Date(Date.now() - RELEASE_TOKEN_STALE_MS - 5_000);
    fs.utimesSync(token, old, old);
    expect(rollbackAnswerClaim(blockId, answeredAt, { ...block, state: 'open', answer: undefined }, undefined, feedRoot))
      .toBe(true);
    expect(fs.existsSync(token)).toBe(false);
  });

  it('refuses to release a claim while a LIVE peer holds the token', () => {
    const feedRoot = dir('feed');
    const blockId = blockIdForSession('contended-token');
    const answeredDir = path.join(feedRoot, 'answered');
    fs.mkdirSync(answeredDir, { recursive: true });
    const answeredAt = '2026-09-13T10:00:00.000Z';
    fs.writeFileSync(path.join(answeredDir, `${blockId}.json`), JSON.stringify({
      answeredAt, answeredFrom: 'feed', answeredBy: 'holder',
    }));
    const block = questionBlock('contended-token');
    publishBlock(block, feedRoot);

    const token = path.join(answeredDir, `${blockId}.${answeredAt.replace(/[^0-9A-Za-z]/g, '')}.release`);
    fs.writeFileSync(token, JSON.stringify({ pid: process.pid, host: os.hostname(), at: Date.now() }));

    expect(rollbackAnswerClaim(blockId, answeredAt, { ...block, state: 'open', answer: undefined }, undefined, feedRoot))
      .toBe(false);
    expect(getAnswerRecord(blockId, feedRoot)).toBeDefined();
  });
});


describe('checkAnswerDelivery', () => {
  it('reports the stored state and changes nothing — no claim, no message', () => {
    const feedRoot = dir('feed');
    const session = parkedSession('checked');
    const block = questionBlock('checked');
    publishBlock(block, feedRoot);
    const key = reconcileAttention({ block, session, nowMs: Date.now() })!.key;

    const noClaim = checkAnswerDelivery(key, feedRoot);
    expect(noClaim.status).toBe('failed');
    expect(noClaim.reason).toMatch(/No answer has been claimed/);
    expect(getAnswerRecord(block.blockId, feedRoot)).toBeUndefined();

    recordAnswer(block.blockId, { answeredFrom: 'feed', answeredBy: 'op' }, feedRoot, { pending: true });
    const claimedOnly = checkAnswerDelivery(key, feedRoot);
    expect(claimedOnly.status).toBe('unknown');
    expect(claimedOnly.delivery).toBe('unconfirmed');
    expect(claimedOnly.attempt).toBe(getAnswerRecord(block.blockId, feedRoot)?.answeredAt);

    recordMessageReceipt(block.blockId, { msgId: 'm1', status: 'consumed', at: '2026-09-13T10:10:00.000Z', generation: block.ts, attempt: getAnswerRecord(block.blockId, feedRoot)!.answeredAt }, feedRoot);
    const consumed = checkAnswerDelivery(key, feedRoot);
    expect(consumed.status).toBe('already_answered');
    expect(consumed.resolved).toBe(true);
    expect(consumed.receipt?.msgId).toBe('m1');
    expect(getBlockReceipts(block.blockId, feedRoot)).toHaveLength(1);
  });

  it("never reports the NEXT question's receipt as this question's answer", () => {
    const feedRoot = dir('feed');
    const session = parkedSession('two-questions');
    const q1 = questionBlock('two-questions', { questions: [{ text: 'Ship it?' }] });
    publishBlock(q1, feedRoot);
    const q1Key = reconcileAttention({ block: q1, session, nowMs: Date.now() })!.key;

    const q2 = questionBlock('two-questions', { ts: '2026-09-13T12:00:00.000Z', questions: [{ text: 'Roll back?' }] });
    publishBlock(q2, feedRoot);
    recordAnswer(q2.blockId, { answeredFrom: 'feed', answeredBy: 'op' }, feedRoot, { pending: true });
    recordMessageReceipt(q2.blockId, { msgId: 'q2', status: 'consumed', at: '2026-09-13T12:01:00.000Z', generation: q2.ts, attempt: getAnswerRecord(q2.blockId, feedRoot)!.answeredAt }, feedRoot);

    const checked = checkAnswerDelivery(q1Key, feedRoot);
    expect(checked.status).toBe('unknown');
    expect(checked.resolved).toBe(false);
    expect(checked.receipt).toBeUndefined();
    expect(checked.reason).toMatch(/not the generation this session is on/);
  });

  it('distinguishes a superseded attempt from the one the caller is checking', () => {
    const feedRoot = dir('feed');
    const session = parkedSession('attempted');
    const block = questionBlock('attempted');
    publishBlock(block, feedRoot);
    const key = reconcileAttention({ block, session, nowMs: Date.now() })!.key;
    recordAnswer(block.blockId, { answeredFrom: 'feed', answeredBy: 'op' }, feedRoot, { pending: true });
    const live = getAnswerRecord(block.blockId, feedRoot)!.answeredAt;

    expect(checkAnswerDelivery(key, feedRoot, live).status).toBe('unknown');
    const stale = checkAnswerDelivery(key, feedRoot, '2020-01-01T00:00:00.000Z');
    expect(stale.reason).toMatch(/was replaced by one at/);
    expect(stale.attempt).toBe(live);
  });
});

describe('a claim is not a resolution', () => {
  it('leaves the card OPEN while delivery is unconfirmed, and resolves it on a receipt', async () => {
    const feedRoot = dir('feed');
    const session = parkedSession('pending-card');
    const block = questionBlock('pending-card');
    publishBlock(block, feedRoot);
    const key = reconcileAttention({ block, session, nowMs: Date.now() })!.key;

    recordAnswer(block.blockId, { answeredFrom: 'feed', answeredBy: 'op' }, feedRoot, { pending: true });
    expect(readResolution(block.blockId, feedRoot)).toBeUndefined();
    const claimed = readBlock(block.blockId, feedRoot)!;
    expect(deriveBlockState(claimed)).toBe('open');
    expect(reconcileAttention({ block: claimed, session, nowMs: Date.now() })?.key).toBe(key);

    recordMessageReceipt(block.blockId, { msgId: 'm1', status: 'queued', at: '2026-09-13T10:05:00.000Z', generation: block.ts, attempt: getAnswerRecord(block.blockId, feedRoot)!.answeredAt }, feedRoot);
    expect(readResolution(block.blockId, feedRoot)).toBeUndefined();
    expect(deriveBlockState(readBlock(block.blockId, feedRoot)!)).toBe('open');

    recordMessageReceipt(block.blockId, { msgId: 'm1', status: 'consumed', at: '2026-09-13T10:06:00.000Z', generation: block.ts, attempt: getAnswerRecord(block.blockId, feedRoot)!.answeredAt }, feedRoot);
    expect(readResolution(block.blockId, feedRoot)?.reason).toBe('answered');
    expect(deriveBlockState(readBlock(block.blockId, feedRoot)!)).toBe('answered');
  });

  it('a queued delivery leaves the card up until the agent drains it', async () => {
    const feedRoot = dir('feed');
    const mailboxRoot = dir('mail');
    const session = parkedSession('drains');
    const block = questionBlock('drains');
    publishBlock(block, feedRoot);
    const key = reconcileAttention({ block, session, nowMs: Date.now() })!.key;

    const result = await claimAndRouteAttentionAnswer({
      attentionKey: key, text: 'go', operator: { verified: false, label: 'op' },
      feedRoot, mailboxRoot, sessions: [session],
    });
    expect(result.status).toBe('delivered');
    expect(result.resolved).toBe(false);
    expect(readResolution(block.blockId, feedRoot)).toBeUndefined();
    expect(deriveBlockState(readBlock(block.blockId, feedRoot)!)).toBe('open');

    const queued = readBox(mailboxDir('drains', mailboxRoot)).filter((m) => m.state === 'inbox');
    expect(queued).toHaveLength(1);
    const [msg] = queued;
    recordMessageReceipt(block.blockId, {
      msgId: msg.msgId, status: 'consumed', at: new Date().toISOString(), from: msg.from,
      generation: msg.generation, attempt: msg.attempt,
    }, feedRoot);
    expect(latestMessageReceipt(block.blockId, feedRoot)?.status).toBe('consumed');
    expect(readResolution(block.blockId, feedRoot)?.reason).toBe('answered');
  });

  it("a late acknowledgement cannot resolve the question the agent moved on to", () => {
    const feedRoot = dir('feed');
    const q1 = questionBlock('late-ack', { questions: [{ text: 'Ship it?' }] });
    publishBlock(q1, feedRoot);
    recordAnswer(q1.blockId, { answeredFrom: 'feed', answeredBy: 'op' }, feedRoot, { pending: true });
    const q1Attempt = getAnswerRecord(q1.blockId, feedRoot)!.answeredAt;

    const q2 = questionBlock('late-ack', { ts: '2026-09-13T12:00:00.000Z', questions: [{ text: 'Roll back?' }] });
    publishBlock(q2, feedRoot);

    recordMessageReceipt(q2.blockId, { msgId: 'q1-late', status: 'consumed', at: '2026-09-13T12:05:00.000Z', generation: q1.ts, attempt: q1Attempt }, feedRoot);
    expect(readResolution(q2.blockId, feedRoot)).toBeUndefined();
    expect(deriveBlockState(readBlock(q2.blockId, feedRoot)!)).toBe('open');

    expect(confirmAnswerResolution(q2.blockId, feedRoot, {
      generation: q1.ts, answeredAt: q1Attempt,
    })).toBe(false);
    expect(readResolution(q2.blockId, feedRoot)).toBeUndefined();
  });
});


const noTmux = isTmuxInstalled() ? null : 'tmux not installed';

describe.skipIf(noTmux)('multiline free text over a real tmux rail', () => {
  const name = 'answer-e2e';
  let socket: string;

  beforeEach(() => { socket = path.join(dir('tmux'), 'srv.sock'); });
  afterEach(async () => { try { await killAll(socket); } catch {  } });

  async function firstPane(): Promise<string> {
    const res = await runTmux({ socket, args: ['list-panes', '-t', name, '-F', '#{pane_id}'] });
    return res.stdout.trim().split('\n')[0];
  }

  it('delivers every line in ONE bracketed paste, so the TUI never submits a partial line', async () => {
    const feedRoot = dir('feed');
    const paneCwd = dir('pane');
    const sink = path.join(paneCwd, 'typed.txt');
    await createSession({ name, socket, cmd: `cat > ${sink}`, cwd: paneCwd });
    const pane = await firstPane();

    const session = parkedSession('multiline', {
      status: 'input_required', activity: 'waiting_input', awaitingReason: 'question', tty: true,
      provenance: { reply: { rail: 'tmux', target: pane, socket } },
    } as Partial<ActiveSession>);
    const block = questionBlock('multiline', { questions: [{ text: 'Describe the fix' }] });
    publishBlock(block, feedRoot);
    const key = reconcileAttention({ block, session, nowMs: Date.now() })!.key;

    const answer = 'first line\nsecond line\nthird line';
    const result = await claimAndRouteAttentionAnswer({
      attentionKey: key, text: answer, operator: { verified: false, label: 'op' },
      feedRoot, mailboxRoot: dir('mail'), sessions: [session],
    });
    expect(result.status).toBe('delivered');

    let typed = '';
    for (let i = 0; i < 60; i++) {
      typed = fs.existsSync(sink) ? fs.readFileSync(sink, 'utf8') : '';
      if (typed.includes('third line')) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const ESC = String.fromCharCode(0x1b);
    expect(BRACKETED_PASTE_START).toBe(`${ESC}[200~`);
    expect(BRACKETED_PASTE_END).toBe(`${ESC}[201~`);
    expect(typed).toContain(`${ESC}[200~`);
    expect(typed).toContain(`${ESC}[201~`);
    expect(typed).toContain('first line');
    expect(typed).toContain('second line');
    expect(typed).toContain('third line');
    expect(typed.indexOf(BRACKETED_PASTE_START)).toBeLessThan(typed.indexOf('first line'));
    expect(typed.indexOf('third line')).toBeLessThan(typed.indexOf(BRACKETED_PASTE_END));
  });

  it('refuses a multiline answer on a rail that cannot paste, before taking the claim', async () => {
    const feedRoot = dir('feed');
    const session = parkedSession('ghostty-rail', {
      status: 'input_required', activity: 'waiting_input', awaitingReason: 'question', tty: true,
      provenance: { reply: { rail: 'iterm', target: 'sess-uuid' } },
    } as Partial<ActiveSession>);
    const block = questionBlock('ghostty-rail', { questions: [{ text: 'Describe the fix' }] });
    publishBlock(block, feedRoot);
    const key = reconcileAttention({ block, session, nowMs: Date.now() })!.key;

    await expect(claimAndRouteAttentionAnswer({
      attentionKey: key, text: 'one\ntwo', operator: { verified: false, label: 'op' },
      feedRoot, mailboxRoot: dir('mail'), sessions: [session],
    })).rejects.toThrow(/multiline answer cannot be typed|no addressable terminal/);
    expect(getAnswerRecord(block.blockId, feedRoot)).toBeUndefined();
  });
});

describe('an answer typed into the editor tab a session runs in', () => {
  function tabSession(id: string, transcript: string): ActiveSession {
    return parkedSession(id, {
      host: 'codium', tty: 'ttys004', status: 'input_required', activity: 'waiting_input', awaitingReason: 'question',
      sessionFile: transcript, provenance: { host: 'zion', transport: 'local', reply: null },
    } as Partial<ActiveSession>);
  }

  it('puts the text on the row, and the agent taking it as its next prompt is the receipt', async () => {
    const feedRoot = dir('feed-tab');
    const transcript = path.join(dir('tab-transcript'), 's.jsonl');
    fs.writeFileSync(transcript, '{"type":"assistant"}\n');
    fs.utimesSync(transcript, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    const session = tabSession('codium-tab', transcript);
    const block = questionBlock('codium-tab', { questions: [{ text: 'Which env?', options: [{ label: 'Production' }] }] });
    publishBlock(block, feedRoot);
    const key = reconcileAttention({ block, session, nowMs: Date.now() })!.key;

    const seen: unknown[] = [];
    const window = setInterval(() => {
      const d = readTabDelivery('codium-tab', feedRoot);
      if (!d || seen.length) return;
      seen.push(d);
      fs.appendFileSync(transcript, `${JSON.stringify({ type: 'user', message: { role: 'user', content: d.text } })}\n`);
    }, 50);
    try {
      const result = await claimAndRouteAttentionAnswer({
        attentionKey: key, text: 'Ship to production', operator: { verified: false, label: 'op' },
        feedRoot, mailboxRoot: dir('mail-tab'), sessions: [session],
      });
      expect(result.status).toBe('delivered');
      expect(result.resolved).toBe(true);
    } finally {
      clearInterval(window);
    }
    expect(seen).toEqual([expect.objectContaining({ sessionId: 'codium-tab', text: 'Ship to production', enter: true })]);
    expect(readTabDelivery('codium-tab', feedRoot)).toBeUndefined();
  });

  it('with no window holding the tab it says so, clears the text and releases the claim, so it can be sent again', async () => {
    const feedRoot = dir('feed-tab-none');
    const transcript = path.join(dir('tab-none-transcript'), 's.jsonl');
    fs.writeFileSync(transcript, '{"type":"assistant"}\n');
    const session = tabSession('codium-none', transcript);
    const block = questionBlock('codium-none', { questions: [{ text: 'Which env?', options: [{ label: 'Production' }] }] });
    publishBlock(block, feedRoot);
    const key = reconcileAttention({ block, session, nowMs: Date.now() })!.key;
    await expect(claimAndRouteAttentionAnswer({
      attentionKey: key, text: 'Production', operator: { verified: false, label: 'op' },
      feedRoot, mailboxRoot: dir('mail-tab-none'), sessions: [session], deadlineMs: 1_500,
    })).rejects.toMatchObject({ code: 'rail_failed', message: expect.stringMatching(/No editor window holding this session's tab typed it/) });
    expect(readTabDelivery('codium-none', feedRoot, Number.NEGATIVE_INFINITY)).toBeUndefined();
    expect(getAnswerRecord(block.blockId, feedRoot)).toBeUndefined();
  });
});

