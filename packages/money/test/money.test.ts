import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  AmountError,
  INT64_MAX,
  formatClassic,
  formatUnits,
  parseClassicAmount,
  parseUnits,
  sumClassic,
} from '../src/index.js';

describe('parseUnits', () => {
  it('parses whole and fractional amounts exactly', () => {
    expect(parseUnits('1')).toBe(10_000_000n);
    expect(parseUnits('0.0000001')).toBe(1n);
    expect(parseUnits('100.5')).toBe(1_005_000_000n);
    expect(parseUnits('922337203685.4775807')).toBe(INT64_MAX);
  });

  it.each(['', '-1', '+1', '1e5', '1,000', '.5', '01', '1.', ' 1', 'abc', '0x10'])(
    'rejects malformed input %j',
    (bad) => {
      expect(() => parseUnits(bad)).toThrowError(AmountError);
    },
  );

  it('never rounds: too many decimals is an error', () => {
    expect(() => parseUnits('0.00000001')).toThrow(/at most 7/);
  });

  it('supports other decimal counts (Soroban tokens)', () => {
    expect(parseUnits('1.5', 18)).toBe(1_500_000_000_000_000_000n);
    expect(parseUnits('42', 0)).toBe(42n);
  });
});

describe('formatUnits', () => {
  it('formats and trims', () => {
    expect(formatClassic(1n)).toBe('0.0000001');
    expect(formatClassic(10_000_000n)).toBe('1');
    expect(formatClassic(10_000_000n, { fixed: true })).toBe('1.0000000');
    expect(formatUnits(-15n, 1)).toBe('-1.5');
  });

  it('round-trips every int64 amount', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: INT64_MAX }), (stroops) => {
        expect(parseUnits(formatClassic(stroops))).toBe(stroops);
      }),
    );
  });
});

describe('classic amount rules', () => {
  it('rejects zero and overflow', () => {
    expect(() => parseClassicAmount('0')).toThrow(/greater than zero/);
    expect(() => parseClassicAmount('922337203685.4775808')).toThrow(/int64/);
  });

  it('sums with overflow detection', () => {
    expect(sumClassic([1n, 2n, 3n])).toBe(6n);
    expect(() => sumClassic([INT64_MAX, 1n])).toThrow(/int64/);
  });
});
