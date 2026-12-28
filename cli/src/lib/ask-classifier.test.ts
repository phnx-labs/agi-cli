import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  classifyAsk,
  classifyBlock,
  filterBlocksForFeed,
  suppressStallBlock,
  suppressionDigest,
} from './ask-classifier.js';
import { STRANDED_CLAIM_MS, getAnswerRecord, readResolution, recordAnswer, blockIdForSession, listBlocks, publishBlock, type OpenBlock } from './feed/feed.js';
import { mailboxDir, readBox } from './mailbox.js';

function makeBlock(sessionId: string, text: string, over?: Partial<OpenBlock>): OpenBlock {
  return {
    blockId: blockIdForSession(sessionId),
    sessionId,
    mailboxId: sessionId,
    host: 'zion',
    runtime: 'claude',
    ts: new Date().toISOString(),
    questions: [{ text }],
    ...over,
  };
}

describe('classifyAsk', () => {
  it('classifies stalls: should I / what next / looks good', () => {
    expect(classifyAsk('Should I keep going?').class).toBe('stall');
    expect(classifyAsk("What's next?").class).toBe('stall');
    expect(classifyAsk('Looks good?').class).toBe('stall');
    expect(classifyAsk('want me to continue?').suppress).toBe(true);
  });

  it('classifies approvals for merge/release', () => {
    expect(classifyAsk('Merge now?').class).toBe('approval');
    expect(classifyAsk('Ship it?').class).toBe('approval');
    expect(classifyAsk('Merge now?').suppress).toBe(false);
  });

  it('classifies clarifications for which-X facts', () => {
    expect(classifyAsk('Which repo should this land in?').class).toBe('clarification');
  });

  it('classifies decisions for scope/approach and never suppresses agent-tagged decisions', () => {
    expect(classifyAsk('Which approach for the auth rewrite?').class).toBe('decision');
    const c = classifyAsk('Should I keep going?', { blockClass: 'decision' });
    expect(c.class).toBe('decision');
    expect(c.suppress).toBe(false);
  });

  it('defaults unknown text to decision (no silent drop)', () => {
    expect(classifyAsk('How do we feel about this brand voice?').class).toBe('decision');
  });
});

