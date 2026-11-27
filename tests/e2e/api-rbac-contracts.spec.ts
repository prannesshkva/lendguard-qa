import { z } from 'zod';
import { SEED_USERS } from '../../src/db/migrate.js';
import {
  AuditLogItemSchema,
  AuthSessionResponseSchema,
  ErrorResponseSchema,
  LoanResponseSchema
} from '../../src/schemas/api.schemas.js';
import { buildLoanPayload } from '../factories/test-data.factory.js';
import { expect, test } from './fixtures/auth.fixture.js';

test.describe('API Contracts (Zod Schema Validation), Auth & RBAC Matrix', () => {
  test.beforeEach(async ({ request }) => {
    await request.post('/api/test/reset-dlp');
  });

  test('validates strict Zod response contracts across auth, loans, and audit logs', async ({ apiLogin, request }) => {
    const adminSession = await apiLogin(SEED_USERS.ALPHA_ADMIN.email);
    expect(() => AuthSessionResponseSchema.parse(adminSession)).not.toThrow();

    const loansRes = await request.get('/api/loans', {
      headers: { Authorization: `Bearer ${adminSession.accessToken}` }
    });
    expect(loansRes.status()).toBe(200);
    const loansBody = await loansRes.json();
    expect(() => z.object({ loans: z.array(LoanResponseSchema) }).strict().parse(loansBody)).not.toThrow();

    const auditRes = await request.get('/api/audit-logs', {
      headers: { Authorization: `Bearer ${adminSession.accessToken}` }
    });
    expect(auditRes.status()).toBe(200);
    const auditBody = await auditRes.json();
    expect(() => z.object({ auditLogs: z.array(AuditLogItemSchema) }).strict().parse(auditBody)).not.toThrow();
  });

  test('enforces full Role x Endpoint RBAC permission matrix (401 vs 403 vs 2xx)', async ({ apiLogin, request }) => {
    const admin = await apiLogin(SEED_USERS.ALPHA_ADMIN.email);
    const analyst = await apiLogin(SEED_USERS.ALPHA_ANALYST.email);
    const viewer = await apiLogin(SEED_USERS.ALPHA_VIEWER.email);

    const matrix: Array<{
      label: string;
      token: string | null;
      method: 'GET' | 'POST';
      path: string;
      body?: Record<string, unknown>;
      expectedStatus: number;
    }> = [
      // Unauthenticated -> 401
      { label: 'anon GET /api/loans', token: null, method: 'GET', path: '/api/loans', expectedStatus: 401 },
      { label: 'anon GET /api/audit-logs', token: null, method: 'GET', path: '/api/audit-logs', expectedStatus: 401 },
      // Viewer -> read loans only; blocked from writes, exports, and audit logs
      { label: 'viewer GET /api/loans', token: viewer.accessToken, method: 'GET', path: '/api/loans', expectedStatus: 200 },
      {
        label: 'viewer POST /api/loans',
        token: viewer.accessToken,
        method: 'POST',
        path: '/api/loans',
        body: buildLoanPayload() as unknown as Record<string, unknown>,
        expectedStatus: 403
      },
      {
        label: 'viewer GET /api/loans/export.csv',
        token: viewer.accessToken,
        method: 'GET',
        path: '/api/loans/export.csv?limit=1',
        expectedStatus: 403
      },
      { label: 'viewer GET /api/audit-logs', token: viewer.accessToken, method: 'GET', path: '/api/audit-logs', expectedStatus: 403 },
      // Analyst -> read/write loans & limited CSV export; blocked from audit logs
      {
        label: 'analyst POST /api/loans',
        token: analyst.accessToken,
        method: 'POST',
        path: '/api/loans',
        body: buildLoanPayload() as unknown as Record<string, unknown>,
        expectedStatus: 201
      },
      {
        label: 'analyst GET /api/loans/export.csv?limit=2',
        token: analyst.accessToken,
        method: 'GET',
        path: '/api/loans/export.csv?limit=2',
        expectedStatus: 200
      },
      { label: 'analyst GET /api/audit-logs', token: analyst.accessToken, method: 'GET', path: '/api/audit-logs', expectedStatus: 403 },
      // Admin -> full tenant access including audit logs
      { label: 'admin GET /api/audit-logs', token: admin.accessToken, method: 'GET', path: '/api/audit-logs', expectedStatus: 200 }
    ];

    for (const tc of matrix) {
      const headers = tc.token ? { Authorization: `Bearer ${tc.token}` } : undefined;
      const res =
        tc.method === 'GET'
          ? await request.get(tc.path, { headers })
          : await request.post(tc.path, { headers, data: tc.body });
      expect(res.status(), `RBAC mismatch on [${tc.label}]`).toBe(tc.expectedStatus);
      if (tc.expectedStatus >= 400) {
        const errBody = await res.json();
        expect(() => ErrorResponseSchema.parse(errBody)).not.toThrow();
      }
    }
  });

  test('rejects tampered JWT signatures, malformed payloads, and invalid loan date ranges', async ({
    apiLogin,
    request
  }) => {
    const admin = await apiLogin(SEED_USERS.ALPHA_ADMIN.email);

    // 1. Tampered JWT payload (altering signature segment)
    const parts = admin.accessToken.split('.');
    const tampered = `${parts[0]}.${parts[1]}.tamperedSignatureXYZ`;
    const tamperedRes = await request.get('/api/loans', {
      headers: { Authorization: `Bearer ${tampered}` }
    });
    expect(tamperedRes.status()).toBe(401);

    // 2. Malformed PAN / negative principal -> 400 Zod validation error
    const invalidPayloadRes = await request.post('/api/loans', {
      headers: { Authorization: `Bearer ${admin.accessToken}` },
      data: buildLoanPayload({ borrowerPan: 'bad-pan', principalMinor: -500 })
    });
    expect(invalidPayloadRes.status()).toBe(400);
    const err400 = await invalidPayloadRes.json();
    expect(ErrorResponseSchema.parse(err400).code).toBe('VALIDATION_ERROR');

    // 3. Inverted dates (dueOn <= disbursedOn) -> 422 domain error
    const badDatesRes = await request.post('/api/loans', {
      headers: { Authorization: `Bearer ${admin.accessToken}` },
      data: buildLoanPayload({ disbursedOn: '2026-09-01', dueOn: '2026-03-01' })
    });
    expect(badDatesRes.status()).toBe(422);
    const err422 = await badDatesRes.json();
    expect(ErrorResponseSchema.parse(err422).code).toBe('INVALID_LOAN_DATES');
  });
});
