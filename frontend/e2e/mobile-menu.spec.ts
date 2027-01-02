import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { attachRuntimeErrorTracker, switchDemoUser, uniqueProjectCode } from './helpers';

const LABELS = {
  ko: { open: '메뉴 열기', close: '메뉴 닫기', projects: '프로젝트' },
  en: { open: 'Open menu', close: 'Close menu', projects: 'Projects' },
} as const;

/** 초점이 메뉴 안이면 true. 브라우저 UI로 나가 문서에 초점이 없을 때도 false다. */
const focusInDrawer = (page: Page) =>
  page.evaluate(() => !!document.activeElement?.closest('[data-testid="mobile-nav-drawer"]'));

/** 이 테스트만 쓰는 범위에 pm이 고칠 수 있는 문서를 만들고 그 주소를 준다. */
async function seedDocument(request: APIRequestContext): Promise<string> {
  const headers = { 'X-Demo-User': 'pm' };
  const created = await request.post('/api/v1/pdm/scopes', { headers, data: { code: uniqueProjectCode('MENU'), name: '메뉴 E2E 범위' } });
  expect(created.status(), await created.text()).toBe(201);
  const { id, scopeVersion } = (await created.json()) as { id: string; scopeVersion: number };
  const added = await request.post(`/api/v1/pdm/scopes/${id}/documents`, {
    headers: { ...headers, 'If-Match': `"${scopeVersion}"` },
    data: { number: `DOC-${uniqueProjectCode('D')}`, title: '메뉴 확인 문서' },
  });
  expect(added.ok(), await added.text()).toBeTruthy();
  const doc = ((await added.json()) as { result: { id: string } }).result;
  return `/pdm/documents?scope=${id}&doc=${doc.id}`;
}

for (const locale of ['ko', 'en'] as const) {
  test(`E2E 375px 메뉴를 키보드로 열면 초점이 메뉴 안에 머물고 숨은 언어 전환을 누를 수 없다 (${locale})`, async ({ page }) => {
    const tracker = attachRuntimeErrorTracker(page);
    const label = LABELS[locale];
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto('/dashboard');
    await page.getByTestId(`lang-toggle-${locale}`).click();
    await expect(page.locator('html')).toHaveAttribute('lang', locale);

    const trigger = page.getByTestId('mobile-menu-button');
    const drawer = page.getByTestId('mobile-nav-drawer');
    const close = drawer.getByRole('button', { name: label.close });
    await expect(trigger).toHaveAccessibleName(label.open);

    await trigger.press('Enter');
    await expect(close).toBeFocused();
    // 링크와 닫기 버튼, 다크 모드 스위치
    const stops = (await drawer.getByRole('link').count()) + 2;
    for (const key of ['Tab', 'Shift+Tab']) {
      for (let i = 0; i < stops; i += 1) {
        await page.keyboard.press(key);
        expect(await focusInDrawer(page), `${key} ${i + 1}번째`).toBe(true);
      }
      await expect(close).toBeFocused();
    }
    // 스크립트로 초점을 옮기려 해도 뒤에 가린 토글은 초점을 받지 않는다.
    await page.getByTestId(`lang-toggle-${locale === 'ko' ? 'en' : 'ko'}`).evaluate((el: HTMLElement) => el.focus());
    expect(await focusInDrawer(page)).toBe(true);
    await expect(page.locator('html')).toHaveAttribute('lang', locale);

    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);
    await expect(trigger).toBeFocused();

    await page.keyboard.press('Space');
    await expect(close).toBeFocused();
    await page.keyboard.press('Space');
    await expect(drawer).toHaveCount(0);
    await expect(trigger).toBeFocused();

    await page.keyboard.press('Enter');
    await drawer.getByRole('link', { name: label.projects, exact: true }).press('Enter');
    await expect(page).toHaveURL(/\/projects$/);
    await expect(drawer).toHaveCount(0);
    await expect(trigger).toBeFocused();

    // 닫힌 뒤에는 언어 전환을 다시 쓸 수 있다.
    const other = locale === 'ko' ? 'en' : 'ko';
    await page.getByTestId(`lang-toggle-${other}`).press('Enter');
    await expect(page.locator('html')).toHaveAttribute('lang', other);
    tracker.assertClean();
  });
}

