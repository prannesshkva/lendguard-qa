import { describe, expect, it } from 'vitest';
import {
  addMonthsPreserveMonthEnd,
  adjustForBusinessDay,
  calculateAccruedInterest,
  calculateDaysPastDue,
  computeLedgerSummary,
  isLeapYear,
  roundBigIntFraction,
  type CurrencyCode
} from '../../src/domain/loan-engine.js';

describe('Loan Engine — Known-Answer & Financial Edge-Case Suite', () => {
  describe('Leap years & month-end schedule rollovers', () => {
    it.each([
      [2024, true],
      [2025, false],
      [2028, true],
      [2000, true],
      [1900, false]
    ])('correctly classifies leap year %i -> %s', (year, expected) => {
      expect(isLeapYear(year)).toBe(expected);
    });

    it.each([
      ['2025-01-31', 1, '2025-02-28', 'non-leap Jan 31 -> Feb 28'],
      ['2024-01-31', 1, '2024-02-29', 'leap year Jan 31 -> Feb 29'],
      ['2024-02-29', 12, '2025-02-28', 'leap day + 1 year -> Feb 28'],
      ['2025-03-31', 1, '2025-04-30', '31-day month -> 30-day month'],
      ['2025-11-30', 3, '2026-02-28', 'year boundary rollover into Feb']
    ])('clamps month-end %s + %i months -> %s (%s)', (start, months, expected) => {
      expect(addMonthsPreserveMonthEnd(start, months)).toBe(expected);
    });
  });

  describe('Business-day & holiday adjustments (Modified Following)', () => {
    it('rolls a Saturday due date forward to Monday for IN/UK markets', () => {
      // 2026-05-02 is Saturday
      expect(adjustForBusinessDay('2026-05-02')).toBe('2026-05-04');
    });

    it('applies Modified Following rollback when forward roll crosses month-end', () => {
      // 2026-01-31 is Saturday; rolling forward would enter February -> rolls back to Friday 2026-01-30
      expect(adjustForBusinessDay('2026-01-31')).toBe('2026-01-30');
    });

    it('skips consecutive weekend + public holiday chains', () => {
      // 2026-01-24 Sat, 2026-01-25 Sun, 2026-01-26 Republic Day (Mon) -> 2026-01-27 Tue
      expect(adjustForBusinessDay('2026-01-24', ['2026-01-26'])).toBe('2026-01-27');
    });

    it('supports GCC Fri/Sat weekend conventions', () => {
      // 2026-05-01 is Friday -> rolls to Sunday 2026-05-03 when weekend is [5, 6]
      expect(adjustForBusinessDay('2026-05-01', [], [5, 6])).toBe('2026-05-03');
    });
  });

  describe('Rounding modes (HALF_UP vs Banker HALF_EVEN) & exact interest accrual', () => {
    it('distinguishes HALF_UP vs HALF_EVEN on exact .5 ties', () => {
      expect(roundBigIntFraction(5n, 2n, 'HALF_UP')).toBe(3n); // 2.5 -> 3
      expect(roundBigIntFraction(5n, 2n, 'HALF_EVEN')).toBe(2n); // 2.5 -> 2 (even)
      expect(roundBigIntFraction(7n, 2n, 'HALF_EVEN')).toBe(4n); // 3.5 -> 4 (even)
    });

    it('matches known-answer ACT/365 interest accrual in integer paise', () => {
      // Principal: INR 1,000,000.00 (100,000,000 paise), 12.00% (1200 bps), 30 days
      // Exact = 100,000,000 * 1200 * 30 / (10,000 * 365) = 986,301.3698... -> 986,301 paise
      const interest = calculateAccruedInterest({
        principalMinor: 100_000_000,
        annualRateBps: 1200,
        startDate: '2026-03-01',
        endDate: '2026-03-31',
        convention: 'ACT/365',
        rounding: 'HALF_UP'
      });
      expect(interest).toBe(986_301);
    });

    it('handles ACT/ACT split across leap year (2024) into non-leap year (2025) without double-rounding', () => {
      // 2024-12-20 -> 2025-01-01 = 12 days in leap year (366)
      // 2025-01-01 -> 2025-01-10 = 9 days in non-leap year (365)
      // Principal = 36,600,000 minor units, rate = 10.00% (1000 bps)
      // 2024 part = 36,600,000 * 0.10 * 12 / 366 = 120,000 exact
      // 2025 part = 36,600,000 * 0.10 * 9 / 365 = 90,246.5753... -> total 210,246.5753 -> 210,247
      const interest = calculateAccruedInterest({
        principalMinor: 36_600_000,
        annualRateBps: 1000,
        startDate: '2024-12-20',
        endDate: '2025-01-10',
        convention: 'ACT/ACT',
        rounding: 'HALF_UP'
      });
      expect(interest).toBe(210_247);
    });

    it('returns 0 for zero-day accrual and rejects inverted date ranges', () => {
      expect(
        calculateAccruedInterest({
          principalMinor: 50_000_000,
          annualRateBps: 1200,
          startDate: '2026-05-01',
          endDate: '2026-05-01'
        })
      ).toBe(0);

      expect(() =>
        calculateAccruedInterest({
          principalMinor: 50_000_000,
          annualRateBps: 1200,
          startDate: '2026-05-10',
          endDate: '2026-05-01'
        })
      ).toThrow(RangeError);
    });
  });

  describe('Days Past Due (DPD) across India (IST), GCC (GST) & UK (GMT/BST) time zones', () => {
    it('evaluates midnight cutoff accurately across regions for the exact same UTC instant', () => {
      // 2026-05-01T19:00:00Z is:
      //   - 2026-05-02 00:30 in Asia/Kolkata (UTC+5:30) -> 1 DPD past 2026-05-01
      //   - 2026-05-01 23:00 in Asia/Dubai   (UTC+4:00) -> 0 DPD
      //   - 2026-05-01 20:00 in Europe/London (BST +1)  -> 0 DPD
      const instant = '2026-05-01T19:00:00Z';
      expect(calculateDaysPastDue('2026-05-01', instant, 'Asia/Kolkata')).toBe(1);
      expect(calculateDaysPastDue('2026-05-01', instant, 'Asia/Dubai')).toBe(0);
      expect(calculateDaysPastDue('2026-05-01', instant, 'Europe/London')).toBe(0);
    });

    it('accounts for UK BST (summer) vs GMT (winter) offset at 23:30 UTC', () => {
      // Summer (BST = UTC+1): 2026-07-10T23:30:00Z is 2026-07-11 00:30 in London -> 1 DPD past 2026-07-10
      expect(calculateDaysPastDue('2026-07-10', '2026-07-10T23:30:00Z', 'Europe/London')).toBe(1);
      // Winter (GMT = UTC+0): 2026-12-10T23:30:00Z is 2026-12-10 23:30 in London -> 0 DPD past 2026-12-10
      expect(calculateDaysPastDue('2026-12-10', '2026-12-10T23:30:00Z', 'Europe/London')).toBe(0);
    });
  });

  describe('Multi-currency ledger balances, repayments & reversals', () => {
    it.each<CurrencyCode>(['INR', 'AED', 'GBP'])(
      'maintains exact double-entry balance through accrual, repayment, reversal & closure (%s)',
      (currency) => {
        const summary = computeLedgerSummary(currency, [
          { txType: 'DISBURSEMENT', amountMinor: 10_000_000, currency, effectiveDate: '2026-01-01', reference: 'D1' },
          { txType: 'ACCRUAL', amountMinor: 100_000, currency, effectiveDate: '2026-01-31', reference: 'A1' },
          { txType: 'REPAYMENT', amountMinor: 4_000_000, currency, effectiveDate: '2026-02-01', reference: 'R1' },
          { txType: 'REVERSAL', amountMinor: 4_000_000, currency, effectiveDate: '2026-02-02', reference: 'REV1' },
          { txType: 'REPAYMENT', amountMinor: 10_100_000, currency, effectiveDate: '2026-02-05', reference: 'R2' }
        ]);

        expect(summary.balanced).toBe(true);
        expect(summary.principalMinor).toBe(10_000_000);
        expect(summary.accruedInterestMinor).toBe(100_000);
        expect(summary.reversedMinor).toBe(4_000_000);
        expect(summary.repaidMinor).toBe(10_100_000);
        expect(summary.outstandingBalanceMinor).toBe(0);
        expect(summary.status).toBe('CLOSED');
      }
    );

    it('rejects mixed-currency entries, over-repayment, and over-reversal', () => {
      expect(() =>
        computeLedgerSummary('INR', [
          { txType: 'DISBURSEMENT', amountMinor: 10_000, currency: 'AED', effectiveDate: '2026-01-01', reference: 'BAD' }
        ])
      ).toThrow(/Currency mismatch/);

      expect(() =>
        computeLedgerSummary('INR', [
          { txType: 'DISBURSEMENT', amountMinor: 10_000, currency: 'INR', effectiveDate: '2026-01-01', reference: 'D1' },
          { txType: 'REPAYMENT', amountMinor: 10_001, currency: 'INR', effectiveDate: '2026-01-02', reference: 'R1' }
        ])
      ).toThrow(/exceed total borrower obligation/);

      expect(() =>
        computeLedgerSummary('GBP', [
          { txType: 'DISBURSEMENT', amountMinor: 10_000, currency: 'GBP', effectiveDate: '2026-01-01', reference: 'D1' },
          { txType: 'REPAYMENT', amountMinor: 2_000, currency: 'GBP', effectiveDate: '2026-01-02', reference: 'R1' },
          { txType: 'REVERSAL', amountMinor: 2_500, currency: 'GBP', effectiveDate: '2026-01-03', reference: 'REV1' }
        ])
      ).toThrow(/Reversal cannot exceed/);
    });
  });
});
