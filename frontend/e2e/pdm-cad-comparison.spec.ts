import { expect, test, type APIRequestContext } from '@playwright/test';
import type { BomDetail, Part, PdmScope } from '../src/api/types';
import {
  assertNoPageHorizontalOverflow,
  attachRuntimeErrorTracker,
  fetchDemoUsers,
  switchDemoUser,
  uniqueProjectCode,
  waitForFontsAndIdle,
} from './helpers';

/** 테스트 전용 새 범위. 쓰기마다 최신 scopeVersion을 읽어 If-Match로 보낸다. */
async function createScope(request: APIRequestContext) {
  const users = await fetchDemoUsers(request);
  const created = await request.post('/api/v1/pdm/scopes', {
    headers: { 'X-Demo-User': 'pm' },
    data: { code: uniqueProjectCode('CAD'), name: `CAD 비교 E2E ${uniqueProjectCode('S')}` },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  const base = `/api/v1/pdm/scopes/${id}`;
  const read = async <T>(suffix: string): Promise<T> => {
    const res = await request.get(`${base}${suffix}`, { headers: { 'X-Demo-User': 'pm' } });
    expect(res.ok(), await res.text()).toBeTruthy();
    return (await res.json()) as T;
  };
  const write = async <T>(method: 'post' | 'put', suffix: string, data: unknown, login = 'engineer'): Promise<T> => {
    const { scopeVersion } = await read<{ scopeVersion: number }>('');
    const res = await request[method](`${base}${suffix}`, {
      headers: { 'X-Demo-User': login, 'If-Match': `"${scopeVersion}"` },
      data,
    });
    expect(res.ok(), `${method} ${suffix}: ${await res.text()}`).toBeTruthy();
    return ((await res.json()) as { result: T }).result;
  };
  await write('put', `/members/${users.engineer.id}`, { role: 'EDITOR' }, 'pm');
  await write('put', `/members/${users.viewer.id}`, { role: 'VIEWER' }, 'pm');
  return { id, read, write };
}

const SHOWN = ['QUANTITY_DIFFERENCE', 'UNIT_DIFFERENCE', 'CAD_ONLY', 'EBOM_ONLY', 'DUPLICATE'];

test('E2E-11 내보낸 CAD 목록 선택 → EBOM 개정과 비교 → 낡은 버전 거절과 다시 비교, BOM은 그대로', async ({ page, request }) => {
  const tracker = attachRuntimeErrorTracker(page);
  const scope = await createScope(request);
  const suffix = uniqueProjectCode('C');
  const part = (name: string) => scope.write<Part>('post', '/parts', { number: `${name}-${suffix}`, name: `합성 ${name}`, unit: 'EA' });
  const root = await part('ROOT');
  const children = [await part('PLATE'), await part('BOLT'), await part('SEAL'), await part('LABEL'), await part('WASHER')];
  const rootPartRevisionId = root.revision.revisionId;
  const empty = await scope.write<BomDetail>('post', '/boms', { rootPartId: root.id, rootPartRevisionId });
  const bom = await scope.write<BomDetail>('put', `/boms/${empty.id}`, {
    rootPartRevisionId,
    lines: children.map((child, index) => ({
      lineKey: null,
      sortNo: (index + 1) * 10,
      childPartId: child.id,
      childPartRevisionId: child.revision.revisionId,
      quantity: ['2', '8', '1500', '1', '8'][index],
      unit: 'EA',
    })),
  });
  const csv = [
    'Part Number,Quantity,Unit,Material',
    `PLATE-${suffix},2.000,EA,Steel`,
    `BOLT-${suffix},6,ea,Steel`,
    `SEAL-${suffix},1.5,M,Rubber`,
    `COVER-${suffix},1,EA,Steel`,
    `WASHER-${suffix},4,EA,Steel`,
    // 품번은 대문자 표준형으로 묶으므로 대소문자만 다른 반복도 중복이다.
    `washer-${suffix.toLowerCase()},4,EA,Steel`,
  ].join('\n');
  const saved = () => scope.read<{ scopeVersion: number }>(`/boms/${bom.id}`);
  const before = await saved();

  await page.goto('/dashboard');
  await switchDemoUser(page, 'viewer');
  await page.goto(`/pdm/bom?scope=${scope.id}&bom=${bom.id}&bomRev=${bom.revision.revisionId}`);
  await waitForFontsAndIdle(page);
  await page.getByTestId('pdm-bom-cad-compare-btn').click();
  await expect(page.getByTestId('cad-compare-target')).toContainText('A.1');
  await page.getByTestId('cad-compare-file-input').setInputFiles({ name: 'cad.csv', mimeType: 'text/csv', buffer: Buffer.from(csv, 'utf-8') });
  await expect(page.getByTestId('cad-compare-partNumber')).toHaveValue('0');
  const compare = async () => {
    const [response] = await Promise.all([
      page.waitForResponse((res) => res.request().method() === 'POST' && res.url().endsWith('/cad-comparison')),
      page.getByTestId('cad-compare-run').click(),
    ]);
    return response;
  };
  const compared = await compare();
  expect(compared.status(), await compared.text()).toBe(200);
  const sent = compared.request().postDataJSON() as { bomRevisionId: string; rows: Array<Record<string, unknown>> };
  expect(sent.bomRevisionId).toBe(bom.revision.revisionId);
  expect(sent.rows).toHaveLength(6);
  // 쓰지 않는 열은 서버로 보내지 않는다.
  expect(Object.keys(sent.rows[0]).sort()).toEqual(['partNumber', 'quantity', 'rowNumber', 'unit']);

  await expect(page.getByTestId('cad-compare-summary')).toContainText(/6.*5.*1/);
  const groups = page.getByTestId('cad-compare-group');
  await expect(groups).toHaveCount(5);
  for (const status of SHOWN) await expect(page.locator(`[data-testid="cad-compare-group"][data-status="${status}"]`)).toHaveCount(1);
  const duplicate = page.locator('[data-testid="cad-compare-group"][data-status="DUPLICATE"]');
  await expect(duplicate).toContainText(`WASHER-${suffix}`);
  // 두 행의 수량을 그대로 보이고 EBOM의 8과 맞추려고 합산하지 않는다.
  await expect(duplicate.getByText(/^4 EA$/)).toHaveCount(2);
  expect(await saved()).toEqual(before);

  // 범위가 바뀌면 결과를 보이지 않는다. 창 안에서 같은 개정을 다시 조회하면 파일과 열 선택이 남고, 사용자가 눌러야 비교한다.
  await scope.write('post', '/parts', { number: `LATER-${suffix}`, name: '다른 변경', unit: 'EA' });
  expect((await compare()).status()).toBe(409);
  await expect(page.getByTestId('cad-compare-stale')).toBeVisible();
  await expect(page.getByTestId('cad-compare-result')).toHaveCount(0);
  await page.getByTestId('cad-compare-refresh').click();
  await expect(page.getByTestId('cad-compare-stale')).toHaveCount(0);
  await expect(page.getByTestId('cad-compare-target')).toContainText('A.1');
  await expect(page.getByTestId('cad-compare-file-name')).toContainText('cad.csv');
  await expect(page.getByTestId('cad-compare-partNumber')).toHaveValue('0');
  await expect(page.getByTestId('cad-compare-run')).toBeEnabled();
  await expect(page.getByTestId('cad-compare-result')).toHaveCount(0);
  expect((await compare()).status()).toBe(200);
  await expect(groups).toHaveCount(5);
  await page.setViewportSize({ width: 375, height: 812 });
  await assertNoPageHorizontalOverflow(page);
  expect(await saved()).toEqual({ ...before, scopeVersion: before.scopeVersion + 1 });
  tracker.assertClean();
});

interface Created {
  id: string;
  revision: { revisionId: string };
}

/** 같은 부품을 같은 순서와 수량으로 두 번 넣은 EBOM을 만든다. */
async function seed(request: APIRequestContext) {
  const pm = { 'X-Demo-User': 'pm' };
  const created = await request.post('/api/v1/pdm/scopes', { headers: pm, data: { code: uniqueProjectCode('CAD'), name: 'CAD 비교 E2E' } });
  expect(created.status(), await created.text()).toBe(201);
  const scope = (await created.json()) as PdmScope;
  const base = `/api/v1/pdm/scopes/${scope.id}`;
  let version = scope.scopeVersion;
  const send = async (method: 'POST' | 'PUT', path: string, data: unknown): Promise<Created> => {
    const response = await request.fetch(`${base}${path}`, { method, headers: { ...pm, 'If-Match': `"${version}"` }, data });
    expect(response.ok(), await response.text()).toBeTruthy();
    const body = (await response.json()) as { scopeVersion: number; result: Created };
    version = body.scopeVersion;
    return body.result;
  };
  const part = (number: string) => send('POST', '/parts', { number, name: number, unit: 'EA' });
  const root = await part('CAD-ROOT');
  const child = await part('CAD-CHILD');
  const bom = await send('POST', '/boms', { rootPartId: root.id, rootPartRevisionId: root.revision.revisionId });
  const line = { sortNo: 10, childPartId: child.id, childPartRevisionId: child.revision.revisionId, quantity: '1', unit: 'EA' };
  await send('PUT', `/boms/${bom.id}`, { rootPartRevisionId: root.revision.revisionId, lines: [line, line] });
  return { url: `/pdm/bom?scope=${scope.id}&bom=${bom.id}`, changeScope: () => part(`OTHER-${uniqueProjectCode('P')}`) };
}

// 12번째와 14번째 열이 품번과 수량이고 나머지 이름은 비었거나 겹친다.
const WIDE = [
  ['Item', '', 'Note', 'Note', '', 'F', 'G', 'H', 'I', 'J', 'K', 'Part Number', 'M', 'Qty'],
  ['1', '', 'x', 'y', '', '', '', '', '', '', '', 'cad-child', '', '2'],
].map((cells) => cells.join(',')).join('\n');

for (const { locale, theme, width } of [
  { locale: 'ko', theme: 'light', width: 375 },
  { locale: 'en', theme: 'dark', width: 375 },
  { locale: 'ko', theme: 'dark', width: 1440 },
  { locale: 'en', theme: 'light', width: 1440 },
] as const) {
  test(`E2E CAD 비교는 범위가 바뀐 뒤에도 파일을 두고 다시 비교한다 (${locale}, ${theme}, ${width}px)`, async ({ page, request }) => {
    const { url, changeScope } = await seed(request);
    const tracker = attachRuntimeErrorTracker(page);
    await page.addInitScript((value) => localStorage.setItem('plm_studio_theme', value), theme);
    await page.setViewportSize({ width, height: 812 });
    await page.goto(url);
    await page.getByTestId(`lang-toggle-${locale}`).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);

    await page.getByTestId('pdm-bom-cad-compare-btn').click();
    await page.getByTestId('cad-compare-file-input').setInputFiles({ name: 'cad.csv', mimeType: 'text/csv', buffer: Buffer.from(WIDE) });
    await expect(page.getByTestId('cad-compare-preview-column-12')).toContainText(locale === 'ko' ? '품번' : 'Part number');
    await expect(page.getByTestId('cad-compare-preview-column-14')).toContainText(locale === 'ko' ? '수량' : 'Quantity');

    // 미리보기 표는 창을 넓히지 않고 안에서 키보드로 가로로 움직인다.
    const scroller = page.getByTestId('cad-compare-preview').getByRole('region');
    await scroller.focus();
    await page.keyboard.press('ArrowRight');
    await expect.poll(() => scroller.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
    await assertNoPageHorizontalOverflow(page);

    await changeScope();
    await page.getByTestId('cad-compare-run').click();
    await expect(page.getByTestId('cad-compare-stale')).toBeVisible();
    await page.getByTestId('cad-compare-refresh').click();
    await expect(page.getByTestId('cad-compare-outdated')).toBeVisible();
    await expect(page.getByTestId('cad-compare-file-name')).toContainText('cad.csv');
    await expect(page.getByTestId('cad-compare-result')).toHaveCount(0);

    await page.getByTestId('cad-compare-run').click();
    const group = page.getByTestId('cad-compare-group');
    await expect(group).toHaveAttribute('data-status', 'DUPLICATE');
    await expect(group).toContainText('cad-child');
    await expect(group.getByRole('list', { name: 'EBOM' }).getByRole('listitem')).toHaveCount(2);
    await assertNoPageHorizontalOverflow(page);
    tracker.assertClean();
  });
}
