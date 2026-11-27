import { SEED_LOANS, SEED_USERS } from '../../src/db/migrate.js';
import { expect, test } from './fixtures/auth.fixture.js';
import { DashboardPage } from './pages/dashboard.page.js';
import { LoginPage } from './pages/login.page.js';

test.describe('E2E Auth, Token Rotation & Multi-Tab Session Lifecycle', () => {
  test('completes Email OTP login and displays only own-tenant portfolio', async ({ page }) => {
    const login = new LoginPage(page);
    const dashboard = new DashboardPage(page);

    await login.goto();
    await login.signInWithOtp(SEED_USERS.ALPHA_ADMIN.email, '123456');

    await expect(dashboard.userBadge).toContainText(`${SEED_USERS.ALPHA_ADMIN.email} (admin)`);
    await expect(dashboard.loanRowByBorrower(SEED_LOANS.ALPHA_LOAN_1.borrowerName)).toBeVisible();
    await expect(dashboard.loanRowByBorrower(SEED_LOANS.BETA_SECRET_LOAN.borrowerName)).toHaveCount(0);
  });

  test('rejects invalid OTP and blocks single-use OTP replay', async ({ page, request }) => {
    const login = new LoginPage(page);
    await login.goto();

    await login.requestOtp(SEED_USERS.ALPHA_ANALYST.email);
    await login.submitOtp('000000');
    await expect(login.alertBanner).toContainText(/Invalid OTP/i);

    // Valid OTP succeeds once
    await login.submitOtp('123456');
    await expect(page.getByTestId('user-badge')).toContainText(SEED_USERS.ALPHA_ANALYST.email);

    // Replaying the same OTP via API must fail with 401
    const replayRes = await request.post('/api/auth/otp/verify', {
      data: { email: SEED_USERS.ALPHA_ANALYST.email, otp: '123456' }
    });
    expect(replayRes.status()).toBe(401);
  });

  test('propagates logout across multiple open tabs and revokes tokens server-side', async ({
    browser,
    apiLogin,
    request
  }) => {
    const session = await apiLogin(SEED_USERS.ALPHA_ADMIN.email);
    const context = await browser.newContext();
    await context.addInitScript((serialized) => {
      // Seed only if not yet removed, avoiding re-injection on reload
      if (!window.sessionStorage.getItem('__seeded')) {
        window.localStorage.setItem('lendguard_session', serialized);
        window.sessionStorage.setItem('__seeded', '1');
      }
    }, JSON.stringify(session));

    const tab1 = await context.newPage();
    const tab2 = await context.newPage();
    await tab1.goto('/');
    await tab2.goto('/');

    const dash1 = new DashboardPage(tab1);
    const dash2 = new DashboardPage(tab2);

    await expect(dash1.userBadge).toContainText(SEED_USERS.ALPHA_ADMIN.email);
    await expect(dash2.userBadge).toContainText(SEED_USERS.ALPHA_ADMIN.email);

    // Sign out from Tab 1 -> Tab 2 must react immediately via storage event
    await dash1.signOutButton.click();
    await expect(tab1.getByLabel('Work Email')).toBeVisible();
    await expect(tab2.getByLabel('Work Email')).toBeVisible();
    await expect(tab2.getByRole('alert')).toContainText(/another browser tab/i);

    // Revoked access token and refresh token must both be rejected server-side
    const meRes = await request.get('/api/auth/me', {
      headers: { Authorization: `Bearer ${session.accessToken}` }
    });
    expect(meRes.status()).toBe(401);

    const refreshRes = await request.post('/api/auth/refresh', {
      data: { refreshToken: session.refreshToken }
    });
    expect(refreshRes.status()).toBe(401);

    await context.close();
  });

  test('enforces access token expiry, refresh rotation, and refresh-token reuse detection', async ({
    apiLogin,
    request
  }) => {
    const session = await apiLogin(SEED_USERS.ALPHA_ANALYST.email, { accessTtlSeconds: 1 });

    // Poll deterministically until the 1-second JWT expires (no hardcoded sleep)
    await expect
      .poll(
        async () => {
          const res = await request.get('/api/auth/me', {
            headers: { Authorization: `Bearer ${session.accessToken}` }
          });
          return res.status();
        },
        { timeout: 5000, intervals: [250] }
      )
      .toBe(401);

    // Rotate refresh token -> receives a fresh working access token
    const rotateRes = await request.post('/api/auth/refresh', {
      data: { refreshToken: session.refreshToken }
    });
    expect(rotateRes.status()).toBe(200);
    const rotated = (await rotateRes.json()) as { accessToken: string; refreshToken: string };

    const freshMe = await request.get('/api/auth/me', {
      headers: { Authorization: `Bearer ${rotated.accessToken}` }
    });
    expect(freshMe.status()).toBe(200);

    // Reusing the OLD refresh token triggers replay protection (401 + revokes rotated token too)
    const reuseRes = await request.post('/api/auth/refresh', {
      data: { refreshToken: session.refreshToken }
    });
    expect(reuseRes.status()).toBe(401);

    const revokedRotatedRes = await request.post('/api/auth/refresh', {
      data: { refreshToken: rotated.refreshToken }
    });
    expect(revokedRotatedRes.status()).toBe(401);
  });
});
