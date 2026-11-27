import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDbAdapter, type DbAdapter } from '../../src/db/client.js';
import { runMigrationsAndSeed, SEED_LOANS, SEED_TENANTS, SEED_USERS } from '../../src/db/migrate.js';

describe('PostgreSQL Row-Level Security (RLS) — Multi-Tenant Isolation Suite', () => {
  let db: DbAdapter;

  beforeAll(async () => {
    db = await createDbAdapter();
    await runMigrationsAndSeed(db);
  });

  afterAll(async () => {
    await db.close();
  });

  it('verifies RLS is enabled, FORCED, and app_user has NOBYPASSRLS in PostgreSQL catalogs', async () => {
    const tablesRes = await db.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      `SELECT relname, relrowsecurity, relforcerowsecurity
       FROM pg_class
       WHERE relname IN ('loans', 'loan_transactions', 'audit_logs')
       ORDER BY relname`
    );

    expect(tablesRes.rows).toHaveLength(3);
    for (const row of tablesRes.rows) {
      expect(row.relrowsecurity, `RLS must be enabled on ${row.relname}`).toBe(true);
      expect(row.relforcerowsecurity, `FORCE RLS must be enabled on ${row.relname}`).toBe(true);
    }

    const roleRes = await db.query<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean }>(
      `SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'app_user'`
    );
    expect(roleRes.rows[0]).toEqual({
      rolname: 'app_user',
      rolsuper: false,
      rolbypassrls: false
    });
  });

  it('fails closed when tenant context is unset (returns 0 rows and rejects writes)', async () => {
    const rows = await db.withTenant(null, async (tx) => {
      const res = await tx.query('SELECT id FROM loans');
      return res.rows;
    });
    expect(rows).toHaveLength(0);

    await expect(
      db.withTenant(null, async (tx) => {
        await tx.query(
          `INSERT INTO loans (
             id, tenant_id, borrower_name, borrower_email, borrower_phone, borrower_pan,
             currency, principal_minor, annual_rate_bps, disbursed_on, due_on
           ) VALUES ($1,$2,'Orphan Co','a@b.com','+919999999999','ABCDE1234F','INR',10000,1000,'2026-01-01','2026-06-01')`,
          [crypto.randomUUID(), SEED_TENANTS.ALPHA.id]
        );
      })
    ).rejects.toThrow(/row-level security/i);
  });

  it('isolates SELECT queries strictly by tenant_id without WHERE filters', async () => {
    const alphaLoans = await db.withTenant(SEED_TENANTS.ALPHA.id, async (tx) => {
      const res = await tx.query<{ id: string; tenant_id: string }>('SELECT id, tenant_id FROM loans');
      return res.rows;
    });

    const betaLoans = await db.withTenant(SEED_TENANTS.BETA.id, async (tx) => {
      const res = await tx.query<{ id: string; tenant_id: string }>('SELECT id, tenant_id FROM loans');
      return res.rows;
    });

    expect(alphaLoans.length).toBeGreaterThanOrEqual(2);
    expect(alphaLoans.every((r) => r.tenant_id === SEED_TENANTS.ALPHA.id)).toBe(true);
    expect(alphaLoans.some((r) => r.id === SEED_LOANS.BETA_SECRET_LOAN.id)).toBe(false);

    expect(betaLoans.length).toBeGreaterThanOrEqual(1);
    expect(betaLoans.every((r) => r.tenant_id === SEED_TENANTS.BETA.id)).toBe(true);
    expect(betaLoans.some((r) => r.id === SEED_LOANS.ALPHA_LOAN_1.id)).toBe(false);
  });

  it('blocks cross-tenant INSERT, UPDATE, and DELETE attempts at the database layer', async () => {
    // 1. Cross-tenant INSERT must throw RLS WITH CHECK error
    await expect(
      db.withTenant(SEED_TENANTS.ALPHA.id, async (tx) => {
        await tx.query(
          `INSERT INTO loans (
             id, tenant_id, borrower_name, borrower_email, borrower_phone, borrower_pan,
             currency, principal_minor, annual_rate_bps, disbursed_on, due_on
           ) VALUES ($1,$2,'Spoofed Beta Loan','x@beta.ae','+971500000000','SPOOF1234A','AED',50000,900,'2026-01-01','2026-12-01')`,
          [crypto.randomUUID(), SEED_TENANTS.BETA.id]
        );
      })
    ).rejects.toThrow(/row-level security/i);

    // 2. Cross-tenant UPDATE affects 0 rows
    const updateCount = await db.withTenant(SEED_TENANTS.ALPHA.id, async (tx) => {
      const res = await tx.query(`UPDATE loans SET status = 'CLOSED' WHERE id = $1`, [SEED_LOANS.BETA_SECRET_LOAN.id]);
      return res.rowCount;
    });
    expect(updateCount).toBe(0);

    // 3. Cross-tenant DELETE affects 0 rows
    const deleteCount = await db.withTenant(SEED_TENANTS.ALPHA.id, async (tx) => {
      const res = await tx.query(`DELETE FROM loans WHERE id = $1`, [SEED_LOANS.BETA_SECRET_LOAN.id]);
      return res.rowCount;
    });
    expect(deleteCount).toBe(0);

    // Confirm Beta's record remains intact and ACTIVE
    const betaCheck = await db.withTenant(SEED_TENANTS.BETA.id, async (tx) => {
      const res = await tx.query<{ status: string }>(`SELECT status FROM loans WHERE id = $1`, [
        SEED_LOANS.BETA_SECRET_LOAN.id
      ]);
      return res.rows[0];
    });
    expect(betaCheck?.status).toBe('ACTIVE');
  });

  it('prevents connection-pool context leakage via SET LOCAL transaction scoping', async () => {
    // Run back-to-back transactions switching ALPHA -> BETA -> null
    const r1 = await db.withTenant(SEED_TENANTS.ALPHA.id, (tx) =>
      tx.query<{ tenant_id: string }>('SELECT DISTINCT tenant_id FROM loans')
    );
    const r2 = await db.withTenant(SEED_TENANTS.BETA.id, (tx) =>
      tx.query<{ tenant_id: string }>('SELECT DISTINCT tenant_id FROM loans')
    );
    const r3 = await db.withTenant(null, (tx) => tx.query('SELECT id FROM loans'));

    expect(r1.rows.map((r) => r.tenant_id)).toEqual([SEED_TENANTS.ALPHA.id]);
    expect(r2.rows.map((r) => r.tenant_id)).toEqual([SEED_TENANTS.BETA.id]);
    expect(r3.rows).toHaveLength(0);
  });

  it('enforces append-only immutability and tenant isolation on audit_logs', async () => {
    const auditId = crypto.randomUUID();

    await db.withTenant(SEED_TENANTS.ALPHA.id, async (tx) => {
      await tx.query(
        `INSERT INTO audit_logs (id, tenant_id, actor_id, actor_email, actor_role, action, resource, status_code)
         VALUES ($1, $2, $3, $4, 'admin', 'EVIDENCE_CHECK', '/rls-test', 200)`,
        [auditId, SEED_TENANTS.ALPHA.id, SEED_USERS.ALPHA_ADMIN.id, SEED_USERS.ALPHA_ADMIN.email]
      );
    });

    // Tenant BETA cannot see Tenant ALPHA's audit log
    const betaAuditView = await db.withTenant(SEED_TENANTS.BETA.id, (tx) =>
      tx.query('SELECT id FROM audit_logs WHERE id = $1', [auditId])
    );
    expect(betaAuditView.rows).toHaveLength(0);

    // Even Tenant ALPHA cannot tamper with (UPDATE or DELETE) its own audit log
    await expect(
      db.withTenant(SEED_TENANTS.ALPHA.id, (tx) =>
        tx.query(`UPDATE audit_logs SET action = 'TAMPERED' WHERE id = $1`, [auditId])
      )
    ).rejects.toThrow(/permission denied/i);

    await expect(
      db.withTenant(SEED_TENANTS.ALPHA.id, (tx) => tx.query(`DELETE FROM audit_logs WHERE id = $1`, [auditId]))
    ).rejects.toThrow(/permission denied/i);
  });
});