test('E2E 메뉴를 연 채 1440px로 넓히면 메뉴가 닫히고 머리글과 본문을 바로 쓴다', async ({ page }) => {
  const tracker = attachRuntimeErrorTracker(page);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/dashboard');
  await page.getByTestId('mobile-menu-button').press('Enter');
  await expect(page.getByTestId('mobile-nav-drawer')).toBeVisible();

  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page.getByTestId('mobile-nav-drawer')).toHaveCount(0);
  await expect(page.getByTestId('mobile-menu-button')).toBeHidden();
  await expect(page.locator('header a[href="/dashboard"]')).toBeFocused();
  await page.getByTestId('lang-toggle-en').click();
  const nav = page.getByRole('navigation', { name: 'Main navigation' });
  await nav.getByRole('link', { name: 'Projects', exact: true }).press('Enter');
  await expect(page).toHaveURL(/\/projects$/);

  await page.setViewportSize({ width: 375, height: 812 });
  await expect(page.getByTestId('mobile-nav-drawer')).toHaveCount(0);
  tracker.assertClean();
});

test('E2E 375px 메뉴 위에 이동 확인 창이 뜨면 Escape는 확인 창만 닫고, 버리고 이동하면 메뉴도 닫힌다', async ({ page, request }) => {
  const tracker = attachRuntimeErrorTracker(page);
  const url = await seedDocument(request);

  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/dashboard');
  await switchDemoUser(page, 'pm');
  await page.goto(url);
  const title = page.getByTestId('pdm-doc-edit-title');
  await title.fill('고친 제목');

  const trigger = page.getByTestId('mobile-menu-button');
  const drawer = page.getByTestId('mobile-nav-drawer');
  const confirm = page.getByTestId('unsaved-changes-modal');
  const link = drawer.getByRole('link', { name: '프로젝트', exact: true });
  await trigger.press('Enter');
  await link.press('Enter');
  await expect(page.getByTestId('unsaved-stay-btn')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(confirm).toHaveCount(0);
  await expect(drawer).toBeVisible();
  await expect(link).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(title).toHaveValue('고친 제목');

  await page.keyboard.press('Enter');
  await link.press('Enter');
  await page.getByTestId('unsaved-leave-btn').press('Enter');
  await expect(page).toHaveURL(/\/projects$/);
  await expect(confirm).toHaveCount(0);
  await expect(drawer).toHaveCount(0);
  await expect(trigger).toBeFocused();
  tracker.assertClean();
});

for (const locale of ['ko', 'en'] as const) {
  test(`E2E 이동 확인 창을 연 채 화면 폭이 바뀌어도 창을 닫으면 머리글로 초점이 가고 초안이 남는다 (${locale})`, async ({ page, request }) => {
    const tracker = attachRuntimeErrorTracker(page);
    const url = await seedDocument(request);
    const size = { narrow: { width: 375, height: 812 }, wide: { width: 1440, height: 900 } };
    await page.setViewportSize(size.narrow);
    await page.goto('/dashboard');
    await switchDemoUser(page, 'pm');
    await page.getByTestId(`lang-toggle-${locale}`).click();
    await page.goto(url);
    const title = page.getByTestId('pdm-doc-edit-title');
    await title.fill('고친 제목');

    const trigger = page.getByTestId('mobile-menu-button');
    const drawer = page.getByTestId('mobile-nav-drawer');
    const confirm = page.getByTestId('unsaved-changes-modal');
    const stay = page.getByTestId('unsaved-stay-btn');
    const home = page.locator('header a[href="/dashboard"]');
    for (const key of ['Escape', 'Enter']) {
      await page.setViewportSize(size.narrow);
      await trigger.press('Enter');
      await drawer.locator('a[href="/projects"]').press('Enter');
      await expect(stay).toBeFocused();
      await page.setViewportSize(size.wide);
      await expect(drawer).toHaveCount(0);
      await expect(stay).toBeFocused();
      await page.keyboard.press(key);
      await expect(confirm).toHaveCount(0);
      await expect(home).toBeFocused();
      await expect(title).toHaveValue('고친 제목');
    }

    // 반대로 넓은 화면의 옆 메뉴에서 연 뒤 좁아지면 옆 메뉴의 링크가 숨는다.
    await page.locator('aside a[href="/projects"]').press('Enter');
    await expect(stay).toBeFocused();
    await page.setViewportSize(size.narrow);
    await page.keyboard.press('Escape');
    await expect(confirm).toHaveCount(0);
    await expect(home).toBeFocused();
    await expect(title).toHaveValue('고친 제목');

    // 폭이 그대로면 전처럼 원래 링크로 돌아간다.
    await page.setViewportSize(size.wide);
    await page.locator('aside a[href="/projects"]').press('Enter');
    await expect(stay).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.locator('aside a[href="/projects"]')).toBeFocused();
    tracker.assertClean();
  });
}
