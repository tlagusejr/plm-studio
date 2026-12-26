import { writeFile } from 'node:fs/promises';
import { expect, test, type Page, type Route, type APIRequestContext } from '@playwright/test';
import type { BomDetail, Part, PdmScope } from '../src/api/types';
import { assertNoPageHorizontalOverflow, fetchDemoUsers, uniqueProjectCode } from './helpers';

async function createScope(request: APIRequestContext) {
  const users = await fetchDemoUsers(request);
  const response = await request.post('/api/v1/pdm/scopes', {
    headers: { 'X-Demo-User': 'pm' },
    data: { code: uniqueProjectCode('ROOT'), name: 'EBOM 두 창 E2E' },
  });
  expect(response.status(), await response.text()).toBe(201);
  const { id } = (await response.json()) as PdmScope;
  const base = `/api/v1/pdm/scopes/${id}`;
  const read = async <T>(suffix: string): Promise<T> => {
    const res = await request.get(base + suffix, { headers: { 'X-Demo-User': 'pm' } });
    expect(res.ok(), await res.text()).toBeTruthy();
    return res.json();
  };
  const headers = async (login: string) => ({
    'X-Demo-User': login, 'If-Match': `"${(await read<PdmScope>('')).scopeVersion}"`,
  });
  const write = async <T>(method: 'post' | 'put', suffix: string, data: unknown, login = 'engineer'): Promise<T> => {
    const res = await request[method](base + suffix, { headers: await headers(login), data });
    expect(res.ok(), await res.text()).toBeTruthy();
    return ((await res.json()) as { result: T }).result;
  };
  await write('put', `/members/${users.engineer.id}`, { role: 'EDITOR' }, 'pm');
  const part = (name: string, login = 'engineer') =>
    write<Part>('post', '/parts', { number: uniqueProjectCode('P'), name, unit: 'EA' }, login);
  const bomAt = async (bom: BomDetail) =>
    (await read<{ item: BomDetail }>(`/boms/${bom.id}?revisionId=${bom.revision.revisionId}`)).item;
  return { id, base, write, part, bomAt, read };
}

async function seed(request: APIRequestContext) {
  const scope = await createScope(request);
  const root = await scope.part('조립품');
  const bolt = await scope.part('볼트');
  const nut = await scope.part('너트');
  const washer = await scope.part('와셔');
  const create = (part: Part) => scope.write<BomDetail>('post', '/boms', {
    rootPartId: part.id, rootPartRevisionId: part.revision.revisionId,
  });
  const sub = await create(nut);
  const empty = await create(root);
  const path = '/boms/' + empty.id;
  const bom = await scope.write<BomDetail>('put', path, {
    rootPartRevisionId: root.revision.revisionId,
    lines: [bolt, nut].map((part, index) => ({
      sortNo: (index + 1) * 10, childPartId: part.id, childPartRevisionId: part.revision.revisionId,
      childBomRevisionId: index ? sub.revision.revisionId : null, quantity: index ? '7' : '2', unit: 'EA',
    })),
  });
  return { ...scope, path, bom, root, washer };
}

const quantity = (page: Page) => page.locator('input[name="quantity"]');
const select = (page: Page, name: string) => page.getByRole('treeitem').filter({ hasText: name }).first().press('Enter');
async function save(page: Page, url: string, status: number) {
  const response = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().endsWith(url));
  await page.getByTestId('bom-save-btn').press('Enter');
  const result = await response;
  expect(result.status(), await result.text()).toBe(status);
  return result;
}

for (const width of [1440, 375]) {
  test(`두 창의 EBOM 저장에서 상대 수량·비고·추가 행과 내 수량을 보존한다 (${width}px)`, async ({ page, context, request }, info) => {
    const { id, base, path, washer, bom, bomAt } = await seed(request);
    const other = await context.newPage();
    const url = base + path;
    for (const tab of [page, other]) {
      await tab.setViewportSize({ width, height: 900 });
      await tab.addInitScript(lang => {
        sessionStorage.setItem('plm_studio_demo_user', 'engineer');
        localStorage.setItem('plm_studio_locale', lang);
      }, width === 375 ? 'en' : 'ko');
      await tab.goto(`/pdm/bom?scope=${id}&bom=${bom.id}`);
      await select(tab, '볼트');
    }
    await quantity(page).fill('55');
    await other.locator('[name="note"]').fill('같은 행의 새 비고');
    await select(other, '너트');
    await quantity(other).fill('3.5');
    await other.locator('[name="note"]').fill('새 비고');
    await other.getByTestId('bom-add-line-btn').press('Enter');
    await other.getByTestId('pdm-bom-picker-part').selectOption(washer.id);
    await expect(other.getByTestId('pdm-bom-picker-revision')).toHaveValue(washer.revision.revisionId);
    await other.getByTestId('pdm-bom-picker-submit').press('Enter');
    const { result, scopeVersion } = await (await save(other, url, 200)).json();
    expect(result.lines).toHaveLength(3);
    const puts: unknown[] = [];
    page.on('request', r => {
      if (r.method() === 'PUT' && r.url().endsWith(url)) puts.push(r.postDataJSON());
    });
    await save(page, url, 409);
    await page.getByTestId('bom-conflict-rebase-btn').press('Enter');
    await expect(quantity(page)).toHaveValue('55');
    await assertNoPageHorizontalOverflow(page);
    await page.screenshot({ path: info.outputPath('kept.png'), fullPage: true });
    expect(puts).toHaveLength(1);
    const saved = await save(page, url, 200);
    expect(saved.request().headers()['if-match']).toBe('"' + scopeVersion + '"');
    await page.reload();
    const persisted = await bomAt(bom);
    const evidence = info.outputPath('put-and-reload.json');
    await writeFile(evidence, JSON.stringify({ result, puts, persisted }, null, 2));
    await info.attach('PUT and reload', { path: evidence, contentType: 'application/json' });
    expect(persisted.lines).toEqual([{ ...result.lines[0], quantity: '55' }, ...result.lines.slice(1)]);
    expect(puts[1]).toMatchObject({ rootPartRevisionId: bom.rootPartRevisionId, lines: [
      { lineKey: bom.lines[0].lineKey, quantity: '55', note: '같은 행의 새 비고' },
      { lineKey: bom.lines[1].lineKey, quantity: '3.5', note: '새 비고', childBomRevisionId: bom.lines[1].childBomRevisionId },
      { lineKey: result.lines[2].lineKey, childPartId: washer.id },
    ] });
  });
}

