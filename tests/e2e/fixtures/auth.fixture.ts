import { test as base, expect, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { SEED_USERS } from '../../../src/db/migrate.js';

export interface AuthSession {
  accessToken: string;
  refreshToken: string;
  expiresInSeconds: number;
  user: {
    id: string;
    tenantId: string;
    email: string;
    fullName: string;
    role: 'admin' | 'analyst' | 'viewer';
  };
}

export async function loginViaApi(
  request: APIRequestContext,
  email: string,
  options?: { accessTtlSeconds?: number }
): Promise<AuthSession> {
  const reqRes = await request.post('/api/auth/otp/request', { data: { email } });
  expect(reqRes.status(), `OTP request failed for ${email}`).toBe(200);
  const { debugOtp } = (await reqRes.json()) as { sent: boolean; debugOtp: string };

  const verifyRes = await request.post('/api/auth/otp/verify', {
    data: {
      email,
      otp: debugOtp,
      ...(options?.accessTtlSeconds ? { accessTtlSeconds: options.accessTtlSeconds } : {})
    }
  });
  expect(verifyRes.status(), `OTP verify failed for ${email}`).toBe(200);
  return (await verifyRes.json()) as AuthSession;
}

export interface LendGuardFixtures {
  apiLogin: (email: string, options?: { accessTtlSeconds?: number }) => Promise<AuthSession>;
  adminPage: Page;
  analystPage: Page;
  viewerPage: Page;
  tenantBPage: Page;
}

async function createAuthenticatedPage(
  browser: Browser,
  request: APIRequestContext,
  email: string
): Promise<{ page: Page; cleanup: () => Promise<void> }> {
  const session = await loginViaApi(request, email);
  const context = await browser.newContext();
  await context.addInitScript((serialized: string) => {
    window.localStorage.setItem('lendguard_session', serialized);
  }, JSON.stringify(session));

  const page = await context.newPage();
  await page.goto('/');
  await expect(page.getByTestId('user-badge')).toContainText(email);
  return {
    page,
    cleanup: async () => {
      await context.close();
    }
  };
}

export const test = base.extend<LendGuardFixtures>({
  apiLogin: async ({ request }, use) => {
    await use((email, options) => loginViaApi(request, email, options));
  },

  adminPage: async ({ browser, request }, use) => {
    const { page, cleanup } = await createAuthenticatedPage(browser, request, SEED_USERS.ALPHA_ADMIN.email);
    await use(page);
    await cleanup();
  },

  analystPage: async ({ browser, request }, use) => {
    const { page, cleanup } = await createAuthenticatedPage(browser, request, SEED_USERS.ALPHA_ANALYST.email);
    await use(page);
    await cleanup();
  },

  viewerPage: async ({ browser, request }, use) => {
    const { page, cleanup } = await createAuthenticatedPage(browser, request, SEED_USERS.ALPHA_VIEWER.email);
    await use(page);
    await cleanup();
  },

  tenantBPage: async ({ browser, request }, use) => {
    const { page, cleanup } = await createAuthenticatedPage(browser, request, SEED_USERS.BETA_ADMIN.email);
    await use(page);
    await cleanup();
  }
});

export { expect };
