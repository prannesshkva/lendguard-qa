import crypto from 'node:crypto';
import type { CurrencyCode } from '../../src/domain/loan-engine.js';

export interface CreateLoanPayload {
  borrowerName: string;
  borrowerEmail: string;
  borrowerPhone: string;
  borrowerPan: string;
  currency: CurrencyCode;
  principalMinor: number;
  annualRateBps: number;
  disbursedOn: string;
  dueOn: string;
}

export interface RepaymentPayload {
  amountMinor: number;
  effectiveDate: string;
  reference: string;
  txType: 'REPAYMENT' | 'REVERSAL';
}

function uniqueSuffix(): string {
  return crypto.randomBytes(3).toString('hex').toUpperCase();
}

export function buildLoanPayload(overrides: Partial<CreateLoanPayload> = {}): CreateLoanPayload {
  const tag = uniqueSuffix();
  return {
    borrowerName: `Horizon Mfg ${tag} Pvt Ltd`,
    borrowerEmail: `treasury.${tag.toLowerCase()}@horizonmfg.in`,
    borrowerPhone: '+919845012345',
    borrowerPan: `HZMFG${tag.slice(0, 4)}K`.slice(0, 10),
    currency: 'INR',
    principalMinor: 15_000_000, // INR 150,000.00
    annualRateBps: 1350, // 13.50%
    disbursedOn: '2026-03-01',
    dueOn: '2026-09-01',
    ...overrides
  };
}

export function buildRepaymentPayload(overrides: Partial<RepaymentPayload> = {}): RepaymentPayload {
  const tag = uniqueSuffix();
  return {
    amountMinor: 2_500_000,
    effectiveDate: '2026-04-01',
    reference: `UTR-${tag}`,
    txType: 'REPAYMENT',
    ...overrides
  };
}
