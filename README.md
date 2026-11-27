# LendGuard QA — Multi-Tenant Lending, PostgreSQL RLS & Compliance Test Suite

Production-grade QA Automation (SDET) repository in **TypeScript**, **Playwright**, **Vitest**, **Fastify**, **Zod**, and **PostgreSQL Row-Level Security (RLS)**.

Built to prove end-to-end correctness across high-stakes fintech invariants:
1. **Multi-tenant data isolation** enforced inside PostgreSQL via `ENABLE/FORCE ROW LEVEL SECURITY` and transaction-scoped `SET LOCAL`.
2. **Auth & RBAC correctness** covering Email OTP login, short-lived JWT expiry, refresh token rotation & replay detection, multi-tab logout sync, and least-privilege access (`401` vs. `403`).
3. **Data protection & audit readiness (DPDP / SEBI CSCRF / DLP / ISO 27001 / SOC 2)**: role-based PII masking in UI/JSON/CSV, export row caps & rate limits, and immutable append-only Postgres audit logs.
4. **Financial math accuracy**: integer minor-unit loan calculations covering `ACT/365` & `ACT/ACT` leap-year splits, month-end clamping, holiday shifts, `HALF_UP` vs. banker's `HALF_EVEN` rounding, multi-timezone DPD (`Asia/Kolkata`, `Asia/Dubai`, `Europe/London`), and `INR`/`AED`/`GBP` double-entry ledger invariants.

---

## Test Coverage Matrix

| Layer | Suite File | Tooling | What It Proves |
| :--- | :--- | :--- | :--- |
| **Loan Engine (Unit / Known-Answer)** | `tests/unit/loan-engine.spec.ts` | Vitest | Leap years (`2024`/`1900`/`2000`), month-end rollovers (`Jan 31 -> Feb 28/29`), Modified Following holidays (IN/UK & GCC weekends), `HALF_UP` vs. `HALF_EVEN` rounding, `ACT/ACT` year splits, IST/GST/London BST DPD cutoffs, `INR`/`AED`/`GBP` repayment & reversal ledger invariants |
| **PostgreSQL RLS (Integration / SQL)** | `tests/integration/rls-tenant-isolation.spec.ts` | Vitest + PostgreSQL (`pg` / PGlite) | Verifies `pg_class.relrowsecurity` & `relforcerowsecurity`, `app_user` `NOBYPASSRLS`, fail-closed unset tenant context, cross-tenant `SELECT`/`INSERT`/`UPDATE`/`DELETE` blocking, `SET LOCAL` pool-leak safety, immutable `audit_logs` |
| **Auth & Multi-Tab Sessions (E2E)** | `tests/e2e/auth-and-sessions.spec.ts` | Playwright TS | Email OTP journey, invalid & single-use OTP replay blocking, multi-tab logout sync via `BrowserContext`, 1s JWT expiry + refresh rotation + reuse-detection family revocation |
| **Loan Servicing (E2E)** | `tests/e2e/loan-servicing.spec.ts` | Playwright TS + POM + Factories | Loan origination, partial repayment, bounce reversal, over-repayment guard (`422`), exact closure (`CLOSED` status) |
| **API Contracts & RBAC** | `tests/e2e/api-rbac-contracts.spec.ts` | Playwright API + Zod | Strict `.strict()` Zod schema validation on auth/loans/audit/errors, full Role × Endpoint permission matrix (`anon`/`viewer`/`analyst`/`admin`), tampered JWT & malformed payload rejection |
| **Tenant Isolation & DPDP / DLP** | `tests/e2e/compliance-tenant-dpdp.spec.ts` | Playwright E2E + API | Cross-tenant IDOR (`404`) & CSV export leak proof, DPDP PII masking for non-admin roles across UI/API/CSV, DLP row-cap (`403`) & rate-limit (`429`) enforcement, immutable audit log evidence |

---

## Engineering & Anti-Flakiness Principles

* **Zero Retries (`retries: 0`):** Flaky tests are fixed at the root rather than masked behind retry counts.
* **Zero `waitForTimeout`:** Uses web-first locators (`getByRole`, `getByLabel`, `getByTestId`), `waitForResponse`, and `expect.poll`.
* **Isolated Fixtures & Factories:** Custom Playwright fixtures (`adminPage`, `analystPage`, `viewerPage`, `tenantBPage`) boot isolated browser contexts; `tests/factories/test-data.factory.ts` creates unique records per test.
* **Fail-Closed RLS:** PostgreSQL policies use `NULLIF(current_setting('app.current_tenant_id', true), '')::uuid` with `FORCE ROW LEVEL SECURITY` and a dedicated `NOBYPASSRLS` role (`app_user`), so an unset tenant context returns 0 rows and rejects writes.

---

## Quick Start

### 1. Run Locally (Zero Docker Required)
Locally, `src/db/client.ts` automatically runs real PostgreSQL in-process via `@electric-sql/pglite` (WASM Postgres supporting full RLS policies).

```bash
npm install
npx playwright install chromium
npm run test:all
```

### 2. Run Against Real PostgreSQL 16 (Docker / CI Mode)
When `DATABASE_URL` is set, the exact same migrations and suites execute against PostgreSQL 16 via `pg`:

```bash
docker compose up -d
DATABASE_URL=postgres://lendguard_owner:lendguard_dev_password@127.0.0.1:5432/lendguard npm run test:all
```

### 3. View Playwright HTML Report
```bash
npm run report
```
