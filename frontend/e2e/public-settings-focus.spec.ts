import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await page.addInitScript(() => sessionStorage.setItem('plm_studio_demo_user', 'admin'));
});

test('변경 기록 마지막 더 보기로 추가한 첫 행에 초점을 두고 화면 안에 표시한다', async ({ page }) => {
  let reads = 0;
  await page.route('**/settings/public', (route) => route.fulfill({ json: { UI_DEFAULT_PAGE_SIZE: 25 } }));
  await page.route('**/api/v1/admin/audit', (route) => {
    reads++;
    const items = Array.from({ length: 56 }, (_, id) => ({
      id: String(id), actorId: 'admin', action: 'SETTING_UPDATED', occurredAt: '2026-12-26T00:00:00Z',
      subjectRef: { entityType: 'SETTING', entityId: 'UI_DEFAULT_PAGE_SIZE' }, beforeState: '20', afterState: '25',
    }));
    return route.fulfill({ json: { items } });
  });
  await page.goto('/admin/audit');
  const more = page.getByRole('button', { name: /더 보기/ });
  await expect(more).toHaveText('더 보기 (31건 남음)');
  await more.press('Enter');
  await expect(more).toBeFocused();
  await page.keyboard.press('Enter');
  const first = page.getByTestId('admin-audit-row-50');
  await expect(more).toHaveCount(0);
  await expect(first).toBeFocused();
  await expect(first).toBeInViewport();
  expect(await first.evaluate((el) => el.getBoundingClientRect().top)).toBeGreaterThanOrEqual(48);
  expect(reads).toBe(1);
});

test('저장 중 같은 설정에 초점을 유지하고 다른 설정으로 옮긴 뒤에는 되돌리지 않는다', async ({ page }) => {
  const key = 'UI_NOTICE_BANNER';
  const field = page.locator('#' + key);
  const other = page.locator('#UPLOAD_POLICY_NOTICE');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let writes = 0;
  await page.route('**/admin/settings/' + key, async (route) => {
    writes++;
    await gate;
    await route.fulfill({ json: { key, value: '공지 초안', version: 2 } });
  });
  await page.goto('/admin/settings');
  await field.fill('공지 초안');
  await field.press('Tab');
  await page.keyboard.press('Enter');
  await expect(page.getByText('저장 중…')).toBeVisible();
  await expect(field).toBeFocused();
  await other.fill('다른 초안');
  release();
  await expect(page.getByText('저장했습니다.')).toBeVisible();
  await expect(other).toBeFocused();
  await expect(other).toHaveValue('다른 초안');
  expect(writes).toBe(1);
});

test('페이지 크기에서 Enter로 저장하면 응답 뒤에도 입력란에 초점이 남는다', async ({ page }) => {
  const key = 'UI_DEFAULT_PAGE_SIZE';
  let writes = 0;
  await page.route('**/admin/settings/' + key, (route) => {
    writes++;
    return route.fulfill({ json: { key, value: route.request().postDataJSON().value, version: 2 } });
  });
  await page.goto('/admin/settings');
  const field = page.locator('#' + key);
  const next = (await field.inputValue()) === '25' ? '10' : '25';
  await field.fill(next);
  await field.press('Enter');
  await expect(page.getByText('저장했습니다.')).toBeVisible();
  await expect(field).toBeFocused();
  await expect(field).toBeEditable();
  await expect(field).toHaveValue(next);
  expect(writes).toBe(1);
});
