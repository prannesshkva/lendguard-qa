import crypto from 'node:crypto';
import type { UserRole } from '../auth/jwt.js';
import type { TxClient } from '../db/client.js';

export interface RawLoanRow {
  id: string;
  tenant_id: string;
  borrower_name: string;
  borrower_email: string;
  borrower_phone: string;
  borrower_pan: string;
  currency: 'INR' | 'AED' | 'GBP';
  principal_minor: string | number;
  annual_rate_bps: number;
  accrued_interest_minor: string | number;
  repaid_minor: string | number;
  status: 'ACTIVE' | 'DELINQUENT' | 'CLOSED';
  disbursed_on: string | Date;
  due_on: string | Date;
}

export function maskEmail(email: string): string {
  const [local, domain] = email.split('@');
  if (!local || !domain) return '***';
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}***@${domain}`;
}

export function maskPhone(phone: string): string {
  if (phone.length <= 4) return '****';
  return `${'*'.repeat(phone.length - 4)}${phone.slice(-4)}`;
}

export function maskPan(pan: string): string {
  if (pan.length !== 10) return '**********';
  return `${pan.slice(0, 2)}XXXX${pan.slice(-4)}`;
}

export function toIsoDateString(val: string | Date): string {
  if (val instanceof Date) return val.toISOString().slice(0, 10);
  return String(val).slice(0, 10);
}

/**
 * Applies DPDP / SEBI CSCRF PII masking rules:
 * Only `admin` receives unmasked borrower PII; `analyst` and `viewer` receive masked fields.
 */
export function serializeLoanForRole(row: RawLoanRow, role: UserRole) {
  const principalMinor = Number(row.principal_minor);
  const accruedInterestMinor = Number(row.accrued_interest_minor);
  const repaidMinor = Number(row.repaid_minor);
  const outstandingBalanceMinor = Math.max(0, principalMinor + accruedInterestMinor - repaidMinor);
  const shouldMask = role !== 'admin';

  return {
    id: row.id,
    tenantId: row.tenant_id,
    borrowerName: row.borrower_name,
    borrowerEmail: shouldMask ? maskEmail(row.borrower_email) : row.borrower_email,
    borrowerPhone: shouldMask ? maskPhone(row.borrower_phone) : row.borrower_phone,
    borrowerPan: shouldMask ? maskPan(row.borrower_pan) : row.borrower_pan,
    currency: row.currency,
    principalMinor,
    annualRateBps: Number(row.annual_rate_bps),
    accruedInterestMinor,
    repaidMinor,
    outstandingBalanceMinor,
    status: row.status,
    disbursedOn: toIsoDateString(row.disbursed_on),
    dueOn: toIsoDateString(row.due_on),
    piiMasked: shouldMask
  };
}

/**
 * Simple in-memory DLP rate limiter for CSV exports (per user per rolling window).
 */
export class ExportDlpGuard {
  private readonly exportsByUser = new Map<string, number[]>();
  private readonly maxExportsPerWindow: number;
  private readonly windowMs: number;
  private readonly maxRowsPerExport: Record<UserRole, number> = {
    viewer: 0,
    analyst: 2,
    admin: 100
  };

  constructor(maxExportsPerWindow = 3, windowMs = 60_000) {
    this.maxExportsPerWindow = maxExportsPerWindow;
    this.windowMs = windowMs;
  }

  checkAndConsume(userId: string, role: UserRole, requestedLimit: number): { ok: true; effectiveLimit: number } | { ok: false; statusCode: 403 | 429; code: string; message: string } {
    const roleCap = this.maxRowsPerExport[role];
    if (roleCap === 0) {
      return {
        ok: false,
        statusCode: 403,
        code: 'DLP_EXPORT_FORBIDDEN',
        message: 'Role is not permitted to export borrower data'
      };
    }

    if (requestedLimit > roleCap) {
      return {
        ok: false,
        statusCode: 403,
        code: 'DLP_ROW_LIMIT_EXCEEDED',
        message: `Requested export limit (${requestedLimit}) exceeds role maximum (${roleCap})`
      };
    }

    const now = Date.now();
    const recent = (this.exportsByUser.get(userId) ?? []).filter((ts) => now - ts < this.windowMs);
    if (recent.length >= this.maxExportsPerWindow) {
      return {
        ok: false,
        statusCode: 429,
        code: 'DLP_RATE_LIMIT_EXCEEDED',
        message: `Export quota exceeded (max ${this.maxExportsPerWindow} exports per minute)`
      };
    }

    recent.push(now);
    this.exportsByUser.set(userId, recent);
    return { ok: true, effectiveLimit: Math.min(requestedLimit, roleCap) };
  }

  reset(): void {
    this.exportsByUser.clear();
  }
}

export async function writeAuditLog(
  tx: TxClient,
  entry: {
    tenantId: string;
    actorId: string | null;
    actorEmail: string;
    actorRole: UserRole;
    action: string;
    resource: string;
    statusCode: number;
    metadata?: Record<string, unknown>;
  }
): Promise<void> {
  await tx.query(
    `INSERT INTO audit_logs (
       id, tenant_id, actor_id, actor_email, actor_role, action, resource, status_code, metadata
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
    [
      crypto.randomUUID(),
      entry.tenantId,
      entry.actorId,
      entry.actorEmail,
      entry.actorRole,
      entry.action,
      entry.resource,
      entry.statusCode,
      JSON.stringify(entry.metadata ?? {})
    ]
  );
}
