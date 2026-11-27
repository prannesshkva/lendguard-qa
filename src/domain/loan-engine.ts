/**
 * Pure-TypeScript Loan Calculation Engine.
 * All monetary figures use integer minor units (paise / fils / pence) with BigInt
 * intermediate arithmetic to eliminate IEEE-754 floating-point drift.
 */

export type CurrencyCode = 'INR' | 'AED' | 'GBP';
export type RoundingMode = 'HALF_UP' | 'HALF_EVEN';
export type DayCountConvention = 'ACT/365' | 'ACT/ACT';
export type RegionTimeZone = 'Asia/Kolkata' | 'Asia/Dubai' | 'Europe/London';

export const CURRENCY_META: Record<CurrencyCode, { minorDecimals: number; symbol: string }> = {
  INR: { minorDecimals: 2, symbol: '₹' },
  AED: { minorDecimals: 2, symbol: 'AED ' },
  GBP: { minorDecimals: 2, symbol: '£' }
};

export interface LedgerTransaction {
  txType: 'DISBURSEMENT' | 'ACCRUAL' | 'REPAYMENT' | 'REVERSAL';
  amountMinor: number;
  currency: CurrencyCode;
  effectiveDate: string; // YYYY-MM-DD
  reference: string;
}

export interface LedgerSummary {
  currency: CurrencyCode;
  principalMinor: number;
  accruedInterestMinor: number;
  repaidMinor: number;
  reversedMinor: number;
  outstandingBalanceMinor: number;
  totalDebitsMinor: number;
  totalCreditsMinor: number;
  balanced: boolean;
  status: 'ACTIVE' | 'CLOSED';
}

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function daysInYear(year: number): 365 | 366 {
  return isLeapYear(year) ? 366 : 365;
}

export function daysInMonth(year: number, month1Based: number): number {
  const days = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const value = days[month1Based - 1];
  if (value === undefined) {
    throw new RangeError(`Invalid month: ${month1Based}`);
  }
  return value;
}

