import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DbAdapter } from './client.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

export const SEED_TENANTS = {
  ALPHA: {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'Alpha Credit India Fund I',
    region: 'IN',
    defaultCurrency: 'INR'
  },
  BETA: {
    id: '22222222-2222-4222-8222-222222222222',
    name: 'Beta GCC Private Debt Fund',
    region: 'GCC',
    defaultCurrency: 'AED'
  }
} as const;

export const SEED_USERS = {
  ALPHA_ADMIN: {
    id: 'aaaa1111-1111-4111-8111-111111111111',
    tenantId: SEED_TENANTS.ALPHA.id,
    email: 'admin@alphafund.in',
    fullName: 'Meera Nair',
    role: 'admin'
  },
  ALPHA_ANALYST: {
    id: 'aaaa2222-1111-4111-8111-111111111111',
    tenantId: SEED_TENANTS.ALPHA.id,
    email: 'analyst@alphafund.in',
    fullName: 'Rohan Deshmukh',
    role: 'analyst'
  },
  ALPHA_VIEWER: {
    id: 'aaaa3333-1111-4111-8111-111111111111',
    tenantId: SEED_TENANTS.ALPHA.id,
    email: 'lp.viewer@alphafund.in',
    fullName: 'Kavita Rao',
    role: 'viewer'
  },
  BETA_ADMIN: {
    id: 'bbbb1111-2222-4222-8222-222222222222',
    tenantId: SEED_TENANTS.BETA.id,
    email: 'admin@betafund.ae',
    fullName: 'Tariq Al-Mansoor',
    role: 'admin'
  }
} as const;

export const SEED_LOANS = {
  ALPHA_LOAN_1: {
    id: '10000000-1111-4111-8111-111111111101',
    tenantId: SEED_TENANTS.ALPHA.id,
    borrowerName: 'Apex Logistics Pvt Ltd',
    borrowerEmail: 'cfo@apexlogistics.in',
    borrowerPhone: '+919876543210',
    borrowerPan: 'ABCDE1234F',
    currency: 'INR',
    principalMinor: 50_000_000, // INR 500,000.00
    annualRateBps: 1250, // 12.50%
    accruedInterestMinor: 520_833,
    repaidMinor: 10_000_000,
    status: 'ACTIVE',
    disbursedOn: '2026-01-15',
    dueOn: '2026-12-15'
  },
  ALPHA_LOAN_2: {
    id: '10000000-1111-4111-8111-111111111102',
    tenantId: SEED_TENANTS.ALPHA.id,
    borrowerName: 'Deccan Precision Tech',
    borrowerEmail: 'finance@deccanprecision.in',
    borrowerPhone: '+919123456789',
    borrowerPan: 'FGHIJ5678K',
    currency: 'INR',
    principalMinor: 25_000_000,
    annualRateBps: 1400,
    accruedInterestMinor: 291_667,
    repaidMinor: 0,
    status: 'ACTIVE',
    disbursedOn: '2026-02-01',
    dueOn: '2026-08-01'
  },
  BETA_SECRET_LOAN: {
    id: '20000000-2222-4222-8222-222222222201',
    tenantId: SEED_TENANTS.BETA.id,
    borrowerName: 'Crescent Energy Holdings LLC',
    borrowerEmail: 'treasury@crescentenergy.ae',
    borrowerPhone: '+971501234567',
    borrowerPan: 'GCCAE9988Z',
    currency: 'AED',
    principalMinor: 80_000_000, // AED 800,000.00
    annualRateBps: 950,
    accruedInterestMinor: 633_333,
    repaidMinor: 0,
    status: 'ACTIVE',
    disbursedOn: '2026-01-10',
    dueOn: '2027-01-10'
  }
} as const;

export async function runMigrationsAndSeed(db: DbAdapter): Promise<void> {
  const migrationPath = resolve(__dirname, '../../db/migrations/001_init_rls.sql');
  const sql = readFileSync(migrationPath, 'utf-8');
  await db.exec(sql);

  for (const t of Object.values(SEED_TENANTS)) {
    await db.query(
      `INSERT INTO tenants (id, name, region, default_currency)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO NOTHING`,
      [t.id, t.name, t.region, t.defaultCurrency]
    );
  }

  for (const u of Object.values(SEED_USERS)) {
    await db.query(
      `INSERT INTO users (id, tenant_id, email, full_name, role)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO NOTHING`,
      [u.id, u.tenantId, u.email, u.fullName, u.role]
    );
  }

  for (const l of Object.values(SEED_LOANS)) {
    await db.withTenant(l.tenantId, async (tx) => {
      await tx.query(
        `INSERT INTO loans (
           id, tenant_id, borrower_name, borrower_email, borrower_phone, borrower_pan,
           currency, principal_minor, annual_rate_bps, accrued_interest_minor, repaid_minor,
           status, disbursed_on, due_on
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         ON CONFLICT (id) DO NOTHING`,
        [
          l.id,
          l.tenantId,
          l.borrowerName,
          l.borrowerEmail,
          l.borrowerPhone,
          l.borrowerPan,
          l.currency,
          l.principalMinor,
          l.annualRateBps,
          l.accruedInterestMinor,
          l.repaidMinor,
          l.status,
          l.disbursedOn,
          l.dueOn
        ]
      );

      // Seed baseline disbursement transaction idempotently
      await tx.query(
        `INSERT INTO loan_transactions (
           id, tenant_id, loan_id, tx_type, amount_minor, currency, effective_date, reference
         ) VALUES ($1, $2, $3, 'DISBURSEMENT', $4, $5, $6, $7)
         ON CONFLICT (id) DO NOTHING`,
        [
          l.id,
          l.tenantId,
          l.id,
          l.principalMinor,
          l.currency,
          l.disbursedOn,
          `DISB-${l.id.slice(-4)}`
        ]
      );
    });
  }
}
