import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import type { BomDetail, Eco, Ecr, Part, PdmDocument } from '../src/api/types';
import {
  assertNoPageHorizontalOverflow,
  attachRuntimeErrorTracker,
  fetchDemoUsers,
  switchDemoUser,
  uniqueProjectCode,
  waitForFontsAndIdle,
} from './helpers';

/** 이 테스트만 쓰는 범위에 engineer가 소유한 대상을 화면마다 두 개씩 만든다. */
async function seed(request: APIRequestContext) {
  const users = await fetchDemoUsers(request);
  const created = await request.post('/api/v1/pdm/scopes', {
    headers: { 'X-Demo-User': 'pm' },
    data: { code: uniqueProjectCode('KEEP'), name: `이동 확인 E2E 범위 ${uniqueProjectCode('S')}` },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  const base = `/api/v1/pdm/scopes/${id}`;
  const write = async <T>(method: 'post' | 'put', suffix: string, data: unknown, login = 'engineer'): Promise<T> => {
    const scope = await request.get(base, { headers: { 'X-Demo-User': 'pm' } });
    const { scopeVersion } = (await scope.json()) as { scopeVersion: number };
    const res = await request[method](`${base}${suffix}`, {
      headers: { 'X-Demo-User': login, 'If-Match': `"${scopeVersion}"` },
      data,
    });
    expect(res.ok(), `${method} ${suffix}: ${await res.text()}`).toBeTruthy();
    return ((await res.json()) as { result: T }).result;
  };
  await write('put', `/members/${users.engineer.id}`, { role: 'EDITOR' }, 'pm');
  await write('put', `/members/${users.viewer.id}`, { role: 'VIEWER' }, 'pm');
  const addPart = () => write<Part>('post', '/parts', { number: `P-${uniqueProjectCode('P')}`, name: '이동 확인 품목', unit: 'EA' });
  const parts = [await addPart(), await addPart()];
  const twice = async <T extends { id: string }>(suffix: string, body: () => object) => [
    await write<T>('post', suffix, body()),
    await write<T>('post', suffix, body()),
  ];
  const documents = await twice<PdmDocument>('/documents', () => ({ number: `DOC-${uniqueProjectCode('D')}`, title: '이동 확인 문서' }));
  const ecrs = await twice<Ecr>('/ecrs', () => ({ number: `ECR-${uniqueProjectCode('R')}`, title: '이동 확인 ECR', reason: '확인' }));
  const ecos = await twice<Eco>('/ecos', () => ({ number: `ECO-${uniqueProjectCode('E')}`, title: '이동 확인 ECO' }));
  const child = await addPart();
  const boms: BomDetail[] = [];
  for (const root of parts) {
    const rootPartRevisionId = root.revision.revisionId;
    const bom = await write<BomDetail>('post', '/boms', { rootPartId: root.id, rootPartRevisionId, usage: 'EBOM' });
    boms.push(
      await write<BomDetail>('put', `/boms/${bom.id}`, {
        rootPartRevisionId,
        lines: [
          { lineKey: null, sortNo: 10, childPartId: child.id, childPartRevisionId: child.revision.revisionId, quantity: '2', unit: 'EA' },
        ],
      }),
    );
  }
  return { id, parts, documents, ecrs, ecos, boms, child, addPart };
}

/** 주소가 먼저 바뀌므로 고른 대상의 화면이 그려질 때까지 기다린다. */
const shown = (page: Page, row: string) => expect(page.getByTestId(row)).toHaveAttribute('aria-current', 'true');
const dialog = (page: Page) => page.getByTestId('unsaved-changes-modal');

for (const width of [1440, 375]) {
  test(`E2E-UNSAVED-01 다섯 화면에서 뒤로 가기와 목록 이동을 키보드로 멈추고 버릴 수 있다 (${width}px)`, async ({ page, request }, testInfo) => {
    const tracker = attachRuntimeErrorTracker(page);
    await page.setViewportSize({ width, height: 900 });
    const data = await seed(request);
    const writes: string[] = [];
    page.on('request', (req) => {
      if (req.method() !== 'GET') writes.push(`${req.method()} ${req.url()}`);
    });
    await page.goto('/dashboard');
    await switchDemoUser(page, 'engineer');

    const screens: Array<{ path: string; param: string; row: string; ids: string[]; input: () => Locator; value: string }> = [
      { path: 'parts', param: 'part', row: 'pdm-part-row-', ids: data.parts.map((p) => p.id), input: () => page.getByTestId('pdm-part-edit-name'), value: '고친 이름' },
      { path: 'documents', param: 'doc', row: 'pdm-doc-row-', ids: data.documents.map((d) => d.id), input: () => page.getByTestId('pdm-doc-edit-title'), value: '고친 제목' },
      { path: 'ecr', param: 'ecr', row: 'pdm-ecr-row-', ids: data.ecrs.map((e) => e.id), input: () => page.getByTestId('pdm-ecr-edit-title'), value: '고친 요청' },
      { path: 'eco', param: 'eco', row: 'pdm-eco-row-', ids: data.ecos.map((e) => e.id), input: () => page.getByTestId('pdm-eco-edit-title'), value: '고친 변경' },
      { path: 'bom', param: 'bom', row: 'pdm-bom-row-', ids: data.boms.map((b) => b.id), input: () => page.getByLabel(/^수량/), value: '7' },
    ];
    for (const { path, param, row, ids, input, value } of screens) {
      const url = (id: string) => `/pdm/${path}?scope=${data.id}&${param}=${id}`;
      const at = (id: string) => new RegExp(`${param}=${id}$`);
      await page.goto(url(ids[1]));
      await page.getByTestId(`${row}${ids[0]}`).click();
      await expect(page).toHaveURL(at(ids[0]));
      await shown(page, `${row}${ids[0]}`);
      if (path === 'bom') await page.getByTestId('bom-tree').getByText(data.child.number).click();
      await input().fill(value);

      // 뒤로 가기: 묻는 동안에도 주소가 그대로이고, Enter로 계속 편집한다.
      await page.goBack({ waitUntil: 'commit' }).catch(() => null);
      await expect(dialog(page)).toBeVisible();
      await expect(page.getByTestId('unsaved-stay-btn')).toBeFocused();
      await expect(page).toHaveURL(at(ids[0]));
      if (path === 'parts' || path === 'bom') {
        await waitForFontsAndIdle(page);
        await assertNoPageHorizontalOverflow(page);
        const box = (await dialog(page).locator('> div').boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(width);
        await page.screenshot({ path: testInfo.outputPath(`unsaved-${path}-${width}.png`) });
      }
      await page.keyboard.press('Enter');
      await expect(dialog(page)).toHaveCount(0);
      await expect(input()).toBeFocused();
      await expect(input()).toHaveValue(value);
      await expect(page).toHaveURL(at(ids[0]));

      // 목록: 키보드로 고르고, Tab으로 버리고 이동을 골라야 옮긴다.
      await page.getByTestId(`${row}${ids[1]}`).focus();
      await page.keyboard.press('Enter');
      await expect(page.getByTestId('unsaved-stay-btn')).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(page.getByTestId('unsaved-leave-btn')).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(page).toHaveURL(at(ids[1]));
      await expect(dialog(page)).toHaveCount(0);

      // 버린 뒤에는 기록을 오가도 묻지 않는다.
      await page.goBack();
      await expect(page).toHaveURL(at(ids[0]));
      await expect(dialog(page)).toHaveCount(0);
    }
    expect(writes).toEqual([]);
    tracker.assertClean();
  });
}

test('E2E-UNSAVED-02 메뉴, 범위, 사용자, 새로고침도 묻고, 충돌 안내와 겹치지 않으며, 저장한 뒤에는 묻지 않는다', async ({ page, request }, testInfo) => {
  const tracker = attachRuntimeErrorTracker(page);
  const data = await seed(request);
  const other = await seed(request);
  await page.goto('/dashboard');
  await switchDemoUser(page, 'engineer');
  const url = `/pdm/parts?scope=${data.id}&part=${data.parts[0].id}`;
  await page.goto(url);
  const name = page.getByTestId('pdm-part-edit-name');
  await name.fill('지키는 이름');
  const stay = async () => {
    await expect(dialog(page)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toHaveCount(0);
    await expect(page).toHaveURL(url);
    await expect(name).toHaveValue('지키는 이름');
  };

  await page.getByRole('link', { name: '대시보드' }).click();
  await stay();
  await page.getByTestId('pdm-scope-select').selectOption(other.id);
  await stay();
  await expect(page.getByTestId('pdm-scope-select')).toHaveValue(data.id);
  await page.getByTestId('demo-user-select').selectOption('viewer');
  await stay();
  await expect(page.getByTestId('demo-user-select')).toHaveValue('engineer');

  const [prompt] = await Promise.all([page.waitForEvent('dialog'), page.evaluate(() => setTimeout(() => window.location.reload(), 0))]);
  expect(prompt.type()).toBe('beforeunload');
  await prompt.dismiss();
  await expect(name).toHaveValue('지키는 이름');

  // 다른 사용자가 범위를 바꿔 저장이 409로 거절된 뒤에도 창은 하나이고, 충돌 안내와 초안이 남는다.
  await data.addPart();
  await page.getByTestId('pdm-part-save-btn').click();
  await expect(page.getByTestId('pdm-conflict-rebase-btn')).toBeEnabled();
  await page.getByTestId(`pdm-part-row-${data.parts[1].id}`).click();
  await expect(page.getByRole('dialog')).toHaveCount(1);
  await page.screenshot({ path: testInfo.outputPath('unsaved-over-conflict.png') });
  await stay();
  await expect(page.getByTestId('pdm-conflict-notice')).toBeVisible();

  await page.getByTestId('pdm-conflict-rebase-btn').click();
  await page.getByTestId('pdm-part-save-btn').click();
  await expect(page.getByTestId('pdm-part-dirty-indicator')).toHaveCount(0);
  await page.getByTestId(`pdm-part-row-${data.parts[1].id}`).click();
  await expect(page).toHaveURL(new RegExp(`part=${data.parts[1].id}`));
  await shown(page, `pdm-part-row-${data.parts[1].id}`);
  await expect(dialog(page)).toHaveCount(0);

  await name.fill('버릴 이름');
  await page.getByTestId('demo-user-select').selectOption('viewer');
  await page.getByTestId('unsaved-leave-btn').click();
  await expect(page.getByTestId('demo-user-select')).toHaveValue('viewer');
  await expect(page).not.toHaveURL(/part=/);
  await expect(page.getByText('버릴 이름')).toHaveCount(0);
  await page.reload();
  await expect(page.getByTestId('pdm-parts-page')).toBeVisible();
  tracker.assertClean();
});
