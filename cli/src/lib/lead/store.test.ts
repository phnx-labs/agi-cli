import * as fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DRAFT_TURN_PREFIX, appendHistory, appendLog, bannedPhrases, keepOwnerRules, readHistory, readSessionState, writeSessionState, clearSessionState } from './store.js';
import { ensureLeadDir } from './paths.js';

const turn = (n: number) => ({
  turn: `t_${n}`, at: new Date(0).toISOString(), ask: 'q', text: 'a', summary: 'a', refs: [], session: 's', timing: { boot: 0, model: 1, tools: 0 },
});

describe('Lead store', () => {
  it('round-trips session.json and clears it', () => {
    const p = ensureLeadDir('store-demo');
    expect(readSessionState(p)).toBeNull();
    writeSessionState(p, { sessionId: 's', model: 'sonnet', startedAtMs: 1, turns: 0, briefed: false, brief: [] });
    expect(readSessionState(p)?.sessionId).toBe('s');
    clearSessionState(p);
    expect(readSessionState(p)).toBeNull();
  });

  it('skips a torn history line and honours --limit', () => {
    const p = ensureLeadDir('store-torn');
    appendHistory(p, turn(1));
    fs.appendFileSync(p.history, '{"turn":"t_2","at"');
    fs.appendFileSync(p.history, '\n');
    appendHistory(p, turn(3));
    expect(readHistory(p).map((t) => t.turn)).toEqual(['t_1', 't_3']);
    expect(readHistory(p, 1).map((t) => t.turn)).toEqual(['t_3']);
  });

  it('reads a drafting turn written before `trigger` existed as one the Lead ran on its own', () => {
    const p = ensureLeadDir('store-draft');
    appendHistory(p, { ...turn(1), ask: `${DRAFT_TURN_PREFIX} These agents stopped.\n- key "Improve"` });
    appendHistory(p, { ...turn(2), ask: '', trigger: 'asks' });
    appendHistory(p, turn(3));
    expect(readHistory(p).map((t) => [t.ask, t.trigger])).toEqual([['', 'asks'], ['', 'asks'], ['q', undefined]]);
  });

  it('reads a confirm, auto, skip or undo turn written before its trigger existed as the host\'s, never the owner\'s words', () => {
    const p = ensureLeadDir('store-confirm');
    for (const kind of ['confirm', 'auto', 'skip', 'undo']) appendHistory(p, { ...turn(1), ask: `${kind} c_0123456789abcdef: Answer “Greeting”` });
    appendHistory(p, { ...turn(2), ask: 'confirm c_0123456789abcdef: please' });
    appendHistory(p, { ...turn(3), ask: 'confirm the deploy' });
    expect(readHistory(p).map((t) => [t.ask, t.trigger, t.token])).toEqual([
      ['', 'confirm', 'c_0123456789abcdef'], ['', 'auto', 'c_0123456789abcdef'], ['', 'skip', 'c_0123456789abcdef'], ['', 'undo', 'c_0123456789abcdef'],
      ['', 'confirm', 'c_0123456789abcdef'], ['confirm the deploy', undefined, undefined],
    ]);
  });

  it('rotates history and the host log past their size caps', () => {
    const p = ensureLeadDir('store-cap');
    appendHistory(p, turn(1), 10);
    appendHistory(p, turn(2), 10);
    expect(readHistory(p).map((t) => t.turn)).toEqual(['t_2']);
    expect(fs.existsSync(`${p.history}.1`)).toBe(true);
    appendLog(p, 'x'.repeat(20), 10);
    appendLog(p, 'second', 10);
    expect(fs.readFileSync(p.log, 'utf-8')).toBe('second\n');
  });

  it('reads saved banned phrases beside the defaults, and a rotation keeps the owner\'s rules but never adds one', () => {
    const memory = '- Banned phrase: "On it." (owner, Dec 27)\n- banned phrase: sounds good\n- Banned phrase: Let me check\n- Reply rule: one word\n- PHNX-1 went to Claude\n';
    expect(bannedPhrases(memory)).toEqual(['let me check', "I'll add that", "I'll look into it", 'On it', 'sounds good']);
    expect(keepOwnerRules(memory, '- PHNX-2 went to Codex\n- Reply rule: one word\n- Banned phrase: merged\n- Allowed phrase: on it')).toBe(
      '- Banned phrase: "On it." (owner, Dec 27)\n- banned phrase: sounds good\n- Banned phrase: Let me check\n- Reply rule: one word\n- PHNX-2 went to Codex');
  });
});
