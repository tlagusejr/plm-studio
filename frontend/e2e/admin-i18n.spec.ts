import { expect, test, type Locator } from '@playwright/test';
import { assertNoPageHorizontalOverflow, attachRuntimeErrorTracker, waitForFontsAndIdle } from './helpers';

const LABELS = {
  ko: { menu: '주 메뉴', tabs: '관리자 화면', codes: '공통 코드', settings: '시스템 설정', notice: '공지', dialog: '저장하지 않은 변경이 있습니다' },
  en: { menu: 'Main navigation', tabs: 'Administration tabs', codes: 'Common Codes', settings: 'System Settings', notice: 'Notice', dialog: 'You have unsaved changes' },
} as const;
const NOTICE = '정기 점검 안내 E2E';

const langOf = (target: Locator) => target.evaluate((el) => el.closest('[lang]')?.getAttribute('lang'));

for (const locale of ['ko', 'en'] as const) {
  for (const width of [1440, 375]) {
    test(`E2E 새 관리자 탭을 키보드로 옮기고 공지와 미저장 확인 창을 화면 언어로 본다 (${locale}, ${width}px)`, async ({ page }) => {
      const tracker = attachRuntimeErrorTracker(page);
      const label = LABELS[locale];
      await page.setViewportSize({ width, height: 900 });
      // 공지는 모든 화면에 보이는 값이라, 서버 값을 바꾸지 않고 이 화면의 응답만 정한다.
      await page.route('**/api/v1/settings/public', (route) => route.fulfill({ json: { UI_NOTICE_BANNER: NOTICE } }));
      await page.addInitScript((code) => {
        sessionStorage.setItem('plm_studio_demo_user', 'admin');
        localStorage.setItem('plm_studio_locale', code);
      }, locale);
      await page.goto('/admin/users');

      const tabs = page.getByRole('navigation', { name: label.tabs });
      await tabs.getByRole('link', { name: label.codes }).press('Enter');
      await expect(page).toHaveURL(/\/admin\/codes$/);
      await expect(page.getByTestId('admin-codes-page')).toBeVisible();
      expect(await langOf(tabs)).toBe(locale);
      expect(await langOf(page.getByTestId('admin-codes-page'))).toBe('ko');
      const notice = page.getByTestId('notice-banner');
      await expect(notice.getByText(label.notice, { exact: true })).toBeVisible();
      await expect(notice.getByText(NOTICE, { exact: true })).toHaveAttribute('lang', '');
      await waitForFontsAndIdle(page);
      await assertNoPageHorizontalOverflow(page);

      // 좁은 화면에서는 모바일 메뉴로 옮긴다.
      if (width === 375) {
        await page.getByTestId('mobile-menu-button').press('Enter');
        await page.getByTestId('mobile-nav-drawer').getByRole('link', { name: label.settings }).press('Enter');
        await expect(page.getByTestId('mobile-nav-drawer')).toHaveCount(0);
        await expect(page.getByTestId('mobile-menu-button')).toBeFocused();
      } else {
        await page.getByRole('navigation', { name: label.menu }).getByRole('link', { name: label.settings }).press('Enter');
      }
      const input = page.locator('#UPLOAD_POLICY_NOTICE');
      await expect(input).toBeVisible();
      await expect(page.getByRole('note')).toContainText('로그인한 모든 사용자가 볼 수 있습니다');
      await waitForFontsAndIdle(page);
      await assertNoPageHorizontalOverflow(page);

      const draft = `${await input.inputValue()} 저장하지 않을 초안`;
      await input.fill(draft);
      const codes = tabs.getByRole('link', { name: label.codes });
      await codes.press('Enter');
      const dialog = page.getByRole('dialog', { name: label.dialog });
      await expect(dialog).toHaveAttribute('lang', locale);
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(codes).toBeFocused();
      await expect(input).toHaveValue(draft);
      await page.keyboard.press('Enter');
      await page.getByTestId('unsaved-leave-btn').press('Enter');
      await expect(page).toHaveURL(/\/admin\/codes$/);
      tracker.assertClean();
    });
  }
}

for (const locale of ['ko', 'en'] as const) {
  test(`프로젝트 선택 후 창을 닫으면 현재 폭에 맞게 초점과 초안을 유지한다 (${locale})`, async ({ page }) => {
    await page.addInitScript((code) => {
      sessionStorage.setItem('plm_studio_demo_user', 'admin');
      localStorage.setItem('plm_studio_locale', code);
    }, locale);
    await page.goto('/admin/settings');
    const input = page.locator('#UPLOAD_POLICY_NOTICE');
    const draft = `${await input.inputValue()} 초안`;
    await input.fill(draft);
    const select = page.getByTestId('global-project-select');
    await expect(select.locator('option').nth(1)).toBeAttached();
    const home = page.locator('#shell-home-link');
    const stay = page.getByTestId('unsaved-stay-btn');
    for (const [key, widths] of [
      ['Escape', [1440]],
      ['Enter', [375, 1440]],
      ['Escape', [375]],
      ['Enter', [375]],
    ] as const) {
      await page.setViewportSize({ width: 1440, height: 900 });
      await select.focus();
      await select.selectOption({ index: 1 });
      await expect(page.getByRole('dialog', { name: LABELS[locale].dialog })).toBeVisible();
      for (const width of widths) {
        await page.setViewportSize({ width, height: 900 });
        await expect(select).toBeVisible({ visible: width === 1440 });
        await expect(stay).toBeFocused();
      }
      await page.keyboard.press(key);
      await expect(widths.at(-1) === 375 ? home : select).toBeFocused();
      await expect(input).toHaveValue(draft);
      await expect(select).toHaveValue('');
      await expect(page).toHaveURL(/\/admin\/settings$/);
    }
  });
}
