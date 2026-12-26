import path from 'node:path';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import type { SettingKey, SystemSetting } from '../src/api/settings';
import { assertNoPageHorizontalOverflow, attachRuntimeErrorTracker, uniqueProjectCode, waitForFontsAndIdle } from './helpers';

const VISUAL_DIR = path.join('test-results', 'visual', 'admin');
const ADMIN = { 'X-Demo-User': 'admin' };
// 다른 E2E 화면에 나타나지 않는 항목만 바꾼다.
const TEXT: SettingKey = 'UPLOAD_POLICY_NOTICE';
const OTHER: SettingKey = 'SESSION_IDLE_NOTICE';
const SIZE: SettingKey = 'UI_DEFAULT_PAGE_SIZE';

async function read(request: APIRequestContext): Promise<Record<SettingKey, SystemSetting>> {
  const res = await request.get('/api/v1/admin/settings', { headers: ADMIN });
  expect(res.ok(), await res.text()).toBeTruthy();
  const { items } = (await res.json()) as { items: SystemSetting[] };
  return Object.fromEntries(items.map((item) => [item.key, item])) as Record<SettingKey, SystemSetting>;
}

async function write(request: APIRequestContext, key: SettingKey, value: string | number): Promise<void> {
  const current = (await read(request))[key];
  if (current.value === value) return;
  const res = await request.put(`/api/v1/admin/settings/${key}`, {
    headers: { ...ADMIN, 'If-Match': `"${current.version}"` },
    data: { value },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
}

let before: Record<SettingKey, SystemSetting>;
test.beforeEach(async ({ request }) => {
  before = await read(request);
});
test.afterEach(async ({ request }) => {
  for (const key of [TEXT, OTHER, SIZE]) await write(request, key, before[key].value);
});

const input = (page: Page, key: SettingKey) => page.locator(`#${key}`);
const form = (page: Page, key: SettingKey) => page.locator('form').filter({ has: input(page, key) });
const save = (page: Page, key: SettingKey) => form(page, key).getByRole('button', { name: / 저장$/ });
const stale = (page: Page, key: SettingKey) => form(page, key).getByTestId('stale-version-banner');
const reload = (page: Page, key: SettingKey) => form(page, key).getByTestId('stale-reload-btn');

async function openSettings(page: Page): Promise<string[]> {
  const puts: string[] = [];
  page.on('request', (req) => {
    if (req.method() === 'PUT') puts.push(`${req.url().split('/').pop()} ${req.headers()['if-match']} ${req.postData()}`);
  });
  await page.addInitScript(() => sessionStorage.setItem('plm_studio_demo_user', 'admin'));
  await page.goto('/admin/settings');
  await expect(input(page, TEXT)).toBeVisible();
  await waitForFontsAndIdle(page);
  return puts;
}

async function saveText(page: Page, value: string): Promise<void> {
  await input(page, TEXT).fill(value);
  await save(page, TEXT).click();
}

for (const width of [1440, 375]) {
  test(`E2E 두 탭에서 설정 충돌이 두 번 이어져도 키보드로 초안을 지켜 저장한다 (${width}px)`, async ({ page, context, request }) => {
    const errors = attachRuntimeErrorTracker(page);
    const mark = uniqueProjectCode('SET');
    await page.setViewportSize({ width, height: 900 });
    const puts = await openSettings(page);
    const rival = await context.newPage();
    await openSettings(rival);
    const start = before[TEXT].version;

    await input(page, OTHER).fill(`${mark} 다른 초안`);
    await saveText(rival, `${mark} 상대 1`);
    await expect(form(rival, TEXT).getByText('저장했습니다.')).toBeVisible();
    await saveText(page, `${mark} 내 초안`);

    for (const round of [1, 2]) {
      await expect(stale(page, TEXT)).toBeVisible();
      await expect(input(page, TEXT)).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(reload(page, TEXT)).toBeFocused();
      await page.keyboard.press('Enter');
      const panel = form(page, TEXT).getByRole('alert');
      await expect(panel).toContainText(`${mark} 상대 ${round}`);
      await expect(panel).toBeFocused();
      await expect(input(page, TEXT)).toHaveValue(`${mark} 내 초안`);
      await expect(input(page, OTHER)).toHaveValue(`${mark} 다른 초안`);
      await assertNoPageHorizontalOverflow(page);
      await page.screenshot({ path: path.join(VISUAL_DIR, `settings-conflict-${width}.png`), fullPage: true });
      await page.keyboard.press('Tab');
      await expect(form(page, TEXT).getByRole('button', { name: '내 변경 유지' })).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(input(page, TEXT)).toBeFocused();
      await page.waitForLoadState('networkidle');
      expect(puts).toHaveLength(round);
      if (round === 1) {
        await saveText(rival, `${mark} 상대 2`);
        await expect(form(rival, TEXT).getByText('저장했습니다.')).toBeVisible();
      }
      await page.keyboard.press('Tab');
      await expect(save(page, TEXT)).toBeFocused();
      await page.keyboard.press('Enter');
    }
    await expect(form(page, TEXT).getByText('저장했습니다.')).toBeVisible();
    expect(puts).toEqual([start, start + 1, start + 2].map((v) => `${TEXT} "${v}" ${JSON.stringify({ value: `${mark} 내 초안` })}`));
    const after = await read(request);
    expect(after[TEXT]).toMatchObject({ value: `${mark} 내 초안`, version: start + 3 });
    expect(after[OTHER]).toEqual(before[OTHER]);
    errors.assertClean();
  });
}

test('E2E 충돌 뒤 초안을 잘라내고 다시 불러오면 잠금이 풀려 붙여넣은 초안을 저장한다', async ({ page, context, request }) => {
  const mark = uniqueProjectCode('CUT');
  const puts = await openSettings(page);
  const rival = await context.newPage();
  await openSettings(rival);
  const original = await input(page, TEXT).inputValue();
  await saveText(rival, `${mark} 상대`);
  await expect(form(rival, TEXT).getByText('저장했습니다.')).toBeVisible();
  await saveText(page, `${mark} 내 초안`);
  await expect(stale(page, TEXT)).toBeVisible();
  await input(page, TEXT).fill(original);
  await reload(page, TEXT).click();
  await expect(input(page, TEXT)).toHaveValue(`${mark} 상대`);
  await expect(stale(page, TEXT)).toHaveCount(0);
  await expect(input(page, TEXT)).toBeFocused();
  expect(puts).toHaveLength(1);
  await saveText(page, `${mark} 내 초안`);
  await expect(form(page, TEXT).getByText('저장했습니다.')).toBeVisible();
  expect(puts).toHaveLength(2);
  expect((await read(request))[TEXT].version).toBe(before[TEXT].version + 2);
});

test('E2E 다시 읽기가 실패해도 초안을 지키고 재시도하며, 최신 값을 고르면 저장하지 않는다', async ({ page, request }) => {
  const mark = uniqueProjectCode('RTY');
  const puts = await openSettings(page);
  await write(request, TEXT, `${mark} 상대`);
  await saveText(page, `${mark} 내 초안`);
  await expect(stale(page, TEXT)).toBeVisible();
  await page.route('**/api/v1/admin/settings', (route) => route.abort());
  await reload(page, TEXT).click();
  await expect(form(page, TEXT).getByText('아직 최신 값을 확인하지 못했습니다', { exact: false })).toBeVisible();
  await expect(input(page, TEXT)).toHaveValue(`${mark} 내 초안`);
  await expect(save(page, TEXT)).toBeDisabled();
  await page.unroute('**/api/v1/admin/settings');
  await reload(page, TEXT).click();
  await form(page, TEXT).getByRole('button', { name: '내 변경 버리고 최신 값 사용' }).click();
  await expect(input(page, TEXT)).toHaveValue(`${mark} 상대`);
  await expect(input(page, TEXT)).toBeFocused();
  await page.waitForLoadState('networkidle');
  expect(puts).toHaveLength(1);
});

test('E2E 페이지 크기 037은 37로 정리하고 값이 바뀔 때만 한 번 저장한다', async ({ page, request }) => {
  await write(request, SIZE, 20);
  const { version } = (await read(request))[SIZE];
  const puts = await openSettings(page);
  await input(page, SIZE).fill('037');
  await input(page, SIZE).press('Enter');
  await expect(form(page, SIZE).getByText('저장했습니다.')).toBeVisible();
  await expect(input(page, SIZE)).toHaveValue('37');
  expect(puts).toEqual([`${SIZE} "${version}" {"value":37}`]);

  await input(page, SIZE).fill('037');
  await expect(save(page, SIZE)).toBeDisabled();
  await input(page, SIZE).press('Enter');
  await input(page, SIZE).blur();
  await expect(input(page, SIZE)).toHaveValue('37');
  for (const invalid of ['', '37.5', '9', '101']) {
    await input(page, SIZE).fill(invalid);
    await save(page, SIZE).click();
    expect(await input(page, SIZE).evaluate((el: HTMLInputElement) => el.validity.valid)).toBe(false);
  }
  await input(page, SIZE).fill('037');
  await page.getByRole('navigation', { name: '관리자 화면' }).getByRole('link', { name: '캐시 관리' }).click();
  await expect(page).toHaveURL(/\/admin\/cache$/);
  expect(puts).toHaveLength(1);
  expect((await read(request))[SIZE]).toMatchObject({ value: 37, version: version + 1 });
});
