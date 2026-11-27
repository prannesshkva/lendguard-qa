import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { AuthService, type AuthTokenClaims, type UserRole } from './auth/jwt.js';
import { ExportDlpGuard, serializeLoanForRole, writeAuditLog, type RawLoanRow } from './compliance/dpdp.js';
import { createDbAdapter, type DbAdapter } from './db/client.js';
import { runMigrationsAndSeed } from './db/migrate.js';
import { computeLedgerSummary, type CurrencyCode, type LedgerTransaction } from './domain/loan-engine.js';
import {
  CreateLoanRequestSchema,
  OtpRequestSchema,
  OtpVerifySchema,
  RefreshRequestSchema,
  RepaymentRequestSchema
} from './schemas/api.schemas.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

declare module 'fastify' {
  interface FastifyRequest {
    auth?: AuthTokenClaims;
  }
}

interface UserRow {
  id: string;
  tenant_id: string;
  email: string;
  full_name: string;
  role: UserRole;
}

interface TxRow {
  id: string;
  tx_type: 'DISBURSEMENT' | 'ACCRUAL' | 'REPAYMENT' | 'REVERSAL';
  amount_minor: string | number;
  currency: CurrencyCode;
  effective_date: string | Date;
  reference: string;
  created_at: string | Date;
}

interface AuditRow {
  id: string;
  tenant_id: string;
  actor_email: string;
  actor_role: UserRole;
  action: string;
  resource: string;
  status_code: number;
  metadata: Record<string, unknown>;
  created_at: string | Date;
}

