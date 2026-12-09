import { describe, it, expect } from 'vitest';
import { buildLoopConfig, loopExitCode } from './exec.js';

describe('buildLoopConfig (issue #332)', () => {
  it('returns undefined for a plain run (no --loop)', () => {
    expect(buildLoopConfig({})).toBeUndefined();
  });

  it('activates a bare loop on --loop alone (driver applies its own cap)', () => {
    expect(buildLoopConfig({ loop: true })).toEqual({});
  });

  it('passes --loop flag values through to the driver config', () => {
    expect(buildLoopConfig({ loop: true, until: 'signal', maxIterations: '7', budget: '999', interval: '10m' }))
      .toEqual({ until: 'signal', maxIterations: 7, budget: 999, interval: '10m' });
  });

  it('ignores loop flags without --loop', () => {
    expect(buildLoopConfig({ maxIterations: '3' })).toBeUndefined();
  });

  it('rejects an invalid --until', () => {
    expect(() => buildLoopConfig({ loop: true, until: 'forever' })).toThrow(/Only 'signal'/);
  });

  it('rejects a non-positive --max-iterations', () => {
    expect(() => buildLoopConfig({ loop: true, maxIterations: '0' })).toThrow(/positive integer/);
    expect(() => buildLoopConfig({ loop: true, maxIterations: 'abc' })).toThrow(/positive integer/);
  });

  it('rejects a non-positive --budget', () => {
    expect(() => buildLoopConfig({ loop: true, budget: '-5' })).toThrow(/positive token/);
  });

  it('accepts "0" and valid durations for --interval', () => {
    expect(buildLoopConfig({ loop: true, interval: '0' })).toEqual({ interval: '0' });
    expect(buildLoopConfig({ loop: true, interval: '30m' })).toEqual({ interval: '30m' });
    expect(buildLoopConfig({ loop: true, interval: '2h30m' })).toEqual({ interval: '2h30m' });
  });

  it('rejects an unparseable --interval instead of silently running back-to-back (FIX 3)', () => {
    expect(() => buildLoopConfig({ loop: true, interval: '30s' })).toThrow(/Invalid --interval/);
    expect(() => buildLoopConfig({ loop: true, interval: '5' })).toThrow(/Invalid --interval/);
    expect(() => buildLoopConfig({ loop: true, interval: 'abc' })).toThrow(/Invalid --interval/);
  });
});

describe('loopExitCode', () => {
  it('maps clean stops to 0', () => {
    expect(loopExitCode('condition-met')).toBe(0);
    expect(loopExitCode('max')).toBe(0);
  });

  it('maps budget to 7 (matches BUDGET_KILL_EXIT_CODE)', () => {
    expect(loopExitCode('budget')).toBe(7);
  });

  it('maps signal to 130 and error/stalled to 1', () => {
    expect(loopExitCode('signal')).toBe(130);
    expect(loopExitCode('error')).toBe(1);
    expect(loopExitCode('stalled')).toBe(1);
  });
});
