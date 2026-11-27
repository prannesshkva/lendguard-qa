import { SEED_LOANS, SEED_USERS } from '../../src/db/migrate.js';
import { buildLoanPayload } from '../factories/test-data.factory.js';
import { expect, test } from './fixtures/auth.fixture.js';
import { DashboardPage } from './pages/dashboard.page.js';

test.describe('Tenant Isolation, DPDP PII Masking, DLP Export Limits & Audit Evidence', () => {
  test.beforeEach(async ({ request }) => {
    await request.post('/api/test/reset-dlp');
  });

  test('proves zero cross-tenant leakage across API list, ID lookup, CSV export, and UI', async ({
    apiLogin,
    request,
    adminPage,
    tenantBPage
  }) => {
    const alpha = await apiLogin(SEED_USERS.ALPHA_ADMIN.email);
    const beta = await apiLogin(SEED_USERS.BETA_ADMIN.email);

    // Create a brand-new confidential loan under Tenant Alpha
    const secretAlphaLoan = buildLoanPayload({
      borrowerName: 'Confidential Alpha Deal',
      borrowerEmail: 'secret@alphadeal.in',
      borrowerPan: 'ALPHX9999Z'
    });
    const createRes = await request.post('/api/loans', {
      headers: { Authorization: `Bearer ${alpha.accessToken}` },
      data: secretAlphaLoan
    });
    expect(createRes.status()).toBe(201);
    const { loan: created } = (await createRes.json()) as { loan: { id: string } };

    // Tenant Beta direct ID access (IDOR / BOLA check) must return 404 (no existence leak)
    const idorRes = await request.get(`/api/loans/${created.id}`, {
      headers: { Authorization: `Bearer ${beta.accessToken}` }
    });
    expect(idorRes.status()).toBe(404);

    // Tenant Beta CSV export must contain ZERO Alpha records or PII
    const betaCsvRes = await request.get('/api/loans/export.csv?limit=50', {
      headers: { Authorization: `Bearer ${beta.accessToken}` }
    });
    expect(betaCsvRes.status()).toBe(200);
    const betaCsv = await betaCsvRes.text();
    expect(betaCsv).toContain(SEED_LOANS.BETA_SECRET_LOAN.borrowerName);
    expect(betaCsv).not.toContain(secretAlphaLoan.borrowerName);
    expect(betaCsv).not.toContain(secretAlphaLoan.borrowerPan);
    expect(betaCsv).not.toContain(SEED_LOANS.ALPHA_LOAN_1.borrowerName);

    // UI verification: Tenant Alpha sees Alpha loans, Tenant Beta sees only Beta loans
    const alphaDash = new DashboardPage(adminPage);
    const betaDash = new DashboardPage(tenantBPage);
    await adminPage.getByRole('button', { name: 'Reload Portfolio' }).click();
    await expect(alphaDash.loanRowByBorrower(secretAlphaLoan.borrowerName)).toBeVisible();
    await expect(alphaDash.loanRowByBorrower(SEED_LOANS.BETA_SECRET_LOAN.borrowerName)).toHaveCount(0);
    await expect(betaDash.loanRowByBorrower(SEED_LOANS.BETA_SECRET_LOAN.borrowerName)).toBeVisible();
    await expect(betaDash.loanRowByBorrower(secretAlphaLoan.borrowerName)).toHaveCount(0);
  });

  test('enforces DPDP PII masking for analyst/viewer in UI, JSON API, and CSV export', async ({
    apiLogin,
    request,
    adminPage,
    analystPage,
    viewerPage
  }) => {
    const adminDash = new DashboardPage(adminPage);
    const analystDash = new DashboardPage(analystPage);
    const viewerDash = new DashboardPage(viewerPage);

    const borrower = SEED_LOANS.ALPHA_LOAN_1.borrowerName;

    // Admin sees raw PII
    const adminRow = adminDash.loanRowByBorrower(borrower);
    await expect(adminRow.getByTestId('loan-email')).toHaveText('cfo@apexlogistics.in');
    await expect(adminRow.getByTestId('loan-pan')).toHaveText('ABCDE1234F');

    // Analyst & Viewer see masked PII (DPDP least-data exposure)
    for (const dash of [analystDash, viewerDash]) {
      const row = dash.loanRowByBorrower(borrower);
      await expect(row.getByTestId('loan-email')).toHaveText('cf***@apexlogistics.in');
      await expect(row.getByTestId('loan-pan')).toHaveText('ABXXXX234F');
    }

    // Viewer must not even see loan origination/repayment forms
    await expect(viewerDash.createLoanForm).toBeHidden();

    // Analyst CSV export must also preserve PII masking
    const analyst = await apiLogin(SEED_USERS.ALPHA_ANALYST.email);
    const csvRes = await request.get('/api/loans/export.csv?limit=2', {
      headers: { Authorization: `Bearer ${analyst.accessToken}` }
    });
    expect(csvRes.status()).toBe(200);
    const csv = await csvRes.text();
    expect(csv).not.toContain('cfo@apexlogistics.in');
    expect(csv).not.toContain('ABCDE1234F');
    expect(csv).toContain('XXXX');
  });

  test('enforces DLP export row-caps, export rate limits, and records immutable audit evidence', async ({
    apiLogin,
    request
  }) => {
    const analyst = await apiLogin(SEED_USERS.ALPHA_ANALYST.email);
    const admin = await apiLogin(SEED_USERS.ALPHA_ADMIN.email);

    // 1. Row-cap violation: analyst max is 2 rows; requesting 10 returns 403 DLP_ROW_LIMIT_EXCEEDED
    const overCapRes = await request.get('/api/loans/export.csv?limit=10', {
      headers: { Authorization: `Bearer ${analyst.accessToken}` }
    });
    expect(overCapRes.status()).toBe(403);
    expect((await overCapRes.json()).code).toBe('DLP_ROW_LIMIT_EXCEEDED');

    // 2. Rate-limit enforcement: 3 allowed exports succeed, 4th within 60s returns 429
    for (let i = 0; i < 3; i++) {
      const okRes = await request.get('/api/loans/export.csv?limit=2', {
        headers: { Authorization: `Bearer ${analyst.accessToken}` }
      });
      expect(okRes.status(), `Export #${i + 1} should succeed`).toBe(200);
    }
    const throttledRes = await request.get('/api/loans/export.csv?limit=2', {
      headers: { Authorization: `Bearer ${analyst.accessToken}` }
    });
    expect(throttledRes.status()).toBe(429);
    expect((await throttledRes.json()).code).toBe('DLP_RATE_LIMIT_EXCEEDED');

    // 3. Audit trail verification (ISO 27001 / SOC 2 / SEBI CSCRF evidence)
    const auditRes = await request.get('/api/audit-logs', {
      headers: { Authorization: `Bearer ${admin.accessToken}` }
    });
    expect(auditRes.status()).toBe(200);
    const { auditLogs } = (await auditRes.json()) as {
      auditLogs: Array<{ tenantId: string; actorEmail: string; action: string; statusCode: number }>;
    };

    expect(auditLogs.every((e) => e.tenantId === admin.user.tenantId)).toBe(true);
    expect(auditLogs.some((e) => e.action === 'LOANS_EXPORT_CSV' && e.statusCode === 200)).toBe(true);
    expect(auditLogs.some((e) => e.action === 'DLP_EXPORT_BLOCKED' && e.statusCode === 403)).toBe(true);
    expect(auditLogs.some((e) => e.action === 'DLP_EXPORT_BLOCKED' && e.statusCode === 429)).toBe(true);
  });
});