export function parseIsoDateParts(isoDate: string): { year: number; month: number; day: number } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) {
    throw new RangeError(`Invalid ISO date format (expected YYYY-MM-DD): ${isoDate}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    throw new RangeError(`Non-existent calendar date: ${isoDate}`);
  }
  return { year, month, day };
}

export function formatIsoDateParts(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function diffDaysIso(startIso: string, endIso: string): number {
  const s = parseIsoDateParts(startIso);
  const e = parseIsoDateParts(endIso);
  const startMs = Date.UTC(s.year, s.month - 1, s.day);
  const endMs = Date.UTC(e.year, e.month - 1, e.day);
  return Math.round((endMs - startMs) / 86_400_000);
}

export function addDaysIso(isoDate: string, deltaDays: number): string {
  const { year, month, day } = parseIsoDateParts(isoDate);
  const dt = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return formatIsoDateParts(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

/**
 * Adds months while clamping end-of-month dates cleanly (e.g. Jan 31 + 1m -> Feb 28/29).
 */
export function addMonthsPreserveMonthEnd(isoDate: string, months: number): string {
  const { year, month, day } = parseIsoDateParts(isoDate);
  const totalMonths = year * 12 + (month - 1) + months;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = (totalMonths % 12) + 1;
  const clampedDay = Math.min(day, daysInMonth(targetYear, targetMonth));
  return formatIsoDateParts(targetYear, targetMonth, clampedDay);
}

/**
 * Adjusts a payment date using Modified Following business-day convention.
 * Defaults to Sat/Sun weekend (IN/UK); pass [5, 6] for Fri/Sat GCC markets where applicable.
 */
export function adjustForBusinessDay(
  isoDate: string,
  holidays: readonly string[] = [],
  weekendDays: readonly number[] = [0, 6]
): string {
  const holidaySet = new Set(holidays);
  const weekendSet = new Set(weekendDays);
  const original = parseIsoDateParts(isoDate);

  const isNonBusinessDay = (d: string): boolean => {
    const p = parseIsoDateParts(d);
    const dow = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay();
    return weekendSet.has(dow) || holidaySet.has(d);
  };

  if (!isNonBusinessDay(isoDate)) return isoDate;

  // Try rolling forward first
  let candidate = isoDate;
  while (isNonBusinessDay(candidate)) {
    candidate = addDaysIso(candidate, 1);
  }
  const forwardParts = parseIsoDateParts(candidate);
  if (forwardParts.month === original.month) {
    return candidate;
  }

  // Modified Following: if rolling forward crosses into next month, roll backward instead
  candidate = isoDate;
  while (isNonBusinessDay(candidate)) {
    candidate = addDaysIso(candidate, -1);
  }
  return candidate;
}

export function roundBigIntFraction(numerator: bigint, denominator: bigint, mode: RoundingMode): bigint {
  if (denominator <= 0n) throw new RangeError('Denominator must be positive');
  if (numerator < 0n) {
    return -roundBigIntFraction(-numerator, denominator, mode);
  }
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  const twiceRemainder = remainder * 2n;

  if (twiceRemainder < denominator) return quotient;
  if (twiceRemainder > denominator) return quotient + 1n;

  // Exact tie (x.5)
  if (mode === 'HALF_UP') return quotient + 1n;
  // HALF_EVEN (Banker's rounding)
  return quotient % 2n === 0n ? quotient : quotient + 1n;
}

export interface AccrualInput {
  principalMinor: number;
  annualRateBps: number; // e.g., 1250 = 12.50%
  startDate: string; // inclusive YYYY-MM-DD
  endDate: string; // exclusive YYYY-MM-DD
  convention?: DayCountConvention;
  rounding?: RoundingMode;
}

/**
 * Calculates interest accrual in minor units using exact BigInt fraction arithmetic.
 * For ACT/ACT, splits accruals spanning leap and non-leap calendar years accurately.
 */
export function calculateAccruedInterest(input: AccrualInput): number {
  const {
    principalMinor,
    annualRateBps,
    startDate,
    endDate,
    convention = 'ACT/365',
    rounding = 'HALF_UP'
  } = input;

  if (!Number.isInteger(principalMinor) || principalMinor < 0) {
    throw new RangeError('principalMinor must be a non-negative integer');
  }
  if (!Number.isInteger(annualRateBps) || annualRateBps < 0) {
    throw new RangeError('annualRateBps must be a non-negative integer');
  }

  const totalDays = diffDaysIso(startDate, endDate);
  if (totalDays < 0) {
    throw new RangeError(`endDate (${endDate}) cannot precede startDate (${startDate})`);
  }
  if (totalDays === 0 || principalMinor === 0 || annualRateBps === 0) {
    return 0;
  }

  const P = BigInt(principalMinor);
  const R = BigInt(annualRateBps);

  if (convention === 'ACT/365') {
    const numerator = P * R * BigInt(totalDays);
    const denominator = 10_000n * 365n;
    return Number(roundBigIntFraction(numerator, denominator, rounding));
  }

  // ACT/ACT: sum exact rational fractions per calendar year, then round once at the end
  let cursor = startDate;
  let accNum = 0n;
  let accDen = 1n;

  while (diffDaysIso(cursor, endDate) > 0) {
    const { year } = parseIsoDateParts(cursor);
    const nextYearStart = formatIsoDateParts(year + 1, 1, 1);
    const segmentEnd = diffDaysIso(nextYearStart, endDate) > 0 ? nextYearStart : endDate;
    const segmentDays = BigInt(diffDaysIso(cursor, segmentEnd));
    const yearBasis = BigInt(daysInYear(year));

    const segNum = P * R * segmentDays;
    const segDen = 10_000n * yearBasis;

    // Exact rational addition: accNum/accDen + segNum/segDen
    accNum = accNum * segDen + segNum * accDen;
    accDen = accDen * segDen;
    cursor = segmentEnd;
  }

  return Number(roundBigIntFraction(accNum, accDen, rounding));
}

/**
 * Computes Days Past Due (DPD) relative to a regional IANA timezone's local calendar date.
 * Returns 0 if not yet past due.
 */
export function calculateDaysPastDue(
  dueDateIso: string,
  asOfUtcIso: string,
  timeZone: RegionTimeZone
): number {
  const asOfDate = new Date(asOfUtcIso);
  if (Number.isNaN(asOfDate.getTime())) {
    throw new RangeError(`Invalid UTC timestamp: ${asOfUtcIso}`);
  }
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  const localDateIso = formatter.format(asOfDate); // YYYY-MM-DD
  const delta = diffDaysIso(dueDateIso, localDateIso);
  return Math.max(0, delta);
}

/**
 * Replays loan ledger transactions and enforces double-entry accounting invariants.
 * Debits = Disbursement + Accrual + Reversal (increases borrower liability)
 * Credits = Repayment (decreases borrower liability)
 */
export function computeLedgerSummary(
  currency: CurrencyCode,
  transactions: readonly LedgerTransaction[]
): LedgerSummary {
  let principalMinor = 0;
  let accruedInterestMinor = 0;
  let repaidMinor = 0;
  let reversedMinor = 0;

  for (const tx of transactions) {
    if (tx.currency !== currency) {
      throw new RangeError(`Currency mismatch: expected ${currency}, received ${tx.currency}`);
    }
    if (!Number.isInteger(tx.amountMinor) || tx.amountMinor <= 0) {
      throw new RangeError(`Transaction amount must be a positive integer minor unit`);
    }

    switch (tx.txType) {
      case 'DISBURSEMENT':
        principalMinor += tx.amountMinor;
        break;
      case 'ACCRUAL':
        accruedInterestMinor += tx.amountMinor;
        break;
      case 'REPAYMENT':
        repaidMinor += tx.amountMinor;
        break;
      case 'REVERSAL':
        if (reversedMinor + tx.amountMinor > repaidMinor) {
          throw new RangeError('Reversal cannot exceed cumulative repayments');
        }
        reversedMinor += tx.amountMinor;
        break;
    }
  }

  const totalDebitsMinor = principalMinor + accruedInterestMinor + reversedMinor;
  const totalCreditsMinor = repaidMinor;
  const outstandingBalanceMinor = totalDebitsMinor - totalCreditsMinor;

  if (outstandingBalanceMinor < 0) {
    throw new RangeError('Repayments cannot exceed total borrower obligation');
  }

  const netRepaid = repaidMinor - reversedMinor;
  const balanced = outstandingBalanceMinor === principalMinor + accruedInterestMinor - netRepaid;

  return {
    currency,
    principalMinor,
    accruedInterestMinor,
    repaidMinor: netRepaid,
    reversedMinor,
    outstandingBalanceMinor,
    totalDebitsMinor,
    totalCreditsMinor,
    balanced,
    status: outstandingBalanceMinor === 0 && principalMinor > 0 ? 'CLOSED' : 'ACTIVE'
  };
}