for (const width of [1440, 375]) {
  test(`재조회 실패·연속 충돌·수정 대상 소실 시 초안을 보호한다 (${width}px)`, async ({ page, request }, info) => {
    const { id, base, path, write, bom, washer, bomAt } = await seed(request);
    const url = base + path;
    const [bolt, nut] = bom.lines.map(({ lineKey, childPartId, childPartRevisionId, childBomRevisionId, quantity, unit, sortNo }) =>
      ({ lineKey, childPartId, childPartRevisionId, childBomRevisionId, quantity, unit, sortNo }));
    const update = (lines: unknown[]) => write<BomDetail>('put', path, { rootPartRevisionId: bom.rootPartRevisionId, lines });
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(lang => {
      sessionStorage.setItem('plm_studio_demo_user', 'engineer');
      localStorage.setItem('plm_studio_locale', lang);
    }, width === 375 ? 'en' : 'ko');
    await page.goto(`/pdm/bom?scope=${id}&bom=${bom.id}`);
    await select(page, '볼트');
    await quantity(page).fill('55');
    const capture = async (name: string) => {
      await assertNoPageHorizontalOverflow(page);
      await page.screenshot({ path: info.outputPath(name + '.png'), fullPage: true });
    };
    await capture('normal');
    await update([{ ...bolt, quantity: '4' }, { ...nut, sortNo: 5 }]);
    let failRead = true;
    await page.route('**' + url, route => {
      if (route.request().method() === 'GET' && failRead) {
        failRead = false;
        return route.fulfill({ status: 503, json: { code: 'UNAVAILABLE', message: '잠시 후 다시 조회하세요.' } });
      }
      return route.continue();
    });
    const rejected = page.waitForResponse(r => r.url().endsWith(url) && r.status() === 503);
    await save(page, url, 409);
    await rejected;
    await expect(page.getByTestId('bom-conflict-rebase-btn')).toHaveCount(0);
    await expect(quantity(page)).toHaveValue('55');
    await expect(page.getByTestId('bom-past-draft')).toHaveValue(/"quantity": "55"/);
    await capture('error');
    await page.getByTestId('bom-conflict-reload-btn').press('Enter');
    await expect(page.getByTestId('bom-overlaps')).toContainText(/“4”.*“55”/);
    await capture('overlap');
    await page.getByTestId('bom-conflict-rebase-btn').press('Enter');
    await expect(quantity(page)).toBeFocused();
    await expect(quantity(page)).toHaveValue('55');
    await update([{ ...bolt, quantity: '4', note: '두 번째' }, { ...nut, sortNo: 5, unit: 'kg' }]);
    await save(page, url, 409);
    await page.getByTestId('bom-conflict-rebase-btn').press('Enter');
    await expect(quantity(page)).toBeFocused();
    await expect(page.locator('[name="note"]')).toHaveValue('두 번째');
    await capture('recovered');
    const success = await save(page, url, 200);
    expect(success.request().postDataJSON().lines).toMatchObject([
      { lineKey: nut.lineKey, sortNo: 5, unit: 'kg' }, { lineKey: bolt.lineKey, note: '두 번째', quantity: '55' },
    ]);
    await expect(page.getByTestId('bom-dirty-badge')).toHaveCount(0);
    await expect(quantity(page)).toHaveValue('55');
    await quantity(page).fill('89');
    const replacement = { ...bolt, childPartId: washer.id, childPartRevisionId: washer.revision.revisionId };
    const changed = await update(width === 375 ? [nut, replacement] : [nut]);
    await save(page, url, 409);
    await expect(page.getByTestId('bom-merge-blocked')).toBeVisible();
    await expect(page.getByTestId('bom-conflict-rebase-btn')).toHaveCount(0);
    await expect(page.getByTestId('bom-save-btn')).toHaveCount(0);
    const copy = page.getByTestId('bom-past-draft');
    await copy.focus();
    await expect(copy).toHaveValue(/"quantity": "89"/);
    expect(await copy.evaluate((el: HTMLTextAreaElement) => el.selectionEnd - el.selectionStart)).toBe((await copy.inputValue()).length);
    await capture('copy');
    await page.getByTestId('pdm-bom-revision-select').selectOption(bom.revision.revisionId);
    await page.getByTestId('unsaved-stay-btn').press('Enter');
    await expect(copy).toHaveValue(/"quantity": "89"/);
    await page.getByTestId('bom-past-discard').press('Enter');
    await page.getByTestId('pdm-bom-discard-confirm').press('Enter');
    await expect(copy).toHaveCount(0);
    expect((await bomAt(bom)).lines).toEqual(changed.lines);
  });
}

