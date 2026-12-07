/**
 * Exact money arithmetic for Stellar amounts.
 *
 * Classic Stellar amounts are signed 64-bit integers of "stroops" with 7 implied decimals
 * (1 XLM = 10,000,000 stroops). Soroban tokens use i128 with a token-defined number of decimals.
 * Nothing in this module ever touches a JavaScript `number` for money.
 */

export const CLASSIC_DECIMALS = 7;
export const STROOPS_PER_UNIT = 10_000_000n;
/** Largest classic amount: int64 max, in stroops. */
export const INT64_MAX = 9_223_372_036_854_775_807n;
/** i128 bounds, for Soroban token amounts. */
export const I128_MAX = (1n << 127n) - 1n;
export const I128_MIN = -(1n << 127n);

export class AmountError extends Error {
  constructor(
    readonly code:
      | 'AMOUNT_FORMAT'
      | 'AMOUNT_PRECISION'
      | 'AMOUNT_NOT_POSITIVE'
      | 'AMOUNT_OVERFLOW'
      | 'DECIMALS_INVALID',
    message: string,
  ) {
    super(message);
    this.name = 'AmountError';
  }
}

function checkDecimals(decimals: number): void {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 38) {
    throw new AmountError('DECIMALS_INVALID', `decimals must be an integer in [0, 38], got ${decimals}`);
  }
}

/**
 * Parse a non-negative decimal string into base units.
 * Accepts "12", "12.5", "0.0000001". Rejects signs, exponents, separators, leading "." and
 * more fractional digits than `decimals` (we never round silently).
 */
export function parseUnits(text: string, decimals: number = CLASSIC_DECIMALS): bigint {
  checkDecimals(decimals);
  if (typeof text !== 'string' || !/^(0|[1-9]\d*)(\.\d+)?$/.test(text)) {
    throw new AmountError('AMOUNT_FORMAT', `not a plain non-negative decimal: ${JSON.stringify(text)}`);
  }
  const [whole = '0', frac = ''] = text.split('.');
  if (frac.length > decimals) {
    throw new AmountError(
      'AMOUNT_PRECISION',
      `${text} has ${frac.length} fractional digits; at most ${decimals} allowed`,
    );
  }
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0') || '0');
}

/** Format base units as a decimal string. Trailing fractional zeros are trimmed unless `fixed`. */
export function formatUnits(
  units: bigint,
  decimals: number = CLASSIC_DECIMALS,
  opts: { fixed?: boolean } = {},
): string {
  checkDecimals(decimals);
  const negative = units < 0n;
  const abs = negative ? -units : units;
  const base = 10n ** BigInt(decimals);
  const whole = (abs / base).toString();
  let frac = decimals === 0 ? '' : (abs % base).toString().padStart(decimals, '0');
  if (!opts.fixed) frac = frac.replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
}

/** Parse a classic amount (7 decimals) that must be a valid, strictly positive payment amount. */
export function parseClassicAmount(text: string): bigint {
  const stroops = parseUnits(text, CLASSIC_DECIMALS);
  assertClassicAmount(stroops);
  return stroops;
}

export function assertClassicAmount(stroops: bigint): void {
  if (stroops <= 0n) throw new AmountError('AMOUNT_NOT_POSITIVE', 'amount must be greater than zero');
  if (stroops > INT64_MAX) throw new AmountError('AMOUNT_OVERFLOW', 'amount exceeds the int64 limit');
}

export function formatClassic(stroops: bigint, opts: { fixed?: boolean } = {}): string {
  return formatUnits(stroops, CLASSIC_DECIMALS, opts);
}

/** Sum classic amounts with an int64 overflow check (batch totals). */
export function sumClassic(amounts: Iterable<bigint>): bigint {
  let total = 0n;
  for (const a of amounts) {
    total += a;
    if (total > INT64_MAX) throw new AmountError('AMOUNT_OVERFLOW', 'sum exceeds the int64 limit');
  }
  return total;
}
