import { expect, type Locator, type Page } from '@playwright/test';

export class LoginPage {
  readonly emailInput: Locator;
  readonly sendOtpButton: Locator;
  readonly otpInput: Locator;
  readonly verifyOtpButton: Locator;
  readonly alertBanner: Locator;

  constructor(readonly page: Page) {
    this.emailInput = page.getByLabel('Work Email');
    this.sendOtpButton = page.getByRole('button', { name: 'Send OTP' });
    this.otpInput = page.getByLabel('6-Digit OTP');
    this.verifyOtpButton = page.getByRole('button', { name: 'Verify & Sign In' });
    this.alertBanner = page.getByRole('alert');
  }

  async goto(): Promise<void> {
    await this.page.goto('/');
    await expect(this.emailInput).toBeVisible();
  }

  async requestOtp(email: string): Promise<void> {
    await this.emailInput.fill(email);
    await this.sendOtpButton.click();
  }

  async submitOtp(otp: string): Promise<void> {
    await expect(this.otpInput).toBeVisible();
    await this.otpInput.fill(otp);
    await this.verifyOtpButton.click();
  }

  async signInWithOtp(email: string, otp = '123456'): Promise<void> {
    await this.requestOtp(email);
    await this.submitOtp(otp);
  }
}
