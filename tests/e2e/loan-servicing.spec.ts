import { buildLoanPayload, buildRepaymentPayload } from '../factories/test-data.factory.js';
import { expect, test } from './fixtures/auth.fixture.js';
import { DashboardPage } from './pages/dashboard.page.js';

test.describe('E2E Loan Origination, Servicing & Reversal Journey', () => {
  test('originates a loan, records repayment & reversal, and rejects over-repayment', async ({ adminPage }) => {
    const dashboard = new DashboardPage(adminPage);
    const loan = buildLoanPayload({
      principalMinor: 10_000_000, // INR 100,000.00
      currency: 'INR'
    });

    await dashboard.createLoan(loan);

    const row = dashboard.loanRowByBorrower(loan.borrowerName);
    await expect(row).toBeVisible();
    await expect(row.getByTestId('loan-outstanding')).toHaveText('INR 100000.00');
    await expect(row.getByTestId('loan-status')).toHaveText('ACTIVE');

    // Partial repayment of INR 40,000.00 -> outstanding becomes INR 60,000.00
    await dashboard.postTransaction(
      loan.borrowerName,
      buildRepaymentPayload({ txType: 'REPAYMENT', amountMinor: 4_000_000 })
    );
    await expect(row.getByTestId('loan-outstanding')).toHaveText('INR 60000.00');

    // Reversal of INR 15,000.00 (e.g., NACH bounce) -> outstanding becomes INR 75,000.00
    await dashboard.postTransaction(
      loan.borrowerName,
      buildRepaymentPayload({ txType: 'REVERSAL', amountMinor: 1_500_000 })
    );
    await expect(row.getByTestId('loan-outstanding')).toHaveText('INR 75000.00');

    // Over-repayment (INR 90,000.00 > INR 75,000.00 remaining) must be rejected cleanly
    await dashboard.postTransaction(
      loan.borrowerName,
      buildRepaymentPayload({ txType: 'REPAYMENT', amountMinor: 9_000_000 })
    );
    await expect(dashboard.alertBanner).toContainText(/exceed total borrower obligation/i);
    await expect(row.getByTestId('loan-outstanding')).toHaveText('INR 75000.00');

    // Exact payoff -> loan transitions to CLOSED with INR 0.00 outstanding
    await dashboard.postTransaction(
      loan.borrowerName,
      buildRepaymentPayload({ txType: 'REPAYMENT', amountMinor: 7_500_000 })
    );
    await expect(row.getByTestId('loan-outstanding')).toHaveText('INR 0.00');
    await expect(row.getByTestId('loan-status')).toHaveText('CLOSED');
  });
});