for (const fixed of [false, true]) {
  test(`다른 창이 새 반복을 만든 뒤 409에서 상세·목록·이력을 함께 갱신한다 (${fixed ? '고정' : '최신'})`, async ({ page, request }) => {
    const { id, path, base, bom, write, root, bomAt } = await seed(request);
    const next = await write<Part>('post', '/parts/' + root.id + '/revisions', { change: 'NEW_ITERATION' });
    const a2 = next.revision.revisionId;
    await page.addInitScript(() => sessionStorage.setItem('plm_studio_demo_user', 'engineer'));
    await page.goto(`/pdm/bom?scope=${id}&bom=${bom.id}` + (fixed ? '&bomRev=' + bom.revision.revisionId : ''));
    await select(page, '볼트');
    await quantity(page).fill('55');
    const created = await write<BomDetail>('post', path + '/revisions', { change: 'NEW_ITERATION', rootPartRevisionId: a2 });
    await save(page, base + path, 409);
    const revisions = page.getByTestId('pdm-bom-revision-select');
    await expect(page.getByTestId('pdm-bom-row-' + bom.id)).toContainText('A.2');
    await expect(revisions.locator('option[value="latest"]')).toContainText('A.2');
    await expect(revisions.locator('option[value="' + created.revision.revisionId + '"]')).toContainText('A.2');
    await expect(revisions).toHaveValue(fixed ? bom.revision.revisionId : 'latest');
    if (fixed) {
      await expect(page.getByTestId('bom-past-draft')).toHaveValue(/"quantity": "55"/);
      await expect(page.getByTestId('bom-save-btn')).toHaveCount(0);
      await expect(page.getByTestId('bom-detail-readonly')).toContainText('2');
    } else {
      await page.getByTestId('bom-conflict-rebase-btn').press('Enter');
      const response = await save(page, base + path, 200);
      expect(response.request().postDataJSON().rootPartRevisionId).toBe(a2);
      expect((await bomAt(created)).lines[0].quantity).toBe('55');
    }
    expect((await bomAt(bom)).lines).toEqual(bom.lines);
  });
}

test('저장 응답 전 추가 입력은 저장한 원본을 기준으로 비교하고 다른 창의 수량과 삭제를 지킨다', async ({ page, request }) => {
  const { id, path, base, bom, write, bomAt } = await seed(request);
  const url = base + path;
  await page.addInitScript(() => sessionStorage.setItem('plm_studio_demo_user', 'engineer'));
  await page.goto(`/pdm/bom?scope=${id}&bom=${bom.id}`);
  await select(page, '볼트');
  await quantity(page).fill('10');
  let hold!: (route: Route) => void;
  const delayed = new Promise<Route>(resolve => { hold = resolve; });
  await page.route('**' + url, route => hold(route), { times: 1 });
  await page.getByTestId('bom-save-btn').press('Enter');
  const put = await delayed;
  const response = await put.fetch();
  expect(response.status()).toBe(200);
  const note = page.locator('[name="note"]');
  await note.fill('응답 대기 중');
  await put.fulfill({ response });
  const { scopeVersion } = await response.json();
  await expect(page.getByTestId('bom-base-version')).toContainText('v' + scopeVersion);
  await expect(note).toBeFocused();
  await expect(note).toHaveValue('응답 대기 중');
  const [bolt] = put.request().postDataJSON().lines;
  await write('put', path, { rootPartRevisionId: bom.rootPartRevisionId, lines: [{ ...bolt, quantity: '13' }] });
  await save(page, url, 409);
  await page.getByTestId('bom-conflict-rebase-btn').press('Enter');
  await expect(quantity(page)).toHaveValue('13');
  await expect(note).toHaveValue('응답 대기 중');
  const saved = await save(page, url, 200);
  expect(saved.request().postDataJSON().lines).toEqual([{ ...bolt, quantity: '13', note: '응답 대기 중' }]);
  expect((await bomAt(bom)).lines).toMatchObject([{ quantity: '13', note: '응답 대기 중' }]);
});
