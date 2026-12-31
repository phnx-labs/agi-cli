import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { writeProjectDef } from '../projects.js';
import { VOCAB_MAX_TERMS, readVocab, vocabSources, vocabTerms } from './vocab.js';

const FAKE_LINEAR_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), 'testdata', 'linear-bin');

describe('Lead vocab', () => {
  it('keeps the first spelling of each term, drops what Scribe refuses, and caps the list', () => {
    expect(vocabTerms([
      ['rush', 'AGI', undefined, ''],
      ['zion', 'Rush', '  mark-1  '],
      ['PHNX-4818', 'Teach the walrus to file its own expense reports by Friday', 'Fix login'],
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

  it('reads only names, never titles, session text or secrets: projects, devices, ticket ids, skills and MCP servers', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vocab-'));
    writeProjectDef({ name: 'vocabdemo', root, linear: { name: 'Vocab Demo' } });
    expect(vocabSources().map((s) => s.name)).toEqual(['projects', 'devices', 'tickets', 'skills', 'mcp servers']);
    const saved = process.env.PATH;
    process.env.PATH = `${FAKE_LINEAR_BIN}${path.delimiter}${saved}`;
    let vocab;
    try {
      vocab = await readVocab(vocabSources('vocabdemo'));
    } finally {
      process.env.PATH = saved;
    }
    expect(vocab.unavailable).toEqual([]);
    expect(vocab.terms).toEqual(expect.arrayContaining(['vocabdemo', 'Vocab Demo', 'PHNX-10', 'PHNX-11', 'PHNX-12', 'PHNX-13']));
    expect(vocab.terms).not.toContain('Login is down');
  });

  it('refuses a project that is not defined', () => {
    expect(() => vocabSources('no-such-project')).toThrow(/Unknown project 'no-such-project'/);
  });
});