function escapeCsvCell(value: string | number): string {
  const str = String(value);
  if (str.includes(',') || str.includes('"') || str.includes('\n')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export async function buildApp(options?: {
  db?: DbAdapter;
  databaseUrl?: string;
  jwtSecret?: string;
}): Promise<{ app: FastifyInstance; db: DbAdapter; authService: AuthService; dlpGuard: ExportDlpGuard }> {
  const db = options?.db ?? (await createDbAdapter(options?.databaseUrl));
  await runMigrationsAndSeed(db);

  const authService = new AuthService({ secret: options?.jwtSecret });
  const dlpGuard = new ExportDlpGuard(3, 60_000);
  const app = Fastify({ logger: false });
  const uiHtml = readFileSync(resolve(__dirname, './ui/index.html'), 'utf-8');

  async function requireAuth(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const authHeader = request.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      await reply.code(401).send({ error: 'Missing bearer token', code: 'AUTH_MISSING_TOKEN' });
      return;
    }
    const token = authHeader.slice('Bearer '.length).trim();
    try {
      request.auth = authService.verifyAccessToken(token);
    } catch (err) {
      await reply.code(401).send({
        error: err instanceof Error ? err.message : 'Invalid or expired token',
        code: 'AUTH_INVALID_TOKEN'
      });
    }
  }

  function requireRoles(allowed: readonly UserRole[]) {
    return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
      if (!request.auth) return;
      if (!allowed.includes(request.auth.role)) {
        const claims = request.auth;
        await db.withTenant(claims.tenantId, async (tx) => {
          await writeAuditLog(tx, {
            tenantId: claims.tenantId,
            actorId: claims.sub,
            actorEmail: claims.email,
            actorRole: claims.role,
            action: 'RBAC_ACCESS_DENIED',
            resource: `${request.method} ${request.url}`,
            statusCode: 403,
            metadata: { requiredRoles: allowed }
          });
        });
        await reply.code(403).send({
          error: `Role '${claims.role}' is not authorized for this resource`,
          code: 'RBAC_FORBIDDEN'
        });
      }
    };
  }

  // UI & Health
  app.get('/', async (_req, reply) => {
    return reply.type('text/html; charset=utf-8').send(uiHtml);
  });

  app.get('/health', async () => ({ status: 'ok', dbMode: db.mode }));

  // Test-only helper to keep DLP quota tests deterministic across specs
  if (process.env.NODE_ENV === 'test') {
    app.post('/api/test/reset-dlp', async () => {
      dlpGuard.reset();
      return { reset: true };
    });
  }

  // AUTH ROUTES
  app.post('/api/auth/otp/request', async (request, reply) => {
    const parsed = OtpRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid email payload', code: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    }
    const email = parsed.data.email.toLowerCase();
    const userRes = await db.query<UserRow>('SELECT id, tenant_id, email, full_name, role FROM users WHERE LOWER(email) = $1', [email]);
    const user = userRes.rows[0];
    if (!user) {
      return reply.code(404).send({ error: 'Account not found', code: 'USER_NOT_FOUND' });
    }

    const code = authService.issueOtp(email);
    return reply.code(200).send({
      sent: true,
      ...(process.env.NODE_ENV === 'test' ? { debugOtp: code } : {})
    });
  });

  app.post('/api/auth/otp/verify', async (request, reply) => {
    const parsed = OtpVerifySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid OTP payload', code: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    }
    const email = parsed.data.email.toLowerCase();
    const check = authService.verifyOtp(email, parsed.data.otp);
    if (!check.ok) {
      return reply.code(401).send({ error: check.reason, code: 'AUTH_OTP_FAILED' });
    }

    const userRes = await db.query<UserRow>('SELECT id, tenant_id, email, full_name, role FROM users WHERE LOWER(email) = $1', [email]);
    const user = userRes.rows[0];
    if (!user) {
      return reply.code(404).send({ error: 'Account not found', code: 'USER_NOT_FOUND' });
    }

    const ttlOverride = process.env.NODE_ENV === 'test' && parsed.data.accessTtlSeconds
      ? { accessTtlSeconds: parsed.data.accessTtlSeconds }
      : undefined;

    const tokens = authService.issueTokenPair(
      { id: user.id, tenantId: user.tenant_id, email: user.email, role: user.role },
      ttlOverride
    );

    await db.withTenant(user.tenant_id, async (tx) => {
      await writeAuditLog(tx, {
        tenantId: user.tenant_id,
        actorId: user.id,
        actorEmail: user.email,
        actorRole: user.role,
        action: 'AUTH_LOGIN_OTP',
        resource: '/api/auth/otp/verify',
        statusCode: 200
      });
    });

    return reply.code(200).send({
      ...tokens,
      user: {
        id: user.id,
        tenantId: user.tenant_id,
        email: user.email,
        fullName: user.full_name,
        role: user.role
      }
    });
  });

  app.post('/api/auth/refresh', async (request, reply) => {
    const parsed = RefreshRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid refresh payload', code: 'VALIDATION_ERROR' });
    }
    try {
      const rotated = authService.rotateRefreshToken(parsed.data.refreshToken);
      const userRes = await db.query<UserRow>('SELECT id, tenant_id, email, full_name, role FROM users WHERE id = $1', [rotated.claims.sub]);
      const user = userRes.rows[0];
      if (!user) {
        return reply.code(401).send({ error: 'User no longer active', code: 'AUTH_USER_INACTIVE' });
      }
      return reply.code(200).send({
        accessToken: rotated.accessToken,
        refreshToken: rotated.refreshToken,
        expiresInSeconds: rotated.expiresInSeconds,
        user: {
          id: user.id,
          tenantId: user.tenant_id,
          email: user.email,
          fullName: user.full_name,
          role: user.role
        }
      });
    } catch (err) {
      return reply.code(401).send({
        error: err instanceof Error ? err.message : 'Refresh failed',
        code: 'AUTH_REFRESH_FAILED'
      });
    }
  });

  app.post('/api/auth/logout', { preHandler: [requireAuth] }, async (request, reply) => {
    const claims = request.auth!;
    const accessToken = request.headers.authorization?.slice('Bearer '.length).trim();
    const body = (request.body ?? {}) as { refreshToken?: string };
    authService.revokeSession(accessToken, body.refreshToken);

    await db.withTenant(claims.tenantId, async (tx) => {
      await writeAuditLog(tx, {
        tenantId: claims.tenantId,
        actorId: claims.sub,
        actorEmail: claims.email,
        actorRole: claims.role,
        action: 'AUTH_LOGOUT',
        resource: '/api/auth/logout',
        statusCode: 200
      });
    });
    return reply.code(200).send({ loggedOut: true });
  });

  app.get('/api/auth/me', { preHandler: [requireAuth] }, async (request, reply) => {
    const claims = request.auth!;
    const userRes = await db.query<UserRow>('SELECT id, tenant_id, email, full_name, role FROM users WHERE id = $1', [claims.sub]);
    const user = userRes.rows[0];
    if (!user) return reply.code(404).send({ error: 'User not found', code: 'USER_NOT_FOUND' });
    return reply.code(200).send({
      user: {
        id: user.id,
        tenantId: user.tenant_id,
        email: user.email,
        fullName: user.full_name,
        role: user.role
      }
    });
  });

  // LOAN ROUTES (RLS-SCOPED)
  app.get('/api/loans', { preHandler: [requireAuth] }, async (request, reply) => {
    const claims = request.auth!;
    const rows = await db.withTenant(claims.tenantId, async (tx) => {
      // Deliberately no WHERE tenant_id clause: PostgreSQL RLS guarantees tenant isolation!
      const res = await tx.query<RawLoanRow>('SELECT * FROM loans ORDER BY created_at DESC, id ASC');
      return res.rows;
    });
    return reply.code(200).send({
      loans: rows.map((r) => serializeLoanForRole(r, claims.role))
    });
  });

  app.get('/api/loans/export.csv', { preHandler: [requireAuth] }, async (request, reply) => {
    const claims = request.auth!;
    const query = request.query as { limit?: string };
    const requestedLimit = query.limit ? Number(query.limit) : claims.role === 'analyst' ? 2 : 50;
    if (!Number.isInteger(requestedLimit) || requestedLimit <= 0) {
      return reply.code(400).send({ error: 'Invalid export limit parameter', code: 'VALIDATION_ERROR' });
    }

    const dlpCheck = dlpGuard.checkAndConsume(claims.sub, claims.role, requestedLimit);
    if (!dlpCheck.ok) {
      await db.withTenant(claims.tenantId, async (tx) => {
        await writeAuditLog(tx, {
          tenantId: claims.tenantId,
          actorId: claims.sub,
          actorEmail: claims.email,
          actorRole: claims.role,
          action: 'DLP_EXPORT_BLOCKED',
          resource: '/api/loans/export.csv',
          statusCode: dlpCheck.statusCode,
          metadata: { requestedLimit, reason: dlpCheck.code }
        });
      });
      return reply.code(dlpCheck.statusCode).send({ error: dlpCheck.message, code: dlpCheck.code });
    }

    const serialized = await db.withTenant(claims.tenantId, async (tx) => {
      const res = await tx.query<RawLoanRow>(
        'SELECT * FROM loans ORDER BY created_at DESC, id ASC LIMIT $1',
        [dlpCheck.effectiveLimit]
      );
      const loans = res.rows.map((r) => serializeLoanForRole(r, claims.role));
      await writeAuditLog(tx, {
        tenantId: claims.tenantId,
        actorId: claims.sub,
        actorEmail: claims.email,
        actorRole: claims.role,
        action: 'LOANS_EXPORT_CSV',
        resource: '/api/loans/export.csv',
        statusCode: 200,
        metadata: { rowCount: loans.length, piiMasked: claims.role !== 'admin' }
      });
      return loans;
    });

    const header = 'id,borrower_name,borrower_email,borrower_pan,currency,principal_minor,outstanding_minor,status';
    const lines = serialized.map((l) =>
      [
        l.id,
        l.borrowerName,
        l.borrowerEmail,
        l.borrowerPan,
        l.currency,
        l.principalMinor,
        l.outstandingBalanceMinor,
        l.status
      ]
        .map(escapeCsvCell)
        .join(',')
    );

    return reply
      .code(200)
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', 'attachment; filename="loans-export.csv"')
      .send([header, ...lines].join('\n'));
  });

  app.get('/api/loans/:id', { preHandler: [requireAuth] }, async (request, reply) => {
    const claims = request.auth!;
    const { id } = request.params as { id: string };
    const row = await db.withTenant(claims.tenantId, async (tx) => {
      const res = await tx.query<RawLoanRow>('SELECT * FROM loans WHERE id = $1', [id]);
      return res.rows[0] ?? null;
    });
    if (!row) {
      return reply.code(404).send({ error: 'Loan not found', code: 'LOAN_NOT_FOUND' });
    }
    return reply.code(200).send({ loan: serializeLoanForRole(row, claims.role) });
  });

  app.post('/api/loans', { preHandler: [requireAuth, requireRoles(['admin', 'analyst'])] }, async (request, reply) => {
    const claims = request.auth!;
    const parsed = CreateLoanRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid loan payload', code: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    }
    const d = parsed.data;
    if (d.dueOn <= d.disbursedOn) {
      return reply.code(422).send({ error: 'dueOn must be after disbursedOn', code: 'INVALID_LOAN_DATES' });
    }

    const loanId = crypto.randomUUID();
    const created = await db.withTenant(claims.tenantId, async (tx) => {
      const res = await tx.query<RawLoanRow>(
        `INSERT INTO loans (
           id, tenant_id, borrower_name, borrower_email, borrower_phone, borrower_pan,
           currency, principal_minor, annual_rate_bps, accrued_interest_minor, repaid_minor,
           status, disbursed_on, due_on
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,0,0,'ACTIVE',$10,$11)
         RETURNING *`,
        [
          loanId,
          claims.tenantId,
          d.borrowerName,
          d.borrowerEmail,
          d.borrowerPhone,
          d.borrowerPan,
          d.currency,
          d.principalMinor,
          d.annualRateBps,
          d.disbursedOn,
          d.dueOn
        ]
      );

      await tx.query(
        `INSERT INTO loan_transactions (
           id, tenant_id, loan_id, tx_type, amount_minor, currency, effective_date, reference
         ) VALUES ($1, $2, $3, 'DISBURSEMENT', $4, $5, $6, $7)`,
        [crypto.randomUUID(), claims.tenantId, loanId, d.principalMinor, d.currency, d.disbursedOn, `DISB-${loanId.slice(0, 8)}`]
      );

      await writeAuditLog(tx, {
        tenantId: claims.tenantId,
        actorId: claims.sub,
        actorEmail: claims.email,
        actorRole: claims.role,
        action: 'LOAN_CREATED',
        resource: `/api/loans/${loanId}`,
        statusCode: 201,
        metadata: { currency: d.currency, principalMinor: d.principalMinor }
      });

      return res.rows[0]!;
    });

    return reply.code(201).send({ loan: serializeLoanForRole(created, claims.role) });
  });

  app.post(
    '/api/loans/:id/transactions',
    { preHandler: [requireAuth, requireRoles(['admin', 'analyst'])] },
    async (request, reply) => {
      const claims = request.auth!;
      const { id } = request.params as { id: string };
      const parsed = RepaymentRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Invalid transaction payload', code: 'VALIDATION_ERROR', details: parsed.error.flatten() });
      }
      const input = parsed.data;

      try {
        const result = await db.withTenant(claims.tenantId, async (tx) => {
          const loanRes = await tx.query<RawLoanRow>('SELECT * FROM loans WHERE id = $1', [id]);
          const loan = loanRes.rows[0];
          if (!loan) return null;

          const existingTxRes = await tx.query<TxRow>(
            'SELECT * FROM loan_transactions WHERE loan_id = $1 ORDER BY created_at ASC, id ASC',
            [id]
          );

          const ledgerInputs: LedgerTransaction[] = existingTxRes.rows.map((t) => ({
            txType: t.tx_type,
            amountMinor: Number(t.amount_minor),
            currency: t.currency,
            effectiveDate: String(t.effective_date).slice(0, 10),
            reference: t.reference
          }));

          // Include any pre-seeded accrued interest as an accrual line if not already represented
          const accruedInTx = ledgerInputs
            .filter((t) => t.txType === 'ACCRUAL')
            .reduce((acc, t) => acc + t.amountMinor, 0);
          if (Number(loan.accrued_interest_minor) > accruedInTx) {
            ledgerInputs.push({
              txType: 'ACCRUAL',
              amountMinor: Number(loan.accrued_interest_minor) - accruedInTx,
              currency: loan.currency,
              effectiveDate: input.effectiveDate,
              reference: 'SEED-ACCRUAL'
            });
          }

          ledgerInputs.push({
            txType: input.txType,
            amountMinor: input.amountMinor,
            currency: loan.currency,
            effectiveDate: input.effectiveDate,
            reference: input.reference
          });

          const ledger = computeLedgerSummary(loan.currency, ledgerInputs);

          await tx.query(
            `INSERT INTO loan_transactions (
               id, tenant_id, loan_id, tx_type, amount_minor, currency, effective_date, reference
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              crypto.randomUUID(),
              claims.tenantId,
              id,
              input.txType,
              input.amountMinor,
              loan.currency,
              input.effectiveDate,
              input.reference
            ]
          );

          const updatedRes = await tx.query<RawLoanRow>(
            'UPDATE loans SET repaid_minor = $1, status = $2 WHERE id = $3 RETURNING *',
            [ledger.repaidMinor, ledger.status, id]
          );

          await writeAuditLog(tx, {
            tenantId: claims.tenantId,
            actorId: claims.sub,
            actorEmail: claims.email,
            actorRole: claims.role,
            action: `LOAN_${input.txType}`,
            resource: `/api/loans/${id}/transactions`,
            statusCode: 201,
            metadata: { amountMinor: input.amountMinor, reference: input.reference }
          });

          return { loan: serializeLoanForRole(updatedRes.rows[0]!, claims.role), ledger };
        });

        if (!result) {
          return reply.code(404).send({ error: 'Loan not found', code: 'LOAN_NOT_FOUND' });
        }
        return reply.code(201).send(result);
      } catch (err) {
        if (err instanceof RangeError) {
          return reply.code(422).send({ error: err.message, code: 'LEDGER_INVARIANT_VIOLATION' });
        }
        throw err;
      }
    }
  );

  // AUDIT LOGS (ADMIN ONLY + TENANT RLS)
  app.get('/api/audit-logs', { preHandler: [requireAuth, requireRoles(['admin'])] }, async (request, reply) => {
    const claims = request.auth!;
    const rows = await db.withTenant(claims.tenantId, async (tx) => {
      const res = await tx.query<AuditRow>('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 100');
      return res.rows;
    });
    return reply.code(200).send({
      auditLogs: rows.map((r) => ({
        id: r.id,
        tenantId: r.tenant_id,
        actorEmail: r.actor_email,
        actorRole: r.actor_role,
        action: r.action,
        resource: r.resource,
        statusCode: Number(r.status_code),
        metadata: r.metadata ?? {},
        createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at)
      }))
    });
  });

  app.addHook('onClose', async () => {
    if (!options?.db) {
      await db.close();
    }
  });

  return { app, db, authService, dlpGuard };
}
