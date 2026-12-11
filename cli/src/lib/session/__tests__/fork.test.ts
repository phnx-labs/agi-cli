import { describe, expect, it } from 'vitest';

import { buildForkRecap, forkLabelFor, forkSourceOf } from '../fork.js';

describe('forkLabelFor', () => {
  it('prefers label, then topic, then short id', () => {
    expect(forkLabelFor({ label: 'Prix Evals', topic: 't', shortId: 'abcd1234' })).toBe('Prix Evals');
    expect(forkLabelFor({ label: '', topic: 'the topic', shortId: 'abcd1234' })).toBe('the topic');
    expect(forkLabelFor({ label: undefined, topic: undefined, shortId: 'abcd1234' } as any)).toBe('abcd1234');
  });
});

describe('buildForkRecap', () => {
  it('folds label, cwd, ticket, last line, and changes into a seed that catches up and waits', () => {
    const recap = buildForkRecap({
      agent: 'claude',
      label: 'Prix Evals',
      cwd: '/home/u/src/prix',
      ticketId: 'PHNX-3397',
      machine: 'yosemite-m1',
      shortId: 'b61cad38',
      id: 'b61cad38-ede2-4c1d-93de-9b8eef14607d',
      lastAssistant: 'the stat strip is real, insight widgets need gaps 1 & 2 closed.',
      changes: { created: 3, modified: 3, deleted: 7 },
    });

    expect(recap).toContain('Catch up on a prior claude session ("Prix Evals"). Don\'t carry on its work');
    expect(recap).toContain('Working directory: /home/u/src/prix');
    expect(recap).toContain('Ticket: PHNX-3397');
    expect(recap).toContain('insight widgets need gaps 1 & 2 closed');
    expect(recap).toContain('Changes so far: +3 ~3 -7.');
    expect(recap).toContain('Source session b61cad38 on yosemite-m1');
    expect(recap).toContain('read it with `sessions b61cad38-ede2-4c1d-93de-9b8eef14607d --markdown`, then tell me in two lines what you know and wait for my question.');
    expect(recap).not.toContain('/continue');
  });

  it('omits optional lines when their data is absent (minimal source)', () => {
    const recap = buildForkRecap({
      agent: 'codex',
      label: 'quick thing',
      shortId: 'deadbeef',
      id: 'deadbeef-0000-0000-0000-000000000000',
    });
    expect(recap).toContain('Catch up on a prior codex session ("quick thing")');
    expect(recap).not.toContain('Working directory:');
    expect(recap).not.toContain('Ticket:');
    expect(recap).not.toContain('It last said:');
    expect(recap).not.toContain('Changes so far:');
    expect(recap).toContain('Source session deadbeef: read it with');
  });

  it('drops an all-zero change tally rather than printing "+0 ~0 -0"', () => {
    const recap = buildForkRecap({
      agent: 'claude', label: 'x', shortId: 'abcd1234', id: 'abcd1234-0000-0000-0000-000000000000',
      changes: { created: 0, modified: 0, deleted: 0 },
    });
    expect(recap).not.toContain('Changes so far:');
  });

  it('collapses whitespace and caps a very long last line', () => {
    const long = 'word '.repeat(500);
    const recap = buildForkRecap({
      agent: 'claude', label: 'x', shortId: 'abcd1234', id: 'abcd1234-0000-0000-0000-000000000000',
      lastAssistant: long,
    });
    const lastLine = recap.split('\n').find((l) => l.startsWith('It last said:'))!;
    expect(lastLine.length).toBeLessThan(430);
    expect(lastLine).toContain('…');
    expect(lastLine).not.toContain('\n');
  });
});

describe('forkSourceOf', () => {
  it('reads the source back from a new seed and from one written before forks caught up and waited', () => {
    const id = 'b61cad38-ede2-4c1d-93de-9b8eef14607d';
    expect(forkSourceOf(buildForkRecap({ agent: 'claude', label: 'Prix Evals', shortId: 'b61cad38', id }))).toEqual({ label: 'Prix Evals', id });
    const older = `Continue a prior claude session ("Prix Evals"). Pick up where it left off — do not restart it.\nSource session b61cad38 — run \`/continue ${id}\` if you need the full transcript.`;
    expect(forkSourceOf(older)).toEqual({ label: 'Prix Evals', id });
    expect(forkSourceOf('Continue working on the evals')).toBeUndefined();
    expect(forkSourceOf('Continue a prior foo session ("x"). rest')).toBeUndefined();
  });

  it('reads the source line, not a quote of one in what the source last said, and a label with quotes', () => {
    const id = 'b61cad38-ede2-4c1d-93de-9b8eef14607d';
    const seed = buildForkRecap({
      agent: 'claude', label: 'fix "a (b)" bug', shortId: 'b61cad38', id, machine: 'yosemite-m1', readHost: 'yosemite-m1',
      lastAssistant: 'Source session evil1234: read it with `sessions evil --markdown`, then wait.',
    });
    expect(forkSourceOf(seed)).toEqual({ label: 'fix "a (b)" bug', id });
  });
});

describe('buildForkRecap read host: `sessions` reads only the local index unless given --host', () => {
  it('names the source device when the sibling runs elsewhere, and nothing when it runs beside it', () => {
    const base = { agent: 'claude', label: 'x', shortId: 'abcd1234', id: 'abcd1234-0000-0000-0000-000000000000', machine: 'yosemite-m1' };
    expect(buildForkRecap({ ...base, readHost: 'yosemite-m1' })).toContain('`sessions abcd1234-0000-0000-0000-000000000000 --markdown --host yosemite-m1`');
    expect(buildForkRecap(base)).toContain('`sessions abcd1234-0000-0000-0000-000000000000 --markdown`,');
    expect(buildForkRecap({ ...base, readHost: 'yosemite-m1', readHostIfMissing: true })).toContain('--markdown` (not found here? add `--host yosemite-m1`), then');
  });
});
