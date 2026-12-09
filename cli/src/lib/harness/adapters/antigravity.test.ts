import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { parseAntigravityModels } from './antigravity.js';

const fixture = fs.readFileSync(path.join(__dirname, 'testdata', 'agy-models-1.5.27.txt'), 'utf-8');

describe('parseAntigravityModels', () => {
  it('splits `agy models` lines into the id the CLI takes and its display name', () => {
    const models = parseAntigravityModels(fixture);
    expect(models).toHaveLength(20);
    expect(models[0]).toEqual({ id: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)', isDefault: true });
    expect(models.find((m) => m.id === 'gemini-pro-orchestrator')?.displayName).toBe('Orchestrator (Carbon)');
    expect(models.filter((m) => m.isDefault)).toHaveLength(1);
    expect(models.every((m) => !/\s/.test(m.id))).toBe(true);
  });

  it('keeps a display-name-only line from older releases as both id and name', () => {
    expect(parseAntigravityModels('Fetching available models...\nGemini 3 Pro (High)\n')).toEqual([
      { id: 'Gemini 3 Pro (High)', displayName: 'Gemini 3 Pro (High)', isDefault: true },
    ]);
  });
});
