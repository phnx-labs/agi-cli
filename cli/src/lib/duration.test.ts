import { describe, it, expect } from 'vitest';
import { parseDuration, parseTimeout } from './duration.js';

describe('parseDuration', () => {
  it('accepts plain numeric seconds', () => {
    expect(parseDuration(30)).toBe(30);
  });

  it('parses bare-second strings', () => {
    expect(parseDuration('45')).toBe(45);
    expect(parseDuration('45s')).toBe(45);
  });

  it('parses minutes', () => {
    expect(parseDuration('5m')).toBe(300);
    expect(parseDuration('1min')).toBe(60);
  });

  it('parses hours', () => {
    expect(parseDuration('1h')).toBe(3600);
    expect(parseDuration('2hr')).toBe(7200);
  });

  it('parses days', () => {
    expect(parseDuration('1d')).toBe(86400);
    expect(parseDuration('7d')).toBe(604800);
    expect(parseDuration('2days')).toBe(172800);
  });

  it('parses weeks', () => {
    expect(parseDuration('1w')).toBe(604800);
    expect(parseDuration('1week')).toBe(604800);
    expect(parseDuration('2weeks')).toBe(1209600);
  });

  it('adds combined units', () => {
    expect(parseDuration('2h30m')).toBe(9000);
    expect(parseDuration('1m20s')).toBe(80);
    expect(parseDuration('1d 2h')).toBe(93600);
  });

  it('rejects garbage', () => {
    expect(parseDuration('1.5h')).toBeNull();
    expect(parseDuration('5x')).toBeNull();
    expect(parseDuration('0s')).toBeNull();
    expect(parseDuration('5m later')).toBeNull();
    expect(parseDuration('9'.repeat(400))).toBeNull();
    expect(parseDuration(`${'9'.repeat(400)}s`)).toBeNull();
    expect(parseDuration('abc')).toBeNull();
    expect(parseDuration('')).toBeNull();
    expect(parseDuration('-5m')).toBeNull();
    expect(parseDuration(undefined)).toBeNull();
    expect(parseDuration(0)).toBeNull();
  });
});

describe('parseTimeout', () => {
  it('reads seconds, bare numbers and combined units as milliseconds', () => {
    expect(parseTimeout('80s')).toBe(80_000);
    expect(parseTimeout('60')).toBe(60_000);
    expect(parseTimeout('2h30m')).toBe(9_000_000);
    expect(parseTimeout('1w')).toBe(604_800_000);
  });

  it('refuses zero, garbage and anything over a week, naming the accepted form', () => {
    for (const bad of ['0', '0m', '80x', '1.5h', '', '8d']) {
      expect(() => parseTimeout(bad)).toThrow(/use a positive duration up to 1w, such as 90s, 30m, 2h30m or 1d/);
    }
  });
});
