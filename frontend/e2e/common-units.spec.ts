import { expect, test, type Page } from '@playwright/test';
import { assertNoPageHorizontalOverflow, attachRuntimeErrorTracker, uniqueProjectCode } from './helpers';

async function openCodes(page: Page) {
  await page.addInitScript(() => sessionStorage.setItem('plm_studio_demo_user', 'admin'));
  await page.goto('/admin/codes');
  await page.getByTestId('code-group-UNIT_OF_MEASURE').click();
  await expect(page.getByTestId('code-item-create-btn')).toBeEnabled();
}

async function openParts(page: Page) {
  await page.addInitScript(() => sessionStorage.setItem('plm_studio_demo_user', 'pm'));
  await page.goto('/pdm/parts');
  await page.getByTestId('pdm-open-create-scope-btn').click();
  const scope = uniqueProjectCode('UNIT');
  await page.getByTestId('pdm-scope-code-input').fill(scope);
  await page.getByTestId('pdm-scope-name-input').fill('단위 확인');
  await page.getByTestId('pdm-create-scope-submit').click();
  await expect(page.getByTestId('pdm-scope-summary')).toContainText(scope);
  await expect(page.getByTestId('pdm-open-create-part-btn')).toBeEnabled();
}

async function createPart(page: Page, number: string, unit: string) {
  const [created] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/parts')),
    page.getByTestId('pdm-create-part-submit').press('Enter'),
  ]);
  expect(created.status()).toBe(201);
  expect(created.request().postDataJSON()).toEqual({ number, name: '검증 품목', description: null, unit });
  await expect(page.getByTestId('pdm-part-edit-unit')).toHaveValue(unit);
  const fixed = new URL(page.url());
  fixed.searchParams.set('revision', (await created.json()).result.revision.revisionId);
  await page.goto(fixed.href);
  await expect(page.getByTestId('pdm-part-show-latest-btn')).toBeVisible();
  await expect(page.getByTestId('pdm-part-edit-unit')).toHaveValue(unit);
}

for (const width of [1440, 375]) {
  test(`공통 단위의 연속 충돌을 해결하고 다른 사용자가 추천을 골라 품목을 만든다 (${width}px)`, async ({ page, context }, info) => {
    const code = uniqueProjectCode('U');
    const viewport = { width, height: 900 };
    await page.setViewportSize(viewport);
    const errors = attachRuntimeErrorTracker(page);
    await openCodes(page);
    const edit = (tab: Page) => tab.getByTestId(`code-item-edit-${code}`);
    const submit = (tab: Page) => tab.getByTestId('code-editor-submit').press('Enter');
    const row = page.getByTestId(`code-item-row-${code}`);
    await page.getByTestId('code-item-create-btn').press('Enter');
    await page.getByTestId('code-editor-code').fill(code.toLowerCase());
    await page.getByTestId('code-editor-nameKo').fill('묶음');
    await page.getByTestId('code-editor-nameEn').fill('Bundle');
    await page.getByTestId('code-editor-sortOrder').fill('-2147483648');
    await submit(page);
    await expect(row).toContainText('-2147483648');
    await edit(page).press('Enter');
    await page.getByTestId('code-editor-nameKo').fill('상자');
    await page.getByTestId('code-editor-sortOrder').fill('2147483647');

    const rival = await context.newPage();
    await openCodes(rival);
    const versions: string[] = [];
    page.on('request', (req) => {
      if (req.method() === 'PUT' && req.url().includes('/UNIT_OF_MEASURE/items/')) versions.push(req.headers()['if-match']);
    });
    for (const [index, name] of ['포장', '묶음'].entries()) {
      await edit(rival).click();
      await rival.getByTestId('code-editor-nameKo').fill(name);
      await submit(rival);
      await expect(rival.getByTestId(`code-item-row-${code}`)).toContainText(name);
      await submit(page);
      await page.getByTestId('stale-reload-btn').press('Enter');
      await expect(page.getByTestId('code-editor-latest')).toContainText(name);
      await expect(page.getByTestId('code-editor-nameKo')).toHaveValue('상자');
      expect(versions).toHaveLength(index + 1);
    }
    await assertNoPageHorizontalOverflow(page);
    await page.screenshot({ path: info.outputPath('conflict.png') });
    await submit(page);
    await expect(row).toContainText('2147483647');
    expect(versions).toEqual(['"0"', '"1"', '"2"']);
    await rival.close();

    const parts = await context.newPage();
    const partErrors = attachRuntimeErrorTracker(parts);
    await parts.setViewportSize(viewport);
    await openParts(parts);
    await parts.getByTestId('pdm-open-create-part-btn').press('Enter');
    await parts.getByTestId('pdm-part-number-input').fill(code);
    await parts.getByTestId('pdm-part-name-input').fill('검증 품목');
    const input = parts.getByTestId('pdm-part-unit-input');
    const select = parts.getByRole('combobox', { name: '추천 단위' });
    await expect(select).toContainText(`${code} · 상자`);
    await expect(input).toHaveValue('EA');
    await input.press('Tab');
    await expect(select).toBeFocused();
    let writes = 0;
    parts.on('request', (req) => {
      if (req.method() === 'POST' && req.url().endsWith('/parts')) writes++;
    });
    await parts.keyboard.press('Alt+ArrowDown');
    await parts.keyboard.type(code);
    await parts.keyboard.press('Enter');
    await expect(input).toHaveValue(code);
    await assertNoPageHorizontalOverflow(parts);
    await parts.screenshot({ path: info.outputPath('unit.png') });
    expect(writes).toBe(0);
    await createPart(parts, code, code);

    await page.getByTestId(`code-item-toggle-${code}`).click();
    await expect(row.getByText('비활성', { exact: true })).toBeVisible();
    await parts.reload();
    await expect(parts.getByTestId('pdm-part-edit-unit')).toHaveValue(code);
    const refreshed = parts.waitForResponse((r) => r.url().endsWith('/codes/UNIT_OF_MEASURE') && r.ok());
    await parts.getByTestId('pdm-open-create-part-btn').click();
    const { items } = await (await refreshed).json();
    expect(items).not.toContainEqual(expect.objectContaining({ code }));
    await expect(parts.getByText('추천 단위를 불러오는 중입니다.', { exact: false })).toHaveCount(0);
    await expect(select.locator(`option[value="${code}"]`)).toHaveCount(0);
    errors.assertClean();
    partErrors.assertClean();
  });
}