describe('filterBlocksForFeed', () => {
  it('attributes every block to exactly one class and surfaces non-stalls', () => {
    const blocks = [
      makeBlock('a', 'Should I continue?'),
      makeBlock('b', 'Which approach for the rewrite?'),
      makeBlock('c', 'Merge now?'),
      makeBlock('d', 'Which repo?'),
    ];
    const r = filterBlocksForFeed(blocks, { apply: false });
    expect(r.counts.stall).toBe(1);
    expect(r.counts.decision).toBe(1);
    expect(r.counts.approval).toBe(1);
    expect(r.counts.clarification).toBe(1);
    expect(r.surfaced.map((b) => b.sessionId).sort()).toEqual(['b', 'c', 'd']);
    expect(r.suppressed).toHaveLength(1);
  });

  it.each(['', '{'])('recovers a damaged marker only after it ages: %j', contents => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stall-'));
    try {
      const box = path.join(dir, 'mailbox');
      const block = makeBlock('damaged', 'Should I continue?');
      publishBlock(block, dir);
      const marker = path.join(dir, 'answered', block.blockId + '.json');
      fs.mkdirSync(path.dirname(marker));
      fs.writeFileSync(marker, contents);
      expect(suppressStallBlock(block, dir, box).suppressed).toBe(false);
      const past = new Date(Date.now() - STRANDED_CLAIM_MS - 5000);
      fs.utimesSync(marker, past, past);
      expect(suppressStallBlock(block, dir, box).suppressed).toBe(true);
      expect(readBox(mailboxDir(block.mailboxId, box))).toHaveLength(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never replaces an intact claim, however old', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stall-'));
    try {
      const box = path.join(dir, 'mailbox');
      const block = makeBlock('intact', 'Should I continue?');
      publishBlock(block, dir);
      const marker = path.join(dir, 'answered', block.blockId + '.json');
      const past = new Date(Date.now() - STRANDED_CLAIM_MS - 5000);
      const claim = JSON.stringify({ answeredAt: past.toISOString(), answeredFrom: 'feed', answeredBy: 'person' });
      fs.mkdirSync(path.dirname(marker));
      fs.writeFileSync(marker, claim);
      fs.utimesSync(marker, past, past);
      expect(suppressStallBlock(block, dir, box).suppressed).toBe(false);
      expect(fs.readFileSync(marker, 'utf8')).toBe(claim);
      expect(readBox(mailboxDir(block.mailboxId, box))).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('leaves no marker after a failed claim write and continues the read', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stall-'));
    try {
      const box = path.join(dir, 'mailbox');
      for (const id of ['first', 'second']) publishBlock(makeBlock(id, 'Should I continue?'), dir);
      const run = spawnSync('bash', ['-c', 'trap "" XFSZ; ulimit -f 0; exec "$@"', 'claim', process.execPath, '--import', 'tsx', '--input-type=module', '-e', `
        import { listBlocks } from './feed/feed.ts';
        import { filterBlocksForFeed } from './ask-classifier.ts';
        process.on('SIGXFSZ', () => {});
        const [root, mailboxRoot] = process.argv.slice(-2);
        const result = filterBlocksForFeed(listBlocks(root), { root, mailboxRoot, apply: true });
        console.log(result.surfaced.length);
      `, dir, box], { cwd: import.meta.dirname, encoding: 'utf8' });
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout.trim()).toBe('2');
      expect(run.stderr.trim().split('\n').map(line => JSON.parse(line))).toEqual(
        ['block-first', 'block-second'].map(blockId => ({ event: 'feed.stall.claim.failed', blockId })),
      );
      expect(fs.readdirSync(path.join(dir, 'answered'))).toEqual([]);
      expect(filterBlocksForFeed(listBlocks(dir), { root: dir, mailboxRoot: box, apply: true }).surfaced).toEqual([]);
      expect(readBox(mailboxDir('second', box))).toHaveLength(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('delivers the next answer when one claim path is inaccessible', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stall-'));
    try {
      const box = path.join(dir, 'mailbox');
      const first = makeBlock('first', 'Should I continue?');
      publishBlock(first, dir);
      publishBlock(makeBlock('second', 'Should I continue?'), dir);
      const marker = path.join(dir, 'answered', first.blockId + '.json');
      fs.mkdirSync(path.dirname(marker));
      fs.symlinkSync(marker, marker);
      const result = filterBlocksForFeed(listBlocks(dir), { root: dir, mailboxRoot: box, apply: true });
      expect(result.surfaced).toEqual([first]);
      expect(readBox(mailboxDir('second', box))).toHaveLength(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves a failed enqueue open across reads and accepts a human answer', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stall-'));
    const box = path.join(dir, 'mailbox');
    const block = makeBlock('blocked', 'Should I continue?');
    try {
      fs.writeFileSync(box, '');
      publishBlock(block, dir);
      const file = path.join(dir, block.blockId + '.json');
      fs.linkSync(file, path.join(dir, "original"));
      const original = fs.statSync(file).ino;
      for (let i = 0; i < 2; i++) {
        const result = filterBlocksForFeed(listBlocks(dir), { apply: true, root: dir, mailboxRoot: box });
        expect(result.surfaced).toEqual([block]);
        expect(fs.statSync(file).ino).toBe(original);
        expect(getAnswerRecord(block.blockId, dir)).toBeUndefined();
        expect(readResolution(block.blockId, dir)).toBeUndefined();
      }
      expect(recordAnswer(block.blockId, { answeredFrom: 'feed' }, dir).ok).toBe(true);
      expect(readResolution(block.blockId, dir)?.reason).toBe('answered');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('continues when the rollback token exceeds the filename limit', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stall-'));
    try {
      const bad = makeBlock('blocked', 'Should I continue?', { blockId: 'x'.repeat(225) });
      const good = makeBlock('next', 'Should I continue?');
      fs.writeFileSync(path.join(dir, bad.blockId + '.json'), JSON.stringify(bad));
      publishBlock(good, dir);
      const box = path.join(dir, 'mailbox');
      fs.mkdirSync(box);
      fs.writeFileSync(path.join(box, bad.mailboxId), '');
      const result = filterBlocksForFeed([bad, good], { apply: true, root: dir, mailboxRoot: box });
      expect(result.surfaced).toEqual([bad]);
      expect(getAnswerRecord(bad.blockId, dir)).toBeDefined();
      expect(readBox(mailboxDir(good.mailboxId, box))).toHaveLength(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('keeps delivery final when the receipt exceeds the filesystem size limit', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stall-'));
    const box = path.join(dir, 'mailbox');
    const block = makeBlock('full', 'Should I continue?');
    try {
      const calibration = path.join(dir, 'calibration');
      publishBlock(block, calibration);
      recordAnswer(block.blockId, {
        answeredFrom: 'policy', answeredBy: 'stall-suppression', operatorId: 'policy', verified: true,
      }, calibration);
      const size = fs.statSync(path.join(calibration, block.blockId + '.json')).size;
      block.questions[0].text += ' '.repeat(8192 - size);
      publishBlock(block, dir);
      const run = spawnSync('bash', ['-c', 'trap "" XFSZ; ulimit -f 8; exec "$@"', 'receipt', process.execPath, '--import', 'tsx', '--input-type=module', '-e', `
        import { listBlocks } from './feed/feed.ts';
        import { suppressStallBlock } from './ask-classifier.ts';
        process.on('SIGXFSZ', () => {});
        const [dir, box] = process.argv.slice(-2);
        suppressStallBlock(listBlocks(dir)[0], dir, box);
      `, dir, box], { cwd: import.meta.dirname, encoding: 'utf8' });
      expect(run.status, run.stderr).toBe(0);
      expect(JSON.parse(run.stderr)).toEqual({ event: 'feed.stall.receipt.failed', blockId: block.blockId });
      expect(readResolution(block.blockId, dir)?.reason).toBe('answered');
      expect(listBlocks(dir)).toEqual([]);
      expect(suppressStallBlock(block, dir, box).suppressed).toBe(false);
      expect(readBox(mailboxDir('full', box))).toHaveLength(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('applies suppression: removes stall from the feed store', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-class-'));
    const mailboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-class-mailbox-'));
    const stall = makeBlock('stall-1', 'Should I keep going on this?');
    publishBlock(stall, dir);
    expect(listBlocks(dir)).toHaveLength(1);

    const r = suppressStallBlock(stall, dir, mailboxRoot);
    expect(r.suppressed).toBe(true);
    expect(r.autoAnswer).toMatch(/continue/i);
    expect(listBlocks(dir)).toHaveLength(0);
    expect(suppressStallBlock(stall, dir, mailboxRoot).suppressed).toBe(false);
    publishBlock(stall, dir);
    expect(suppressStallBlock(stall, dir, mailboxRoot).suppressed).toBe(false);
    publishBlock({ ...stall, generation: 'next' }, dir);
    expect(suppressStallBlock(stall, dir, mailboxRoot).suppressed).toBe(false);
    expect(listBlocks(dir)).toMatchObject([{ generation: 'next' }]);
    expect(readBox(mailboxDir('stall-1', mailboxRoot)).map((m) => m.text)).toEqual(['Yes, continue.']);
  });

  it('suppressionDigest summarizes auto-resolved stalls', () => {
    const r = filterBlocksForFeed([
      makeBlock('a', 'Should I?'),
      makeBlock('b', 'What next?'),
    ], { apply: false });
    expect(suppressionDigest(r)).toMatch(/2 stalls eligible/);
  });
});

describe('classifyBlock', () => {
  it('uses the first question text + header', () => {
    const b = makeBlock('x', 'Proceed?', {
      questions: [{ header: 'Next', text: "What's next?" }],
    });
    expect(classifyBlock(b).class).toBe('stall');
  });
});
