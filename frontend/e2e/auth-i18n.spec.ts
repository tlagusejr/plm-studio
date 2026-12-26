import { expect, test } from '@playwright/test';

for (const width of [1440, 375]) {
  for (const path of ['me', 'login', 'password']) {
    test(`영어 화면의 ${path} 오류는 한국어 원문과 영어 동작을 구분한다 (${width}px)`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.addInitScript(() => localStorage.setItem('plm_studio_locale', 'en'));
      const message = '인증 서비스 점검 중입니다.';
      const error = (status: number, text: string) => ({
        status, json: { code: 'INTERNAL_ERROR', message: text, violations: [], traceId: 'test' },
      });
      // 합성 세션에 실제 데모 서버의 401이 섞이지 않게 한다.
      await page.route('**/api/v1/auth/users', (route) => route.fulfill({ json: { items: [] } }));
      await page.route('**/api/v1/projects', (route) => route.fulfill({ json: { items: [] } }));
      await page.route('**/api/v1/settings/public', (route) => route.fulfill({ json: {} }));
      await page.route('**/api/v1/demo/users', (route) => route.fulfill({ status: 404 }));
      await page.route('**/api/v1/auth/me', (route) => {
        if (path === 'me') return route.fulfill(error(503, message));
        if (path === 'login') return route.fulfill({ status: 401 });
        return route.fulfill({ json: { id: 'u-qa', login: 'qa', displayName: 'QA', systemRole: 'USER', authMode: 'SESSION' } });
      });
      if (path !== 'me') {
        await page.route(`**/api/v1/auth/${path}`, (route) => route.fulfill(error(500, message)));
      }
      await page.goto('/projects');
      if (path === 'login') {
        await page.getByTestId('login-username-input').fill('qa');
        await page.getByTestId('login-password-input').fill(crypto.randomUUID());
        await page.getByTestId('login-submit-btn').press('Enter');
      } else if (path === 'password') {
        await page.getByTestId('open-change-password-btn').press('Enter');
        const next = `a1${crypto.randomUUID()}`;
        await page.getByTestId('current-password-input').fill(crypto.randomUUID());
        await page.getByTestId('new-password-input').fill(next);
        await page.getByTestId('confirm-password-input').fill(next);
        await page.getByTestId('change-password-submit-btn').press('Enter');
      }
      const alert = page.getByRole('alert').filter({ hasText: message });
      const text = alert.getByText(message, { exact: true });
      await expect(text).toBeVisible();
      expect(await text.evaluate((el) => el.closest('[lang]')?.getAttribute('lang'))).toBe('ko');
      const dismiss = alert.getByRole('button', { name: 'Dismiss error' });
      expect(await dismiss.evaluate((el) => el.closest('[lang]')?.getAttribute('lang'))).toBe('en');
      await dismiss.press('Enter');
      await expect(alert).toHaveCount(0);
    });
  }
}