test('추천이 비었거나 조회에 실패해도 직접 입력한 소문자 단위를 저장한다', async ({ page }) => {
  await openParts(page);
  for (const status of [200, 404, 500]) {
    await page.route('**/api/v1/codes/UNIT_OF_MEASURE', (route) => route.fulfill({
      status, json: status === 200 ? { items: [] } : { code: status === 404 ? 'NOT_FOUND' : 'INTERNAL_ERROR' },
    }));
    await page.getByTestId('pdm-open-create-part-btn').click();
    await expect(page.getByText(/직접 입력하세요/)).toBeVisible();
    const number = uniqueProjectCode('P');
    await page.getByTestId('pdm-part-number-input').fill(number);
    await page.getByTestId('pdm-part-name-input').fill('검증 품목');
    await page.getByTestId('pdm-part-unit-input').fill('  kg  ');
    await createPart(page, number, 'kg');
    await page.unroute('**/api/v1/codes/UNIT_OF_MEASURE');
  }
});

for (const width of [1440, 375]) {
  test(`다른 탭의 언어가 달라도 현재 탭 언어로 단위를 선택하고 저장한다 (${width}px)`, async ({ page, context, request }, info) => {
    const code = uniqueProjectCode('LANG');
    const created = await request.post('/api/v1/admin/code-groups/UNIT_OF_MEASURE/items', {
      headers: { 'X-Demo-User': 'admin' },
      data: { code, nameKo: '묶음', nameEn: 'Bundle', active: true, sortOrder: 1, extraJson: null },
    });
    expect(created.ok()).toBeTruthy();
    await page.setViewportSize({ width, height: 900 });
    await openParts(page);
    const other = await context.newPage();
    await other.addInitScript(() => sessionStorage.setItem('plm_studio_demo_user', 'pm'));
    await other.goto('/pdm/parts');
    const switchTo = async (tab: Page, lang: string) => {
      await tab.getByTestId(`lang-toggle-${lang}`).click();
      await expect(tab.locator('html')).toHaveAttribute('lang', lang);
    };
    for (const [lang, alternate, name] of [['en', 'ko', 'Bundle'], ['ko', 'en', '묶음']]) {
      await switchTo(page, lang);
      await switchTo(other, lang);
      await switchTo(other, alternate);
      await expect(page.getByTestId(`lang-toggle-${lang}`)).toHaveAttribute('aria-pressed', 'true');
      await page.getByTestId('pdm-open-create-part-btn').press('Enter');
      const number = uniqueProjectCode('P');
      await page.getByTestId('pdm-part-number-input').fill(number);
      await page.getByTestId('pdm-part-name-input').fill('검증 품목');
      const select = page.getByRole('combobox', { name: '추천 단위' });
      await expect(select.locator(`option[value="${code}"]`)).toHaveText(`${code} · ${name}`);
      await select.selectOption(code);
      await expect(page.getByTestId('pdm-part-unit-input')).toHaveValue(code);
      await assertNoPageHorizontalOverflow(page);
      await page.screenshot({ path: info.outputPath(`unit-${lang}.png`) });
      await createPart(page, number, code);
    }
  });
}
