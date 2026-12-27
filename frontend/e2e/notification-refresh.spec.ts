import { expect, test } from '@playwright/test';
import { assertNoPageHorizontalOverflow } from './helpers';

for (const [width, lang] of [[320, 'ko'], [375, 'en']] as const) {
  test(`알림 수가 99+여도 벨을 가리지 않는다 (${width}px ${lang})`, async ({ page }) => {
    await page.setViewportSize({ width, height: 812 });
    await page.route('**/notifications/unread-count', (route) => route.fulfill({ json: { count: 120 } }));
    await page.goto('/dashboard');
    await page.getByTestId(`lang-toggle-${lang}`).click();
    const bell = page.getByTestId('notification-bell');
    const badge = page.getByTestId('notification-badge');
    await expect(badge).toHaveText('99+');
    await expect(bell).toHaveAccessibleName(/99\+/);
    await assertNoPageHorizontalOverflow(page);
    const icon = await bell.locator('svg').boundingBox();
    const count = await badge.boundingBox();
    expect(icon && count && (icon.y + icon.height <= count.y || count.y + count.height <= icon.y ||
      icon.x + icon.width <= count.x || count.x + count.width <= icon.x)).toBe(true);
  });

  test(`알림 재조회 실패 시 이전 행을 숨기고 키보드로 다시 조회한다 (${width}px ${lang})`, async ({ page }) => {
    await page.setViewportSize({ width, height: 812 });
    let state: 'initial' | 'failed' | 'recovered' = 'initial';
    const item = {
      id: 'notice', category: 'APPROVAL_REQUESTED', title: '결재', message: '요청', targetModule: 'PMS',
      targetType: 'APPROVAL', targetId: 'approval', scopeId: 'project', createdAt: '2026-12-01T00:00:00Z',
    };
    await page.route('**/notifications/unread-count', (route) => route.fulfill({ json: { count: state === 'initial' ? 1 : 0 } }));
    await page.route('**/notifications?limit=*', (route) => state === 'failed'
      ? route.fulfill({ json: { items: [null] } })
      : route.fulfill({ json: { items: [{ ...item, readAt: state === 'initial' ? null : item.createdAt }] } }));
    await page.goto('/dashboard');
    await page.getByTestId(`lang-toggle-${lang}`).click();
    const bell = page.getByTestId('notification-bell');
    const drawer = page.getByTestId('notification-drawer');
    const row = drawer.getByTestId('notification-item');
    await bell.press('Enter');
    await expect(row).toHaveAttribute('data-unread', 'true');
    await page.keyboard.press('Escape');
    await expect(bell).toBeFocused();
    state = 'failed';
    await bell.press('Enter');
    await expect(drawer.getByRole('alert')).toContainText(lang === 'ko' ? '알림을 불러오지 못했습니다' : 'Couldn’t load notifications');
    await expect(row).toHaveCount(0);
    await expect(drawer.getByTestId('notification-read-all')).toBeDisabled();
    await page.keyboard.press('Tab');
    await expect(drawer.getByRole('button', { name: lang === 'ko' ? '다시 시도' : 'Retry' })).toBeFocused();
    state = 'recovered';
    await page.keyboard.press('Enter');
    await expect(row).toHaveAttribute('data-unread', 'false');
    await expect(drawer.getByRole('alert')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(bell).toBeFocused();
  });
}

test('첫 목록 오류 중에는 수가 양수여도 전체 읽음을 막고 계정 전환 뒤 정상 목록을 연다', async ({ page }) => {
  await page.route('**/notifications/unread-count', (route) => route.fulfill({ json: { count: 3 } }));
  await page.route('**/notifications?limit=*', (route) => route.fulfill({ status: 500, json: {} }), { times: 1 });
  await page.goto('/dashboard');
  const bell = page.getByTestId('notification-bell');
  await expect(page.getByTestId('notification-badge')).toHaveText('3');
  await bell.press('Enter');
  const drawer = page.getByTestId('notification-drawer');
  await expect(drawer.getByRole('alert')).toBeVisible();
  await expect(drawer.getByTestId('notification-read-all')).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(bell).toBeFocused();
  const user = page.getByTestId('demo-user-select');
  const next = (await user.inputValue()) === 'qa' ? 'pm' : 'qa';
  await page.unroute('**/notifications/unread-count');
  await user.selectOption(next);
  await expect(user).toHaveValue(next);
  const response = page.waitForResponse((res) => res.url().includes('/notifications?limit=') && res.request().headers()['x-demo-user'] === next);
  await bell.click();
  expect((await response).status()).toBe(200);
  await expect(drawer.getByRole('alert')).toHaveCount(0);
});
