import { z } from 'zod';

export const CurrencySchema = z.enum(['INR', 'AED', 'GBP']);
export const RoleSchema = z.enum(['admin', 'analyst', 'viewer']);
export const LoanStatusSchema = z.enum(['ACTIVE', 'DELINQUENT', 'CLOSED']);

export const OtpRequestSchema = z
  .object({
    email: z.string().email()
  })
  .strict();

export const OtpVerifySchema = z
  .object({
    email: z.string().email(),
    otp: z.string().regex(/^\d{6}$/, 'OTP must be a 6-digit numeric code'),
    accessTtlSeconds: z.number().int().min(1).max(3600).optional()
  })
  .strict();

export const RefreshRequestSchema = z
  .object({
    refreshToken: z.string().min(10)
  })
  .strict();

export const AuthSessionResponseSchema = z
  .object({
    accessToken: z.string().min(20),
    refreshToken: z.string().min(20),
    expiresInSeconds: z.number().int().positive(),
    user: z
      .object({
        id: z.string().uuid(),
        tenantId: z.string().uuid(),
        email: z.string().email(),
        fullName: z.string().min(1),
        role: RoleSchema
      })
      .strict()
  })
  .strict();

export const CreateLoanRequestSchema = z
  .object({
    borrowerName: z.string().min(2).max(120),
    borrowerEmail: z.string().email(),
    borrowerPhone: z.string().regex(/^\+?[0-9]{10,15}$/, 'Invalid phone format'),
    borrowerPan: z.string().regex(/^[A-Z0-9]{10}$/, 'Tax ID / PAN must be 10 uppercase alphanumeric chars'),
    currency: CurrencySchema,
    principalMinor: z.number().int().positive().max(1_000_000_000_00),
    annualRateBps: z.number().int().min(0).max(10_000),
    disbursedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    dueOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
  })
  .strict();

export const LoanResponseSchema = z
  .object({
    id: z.string().uuid(),
    tenantId: z.string().uuid(),
    borrowerName: z.string(),
    borrowerEmail: z.string(),
    borrowerPhone: z.string(),
    borrowerPan: z.string(),
    currency: CurrencySchema,
    principalMinor: z.number().int().positive(),
    annualRateBps: z.number().int().min(0),
    accruedInterestMinor: z.number().int().min(0),
    repaidMinor: z.number().int().min(0),
    outstandingBalanceMinor: z.number().int().min(0),
    status: LoanStatusSchema,
    disbursedOn: z.string(),
    dueOn: z.string(),
    piiMasked: z.boolean()
  })
  .strict();

export const RepaymentRequestSchema = z
  .object({
    amountMinor: z.number().int().positive(),
    effectiveDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    reference: z.string().min(3).max(64),
    txType: z.enum(['REPAYMENT', 'REVERSAL']).default('REPAYMENT')
  })
  .strict();

export const AuditLogItemSchema = z
  .object({
    id: z.string().uuid(),
    tenantId: z.string().uuid(),
    actorEmail: z.string().email(),
    actorRole: RoleSchema,
    action: z.string(),
    resource: z.string(),
    statusCode: z.number().int(),
    metadata: z.record(z.unknown()),
    createdAt: z.string()
  })
  .strict();

export const ErrorResponseSchema = z
  .object({
    error: z.string(),
    code: z.string(),
    details: z.unknown().optional()
  })
  .strict();
