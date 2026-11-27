-- LendGuard QA: Multi-tenant Lending Schema with PostgreSQL Row-Level Security (RLS)
-- Designed to work identically on PostgreSQL 16 (CI/Docker) and PGlite (local WASM Postgres).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
    CREATE ROLE app_user NOLOGIN NOBYPASSRLS;
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS tenants (
  id UUID PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  region TEXT NOT NULL CHECK (region IN ('IN', 'GCC', 'UK')),
  default_currency TEXT NOT NULL CHECK (default_currency IN ('INR', 'AED', 'GBP')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  email TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'analyst', 'viewer')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS loans (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  borrower_name TEXT NOT NULL,
  borrower_email TEXT NOT NULL,
  borrower_phone TEXT NOT NULL,
  borrower_pan TEXT NOT NULL,
  currency TEXT NOT NULL CHECK (currency IN ('INR', 'AED', 'GBP')),
  principal_minor BIGINT NOT NULL CHECK (principal_minor > 0),
  annual_rate_bps INTEGER NOT NULL CHECK (annual_rate_bps >= 0 AND annual_rate_bps <= 10000),
  accrued_interest_minor BIGINT NOT NULL DEFAULT 0 CHECK (accrued_interest_minor >= 0),
  repaid_minor BIGINT NOT NULL DEFAULT 0 CHECK (repaid_minor >= 0),
  status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'DELINQUENT', 'CLOSED')) DEFAULT 'ACTIVE',
  disbursed_on DATE NOT NULL,
  due_on DATE NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS loan_transactions (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  loan_id UUID NOT NULL REFERENCES loans(id) ON DELETE CASCADE,
  tx_type TEXT NOT NULL CHECK (tx_type IN ('DISBURSEMENT', 'ACCRUAL', 'REPAYMENT', 'REVERSAL')),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL CHECK (currency IN ('INR', 'AED', 'GBP')),
  effective_date DATE NOT NULL,
  reference TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  actor_id UUID,
  actor_email TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  resource TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_loans_tenant ON loans (tenant_id);
CREATE INDEX IF NOT EXISTS idx_loan_tx_tenant_loan ON loan_transactions (tenant_id, loan_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_tenant_time ON audit_logs (tenant_id, created_at DESC);

-- Enable and FORCE Row-Level Security (fail-closed: unset tenant context returns 0 rows & rejects writes)
ALTER TABLE loans ENABLE ROW LEVEL SECURITY;
ALTER TABLE loans FORCE ROW LEVEL SECURITY;

ALTER TABLE loan_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE loan_transactions FORCE ROW LEVEL SECURITY;

ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS loans_tenant_isolation ON loans;
CREATE POLICY loans_tenant_isolation ON loans
  FOR ALL
  TO app_user
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

DROP POLICY IF EXISTS loan_tx_tenant_isolation ON loan_transactions;
CREATE POLICY loan_tx_tenant_isolation ON loan_transactions
  FOR ALL
  TO app_user
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

DROP POLICY IF EXISTS audit_logs_tenant_isolation ON audit_logs;
CREATE POLICY audit_logs_tenant_isolation ON audit_logs
  FOR ALL
  TO app_user
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

-- Least-privilege grants for app_user: audit_logs is append-only (no UPDATE or DELETE)
GRANT USAGE ON SCHEMA public TO app_user;
GRANT SELECT ON tenants, users TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON loans, loan_transactions TO app_user;
GRANT SELECT, INSERT ON audit_logs TO app_user;
