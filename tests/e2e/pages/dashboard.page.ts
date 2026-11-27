import { expect, type Locator, type Page } from '@playwright/test';
import type { CreateLoanPayload, RepaymentPayload } from '../../factories/test-data.factory.js';

export class DashboardPage {
  readonly userBadge: Locator;
  readonly loansTableBody: Locator;
  readonly exportCsvButton: Locator;
  readonly csvPreview: Locator;
  readonly signOutButton: Locator;
  readonly refreshTokenButton: Locator;
  readonly alertBanner: Locator;
  readonly createLoanForm: Locator;
  readonly repaymentForm: Locator;

  constructor(readonly page: Page) {
    this.userBadge = page.getByTestId('user-badge');
    this.loansTableBody = page.getByTestId('loans-tbody');
    this.exportCsvButton = page.getByRole('button', { name: 'Export CSV' });
    this.csvPreview = page.getByTestId('csv-preview');
    this.signOutButton = page.getByRole('button', { name: 'Sign Out' });
    this.refreshTokenButton = page.getByRole('button', { name: 'Refresh Token' });
    this.alertBanner = page.getByRole('alert');
    this.createLoanForm = page.locator('#create-loan-form');
    this.repaymentForm = page.locator('#repayment-form');
  }

  loanRowByBorrower(borrowerName: string): Locator {
    return this.loansTableBody.locator('tr', { hasText: borrowerName });
  }

  async createLoan(payload: CreateLoanPayload): Promise<void> {
    await this.createLoanForm.locator('input[name="borrowerName"]').fill(payload.borrowerName);
    await this.createLoanForm.locator('input[name="borrowerEmail"]').fill(payload.borrowerEmail);
    await this.createLoanForm.locator('input[name="borrowerPhone"]').fill(payload.borrowerPhone);
    await this.createLoanForm.locator('input[name="borrowerPan"]').fill(payload.borrowerPan);
    await this.createLoanForm.locator('select[name="currency"]').selectOption(payload.currency);
    await this.createLoanForm.locator('input[name="principalMinor"]').fill(String(payload.principalMinor));
    await this.createLoanForm.locator('input[name="annualRateBps"]').fill(String(payload.annualRateBps));
    await this.createLoanForm.locator('input[name="disbursedOn"]').fill(payload.disbursedOn);
    await this.createLoanForm.locator('input[name="dueOn"]').fill(payload.dueOn);

    const responsePromise = this.page.waitForResponse(
      (res) => res.url().endsWith('/api/loans') && res.request().method() === 'POST'
    );
    await this.page.getByRole('button', { name: 'Create Loan' }).click();
    const res = await responsePromise;
    expect(res.status()).toBe(201);
  }

  async postTransaction(borrowerName: string, tx: RepaymentPayload): Promise<void> {
    const row = this.loanRowByBorrower(borrowerName);
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: 'Select' }).click();

    await this.repaymentForm.locator('select[name="txType"]').selectOption(tx.txType);
    await this.repaymentForm.locator('input[name="amountMinor"]').fill(String(tx.amountMinor));
    await this.repaymentForm.locator('input[name="effectiveDate"]').fill(tx.effectiveDate);
    await this.repaymentForm.locator('input[name="reference"]').fill(tx.reference);
    await this.page.getByRole('button', { name: 'Post Transaction' }).click();
  }
}
