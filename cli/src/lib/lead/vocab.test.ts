import { describe, expect, it } from 'vitest';
import { VOCAB_MAX_TERMS, readVocab, vocabSources, vocabTerms } from './vocab.js';

describe('Lead vocab', () => {
  it('keeps the first spelling of each term, drops what Scribe refuses, and caps the list', () => {
    expect(vocabTerms([
      ['rush', 'AGI', undefined, ''],
      ['zion', 'Rush', '  mark-1  '],
      ['PHNX-4818', 'Cut agents-cli to 23 command groups, then port it to Blood', 'Fix login'],
      ['x'.repeat(51), 'one two three four five six', 'a [b]', 'ElevenLabs'],
    ])).toEqual(['rush', 'AGI', 'zion', 'mark-1', 'PHNX-4818', 'Fix login', 'ElevenLabs']);
    const many = Array.from({ length: 1500 }, (_, i) => `term${i}`);
    const capped = vocabTerms([many]);
    expect(capped).toHaveLength(VOCAB_MAX_TERMS);
    expect(capped.at(-1)).toBe('term999');
  });

  it('names a source it could not read and still lists the rest', async () => {
    const vocab = await readVocab([
      { name: 'devices', read: async () => ['zion'] },
      { name: 'tickets', read: async () => { throw new Error('linear tasks failed: 401'); } },
      { name: 'skills', read: async () => ['pr-care'] },
    ]);
    expect(vocab).toEqual({ terms: ['zion', 'pr-care'], unavailable: [{ source: 'tickets', error: 'linear tasks failed: 401' }] });
  });

  it('refuses a project that is not defined', () => {
    expect(() => vocabSources('no-such-project')).toThrow(/Unknown project 'no-such-project'/);
  });
});
