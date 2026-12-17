import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildSessionDigest, sessionTitleModelInput } from './digest.js';

const testdata = path.join(import.meta.dirname, 'testdata');
const events = JSON.parse(fs.readFileSync(path.join(testdata, 'digest-events.json'), 'utf8'));

describe('buildSessionDigest', () => {
  it('reproduces the digest the session models were trained on, byte for byte', () => {
    expect(buildSessionDigest(events)?.digest).toBe(fs.readFileSync(path.join(testdata, 'digest-expected.txt'), 'utf8'));
  });

  it('has no digest when no message is the owner typing', () => {
    expect(buildSessionDigest(events.filter((e: { role?: string }) => e.role !== 'user'))).toBeUndefined();
  });

  it('titles from the repo context and the request sections, never the session tail', () => {
    const input = sessionTitleModelInput({ project: 'billing', ticketId: 'BIL-7', gitBranch: null }, buildSessionDigest(events)!);
    expect(input.startsWith('Repository: billing\nTicket: BIL-7\n\nREQUEST:\nFix the flaky retry test')).toBe(true);
    expect(input).toContain('LATER USER MESSAGES:\n- and add a test for the header\n- do it now please\n- ship it');
    expect(input).not.toContain('ACTIVITY:');
  });
});
