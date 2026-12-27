import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import type { Approval, BomDetail, Eco, MbomSourceDiff, Part, PdmItemResponse } from '../src/api/types';
import {
  assertNoPageHorizontalOverflow,
  attachRuntimeErrorTracker,
  fetchDemoUsers,
  switchDemoUser,
  uniqueProjectCode,
  waitForFontsAndIdle,
} from './helpers';

/** 테스트마다 새 범위를 만들어 다른 자료에 기대지 않는다. 쓰기마다 최신 scopeVersion을 읽어 보낸다. */
async function createScope(request: APIRequestContext) {
  const users = await fetchDemoUsers(request);
  const created = await request.post('/api/v1/pdm/scopes', {
    headers: { 'X-Demo-User': 'pm' },
    data: { code: uniqueProjectCode('MBM'), name: `MBOM E2E ${uniqueProjectCode('S')}` },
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
  for (const [login, role] of [
    ['engineer', 'EDITOR'],
    ['qa', 'APPROVER'],
    ['viewer', 'VIEWER'],
  ] as const) {
    await write('put', `/members/${users[login].id}`, { role }, 'pm');
  }
  const approve = async (approvalId: string) => {
    const found = await request.get(`/api/v1/approvals/${approvalId}`, { headers: { 'X-Demo-User': 'qa' } });
    const { projectVersion } = (await found.json()) as Approval;
    const res = await request.post(`/api/v1/approvals/${approvalId}/approve`, {
      headers: { 'X-Demo-User': 'qa', 'If-Match': `"${projectVersion}"` },
      data: {},
    });
    expect(res.ok(), await res.text()).toBeTruthy();
  };
  const release = async (items: Array<{ entityType: string; entityId: string; fromRevisionId?: string; toRevisionId: string }>) => {
    const eco = await write<Eco>('post', '/ecos', { number: `ECO-${uniqueProjectCode('E')}`, title: '발행' });
    await write('put', `/ecos/${eco.id}`, { title: '발행', items });
    const submitted = await write<Eco>('post', `/ecos/${eco.id}/submit`, { approverIds: [users.qa.id] });
    await approve(submitted.lastApprovalId!);
  };
  return { id, users, read, write, approve, release };
}

type Scope = Awaited<ReturnType<typeof createScope>>;

const line = (part: Part, sortNo: number, quantity: string, lineKey: string | null = null) => ({
  lineKey,
  sortNo,
  childPartId: part.id,
  childPartRevisionId: part.revision.revisionId,
  quantity,
  unit: 'EA',
});

/** 품목 R, X, Y, Z와 R의 EBOM(X 9, Y 2, Y 3)을 발행한다. */
async function seedReleasedEbom(scope: Scope) {
  const suffix = uniqueProjectCode('P');
  const part = (name: string) => scope.write<Part>('post', '/parts', { number: `${name}-${suffix}`, name: `품목 ${name}`, unit: 'EA' });
  const [root, x, y, z] = [await part('R'), await part('X'), await part('Y'), await part('Z')];
  const empty = await scope.write<BomDetail>('post', '/boms', { rootPartId: root.id, rootPartRevisionId: root.revision.revisionId });
  const ebom = await scope.write<BomDetail>('put', `/boms/${empty.id}`, {
    rootPartRevisionId: root.revision.revisionId,
    lines: [line(x, 10, '9'), line(y, 20, '2'), line(y, 30, '3')],
  });
  await scope.release([
    ...[root, x, y, z].map((item) => ({ entityType: 'PART', entityId: item.id, toRevisionId: item.revision.revisionId })),
    { entityType: 'BOM', entityId: ebom.id, toRevisionId: ebom.revision.revisionId },
  ]);
  return { root, x, y, z, ebom };
}

async function loginAt(page: Page, login: string, url: string): Promise<void> {
  await page.goto('/dashboard');
  await switchDemoUser(page, login);
  await page.goto(url);
  await waitForFontsAndIdle(page);
}

async function save(page: Page): Promise<void> {
  const [response] = await Promise.all([
    page.waitForResponse((res) => res.request().method() === 'PUT'),
    page.getByTestId('bom-save-btn').click(),
  ]);
  expect(new URL(response.url()).pathname).toMatch(/\/boms\/[^/]+\/mbom$/);
  expect(response.status(), await response.text()).toBe(200);
  await expect(page.getByTestId('bom-dirty-badge')).toHaveCount(0);
}

const rows = (page: Page) => page.locator('[data-testid^="pdm-mbom-map-row-"]');

/** Tab으로 원하는 요소까지 간다. 마우스와 focus()를 쓰지 않는다. */
async function tabTo(page: Page, testId: string, key: 'Tab' | 'Shift+Tab' = 'Tab'): Promise<void> {
  for (let i = 0; i < 60; i += 1) {
    if ((await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.testid)) === testId) return;
    await page.keyboard.press(key);
  }
  throw new Error(`Tab으로 갈 수 없습니다: ${testId}`);
}

test.describe('MBOM 만들기와 행 대응', () => {
  test('E2E-MBOM-01 EBOM 발행 → MBOM 생성 → 키보드로 나누기·합치기 → ECO 발행 → 새 EBOM 비교', async ({ page, request }) => {
    test.setTimeout(120_000);
    const tracker = attachRuntimeErrorTracker(page);
    const scope = await createScope(request);
    const { root, x, y, z, ebom } = await seedReleasedEbom(scope);

    // 원본을 골라 만든다.
    await loginAt(page, 'engineer', `/pdm/bom?scope=${scope.id}`);
    await page.getByTestId('pdm-open-create-bom-btn').click();
    await page.getByTestId('pdm-bom-create-usage').selectOption('MBOM');
    await page.getByTestId('pdm-mbom-create-source').selectOption(ebom.id);
    await expect(page.getByTestId('pdm-mbom-create-revision')).toHaveValue(ebom.revision.revisionId);
    await page.getByTestId('pdm-bom-create-submit').click();
    await expect(page.getByTestId('pdm-bom-usage-badge')).toHaveText('MBOM');
    const mbomId = new URL(page.url()).searchParams.get('bom')!;
    expect(mbomId).not.toBe(ebom.id);
    await expect(page.getByTestId('pdm-bom-usage-filter')).toHaveValue('MBOM');
    await expect(page.getByTestId(`pdm-bom-row-${mbomId}`)).toContainText('원본 EBOM A.1');

    // 목록에서 루트 품목이 같은 둘을 구분한다.
    await page.getByTestId('pdm-bom-usage-filter').selectOption('ALL');
    await expect(page.getByTestId(`pdm-bom-row-${mbomId}`)).toContainText('MBOM');
    await expect(page.getByTestId(`pdm-bom-row-${ebom.id}`)).toContainText('EBOM');

    const initial = (await scope.read<PdmItemResponse<BomDetail>>(`/boms/${mbomId}`)).item;
    const [m1, m2, m3] = initial.lines.map((item) => item.lineKey);
    const [e1, e2, e3] = ebom.lines.map((item) => item.lineKey);
    await expect(rows(page)).toHaveCount(3);

    // 1:N — 키보드만으로 9를 3과 6으로 나눈다. 포커스는 새 행의 수량으로 간다.
    await tabTo(page, `pdm-mbom-map-toggle-${m1}`);
    await page.keyboard.press('Enter');
    await tabTo(page, 'pdm-mbom-map-quantity');
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('3');
    await tabTo(page, 'pdm-mbom-map-split');
    await page.keyboard.press('Enter');
    await expect(rows(page)).toHaveCount(4);
    await expect(page.getByTestId('pdm-mbom-map-quantity')).toBeFocused();
    await expect(page.getByTestId('pdm-mbom-map-summary')).toContainText('수량 차이 2행');
    await page.keyboard.type('6');
    await expect(page.getByTestId('pdm-mbom-map-summary')).toContainText('수량 차이 0행');

    // N:1 — m2에 e3를 더하고 m3를 지운다.
    await tabTo(page, `pdm-mbom-map-toggle-${m2}`);
    await page.keyboard.press('Enter');
    await tabTo(page, `pdm-mbom-map-source-${e3}`);
    await page.keyboard.press('Space');
    await expect(page.getByTestId(`pdm-mbom-map-source-${e3}`)).toBeChecked();
    await tabTo(page, `pdm-mbom-map-toggle-${m3}`);
    await page.keyboard.press('Enter');
    await tabTo(page, 'pdm-mbom-map-remove');
    await page.keyboard.press('Enter');
    await expect(rows(page)).toHaveCount(3);
    await expect(page.getByTestId(`pdm-mbom-map-toggle-${m2}`)).toBeFocused();
    await page.keyboard.press('Enter');
    await tabTo(page, 'pdm-mbom-map-quantity');
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('4');
    await expect(page.getByTestId(`pdm-mbom-map-row-${m2}`)).toContainText('수량 차이: 원본 5 / MBOM 4');

    // 제조 전용 품목은 원본 없음으로 남고 저장을 막지 않는다.
    await page.getByTestId('bom-add-line-btn').click();
    const picker = page.getByTestId('pdm-bom-picker-modal');
    await picker.getByTestId('pdm-bom-picker-part').selectOption(z.id);
    await expect(picker.getByTestId('pdm-bom-picker-revision')).toHaveValue(z.revision.revisionId);
    await picker.getByTestId('pdm-bom-picker-submit').click();
    await expect(page.getByTestId('pdm-mbom-map-summary')).toContainText('원본 없음 1행');
    await save(page);

    const saved = (await scope.read<PdmItemResponse<BomDetail>>(`/boms/${mbomId}`)).item;
    const m4 = saved.lines.find((item) => item.quantity === '6')!.lineKey;
    const m6 = saved.lines.find((item) => item.childPartId === z.id)!.lineKey;
    const pair = (item: { lineKey: string; sourceLineKey: string }) => `${item.lineKey}>${item.sourceLineKey}`;
    expect(saved.lineMappings!.map(pair).sort()).toEqual([`${m1}>${e1}`, `${m4}>${e1}`, `${m2}>${e2}`, `${m2}>${e3}`].sort());
    expect(saved.unmappedLineKeys).toEqual([m6]);
    expect(saved.quantityComparisons!.map((item) => item.state)).toEqual(['EQUAL', 'DIFFERENT']);
    await expect(page.getByTestId(`pdm-mbom-map-row-${m6}`)).toContainText('원본 없음');

    // 1:N을 키보드로 지운다: 새 행의 연결을 풀고, 나눈 행을 지운 뒤 다시 저장하지 않고 되돌린다.
    await tabTo(page, `pdm-mbom-map-toggle-${m4}`, 'Shift+Tab');
    if ((await page.getByTestId(`pdm-mbom-map-toggle-${m4}`).getAttribute('aria-expanded')) === 'false') await page.keyboard.press('Enter');
    await tabTo(page, `pdm-mbom-map-source-${e1}`);
    await page.keyboard.press('Space');
    await expect(page.getByTestId(`pdm-mbom-map-row-${m4}`)).toContainText('원본 없음');
    await page.keyboard.press('Space');
    await expect(page.getByTestId('bom-dirty-badge')).toHaveCount(0);

    // ECO에서 MBOM을 EBOM과 구분해 골라, 경고가 남은 채 발행한다.
    const eco = await scope.write<Eco>('post', '/ecos', { number: `ECO-${uniqueProjectCode('M')}`, title: 'MBOM 발행' });
    await page.goto(`/pdm/eco?scope=${scope.id}&eco=${eco.id}`);
    await page.getByTestId('pdm-eco-item-type').selectOption('BOM');
    const target = page.getByTestId('pdm-eco-item-entity');
    await expect(target.locator(`option[value="${mbomId}"]`)).toContainText(`MBOM · ${root.number}`);
    await expect(target.locator(`option[value="${ebom.id}"]`)).toContainText(`EBOM · ${root.number}`);
    await target.selectOption(mbomId);
    await expect(page.getByTestId('pdm-eco-item-to')).toHaveValue(saved.revision.revisionId);
    await page.getByTestId('pdm-eco-item-add-btn').click();
    await expect(page.getByTestId('pdm-eco-item-list')).toContainText('MBOM');
    await page.getByTestId('pdm-eco-save-btn').click();
    await expect(page.getByTestId('pdm-eco-submit-btn')).toBeEnabled();
    await page.getByTestId('pdm-eco-submit-btn').click();
    await page.getByTestId(`pdm-eco-approver-${scope.users.qa.id}`).check();
    await page.getByTestId('pdm-eco-submit-confirm').click();
    await expect(page.getByTestId('pdm-eco-items-table')).toContainText('MBOM');
    await scope.approve((await scope.read<PdmItemResponse<Eco>>(`/ecos/${eco.id}`)).item.lastApprovalId!);

    // 발행된 MBOM은 주소로 바로 열어도 편집 요소가 없다.
    const mbomUrl = `/pdm/bom?scope=${scope.id}&bom=${mbomId}`;
    await page.goto(mbomUrl);
    await expect(rows(page)).toHaveCount(4);
    await expect(page.getByTestId('bom-readonly-banner')).toContainText('발행본 불변');
    await expect(page.locator('[data-map-toggle]')).toHaveCount(0);
    await expect(page.getByTestId('bom-save-btn')).toHaveCount(0);

    // 원본의 새 개정: X 9 → 10, 두 번째 Y 삭제, Z 추가.
    const next = await scope.write<BomDetail>('post', `/boms/${ebom.id}/revisions`, {
      change: 'NEW_REVISION',
      rootPartRevisionId: root.revision.revisionId,
    });
    await scope.write('put', `/boms/${ebom.id}`, {
      rootPartRevisionId: root.revision.revisionId,
      lines: [line(x, 10, '10', e1), line(y, 20, '2', e2), line(z, 40, '1')],
    });
    await scope.release([
      { entityType: 'BOM', entityId: ebom.id, fromRevisionId: ebom.revision.revisionId, toRevisionId: next.revision.revisionId },
    ]);
    await page.goto(mbomUrl);
    const changed = page.getByTestId(`pdm-mbom-source-diff-entry-${e1}`);
    await expect(changed).toContainText('· 3 EA');
    await expect(changed).toContainText('· 6 EA');
    await expect(page.getByTestId(`pdm-mbom-source-diff-entry-${e3}`)).toContainText('사라진 원본 행에 대응된 MBOM 행');
    const diff = (await scope.read<PdmItemResponse<MbomSourceDiff>>(`/boms/${mbomId}/source-diff`)).item;
    expect(diff.source.ebomRevisionId).toBe(ebom.revision.revisionId);
    expect(diff.entries).toHaveLength(3);
    tracker.assertClean();
  });

  test('E2E-MBOM-02 충돌하면 행과 대응이 남고, 조회자는 주소로 열어도 편집할 수 없으며, 좁은 화면이 넘치지 않는다', async ({ page, request }) => {
    const tracker = attachRuntimeErrorTracker(page);
    const scope = await createScope(request);
    const { ebom } = await seedReleasedEbom(scope);
    const mbom = await scope.write<BomDetail>('post', '/boms/mbom', { sourceBomId: ebom.id, sourceRevisionId: ebom.revision.revisionId });
    const [m1, m2] = mbom.lines.map((item) => item.lineKey);
    const e1 = ebom.lines[0].lineKey;
    const url = `/pdm/bom?scope=${scope.id}&bom=${mbom.id}`;

    await loginAt(page, 'engineer', url);
    await page.getByTestId(`pdm-mbom-map-toggle-${m1}`).click();
    await page.getByTestId('pdm-mbom-map-split').click();
    await page.keyboard.type('7');
    await page.getByTestId(`pdm-mbom-map-toggle-${m2}`).click();
    await page.getByTestId(`pdm-mbom-map-source-${e1}`).check();
    // 다른 쓰기가 범위 버전을 올린다.
    await scope.write('post', '/parts', { number: `N-${uniqueProjectCode('N')}`, name: '다른 변경', unit: 'EA' });
    const [rejected] = await Promise.all([
      page.waitForResponse((res) => res.request().method() === 'PUT'),
      page.getByTestId('bom-save-btn').click(),
    ]);
    expect(rejected.status()).toBe(409);
    await expect(page.getByTestId('bom-conflict-rebase-btn')).toBeVisible();
    await expect(rows(page)).toHaveCount(4);
    await expect(rows(page).nth(1)).toContainText('· 7 EA');
    await expect(page.getByTestId(`pdm-mbom-map-source-${e1}`)).toBeChecked();
    await page.getByTestId('bom-conflict-rebase-btn').click();
    await save(page);
    const saved = (await scope.read<PdmItemResponse<BomDetail>>(`/boms/${mbom.id}`)).item;
    expect(saved.lines).toHaveLength(4);
    expect(saved.lineMappings).toHaveLength(5);

    await page.setViewportSize({ width: 375, height: 812 });
    await assertNoPageHorizontalOverflow(page);

    await loginAt(page, 'viewer', url);
    await expect(rows(page)).toHaveCount(4);
    await expect(page.getByTestId('pdm-bom-usage-badge')).toHaveText('MBOM');
    await expect(page.locator('[data-map-toggle]')).toHaveCount(0);
    await expect(page.getByTestId('bom-save-btn')).toHaveCount(0);
    await expect(page.getByTestId('bom-add-line-btn')).toHaveCount(0);
    await assertNoPageHorizontalOverflow(page);
    tracker.assertClean();
  });

  test('원본 행을 빠뜨린 MBOM 상신 → 결재함에서 경고 개수 확인 → 승인, 새 개정이 생겨도 상신한 개정의 개수', async ({ page, request }) => {
    test.setTimeout(120_000);
    const tracker = attachRuntimeErrorTracker(page);
    const scope = await createScope(request);
    const { root, x, y, z, ebom } = await seedReleasedEbom(scope);
    const created = await scope.write<BomDetail>('post', '/boms/mbom', { sourceBomId: ebom.id, sourceRevisionId: ebom.revision.revisionId });
    const [, m2, m3] = created.lines.map((item) => item.lineKey);
    const [e1, e2, e3] = ebom.lines.map((item) => item.lineKey);
    const rootPartRevisionId = root.revision.revisionId;
    // X를 빠뜨리고, Y 하나의 수량을 바꾸고, 원본에 없는 Z를 더한다.
    await scope.write('put', `/boms/${created.id}/mbom`, {
      rootPartRevisionId,
      lines: [line(y, 20, '1', m2), line(y, 30, '3', m3), { ...line(z, 40, '1'), clientLineId: 'new-z' }],
      mappings: [
        { targetLineKey: m2, sourceLineKey: e2 },
        { targetLineKey: m3, sourceLineKey: e3 },
      ],
    });
    const revisionId = created.revision.revisionId;
    const eco = await scope.write<Eco>('post', '/ecos', { number: `ECO-${uniqueProjectCode('W')}`, title: '경고가 있는 MBOM' });
    await scope.write('put', `/ecos/${eco.id}`, { title: eco.title, items: [{ entityType: 'BOM', entityId: created.id, toRevisionId: revisionId }] });
    const ecoUrl = `/pdm/eco?scope=${scope.id}&eco=${eco.id}`;
    const counts = '원본 없음 1행 · 수량 차이 1행 · 연결되지 않은 원본 1행';
    const target = page.getByTestId(`eco-mbom-warnings-${created.id}`);

    await loginAt(page, 'engineer', ecoUrl);
    await expect(target).toContainText(counts);
    await page.getByTestId('pdm-eco-submit-btn').click();
    await page.getByTestId(`pdm-eco-approver-${scope.users.qa.id}`).check();
    await page.getByTestId('pdm-eco-submit-confirm').click();
    await expect(page.getByTestId('pdm-eco-items-table')).toContainText(counts);
    const approvalId = (await scope.read<PdmItemResponse<Eco>>(`/ecos/${eco.id}`)).item.lastApprovalId!;

    // 결재함의 링크는 상신한 개정의 MBOM으로 간다.
    const approvalUrl = `/approvals?box=mine&id=${approvalId}`;
    await loginAt(page, 'qa', approvalUrl);
    const warnings = page.getByTestId('approval-mbom-warnings');
    await expect(warnings).toContainText(counts);
    await page.setViewportSize({ width: 375, height: 812 });
    await assertNoPageHorizontalOverflow(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await warnings.getByRole('link').click();
    await expect(page).toHaveURL(new RegExp(`bom=${created.id}&bomRev=${revisionId}`));
    await expect(page.getByTestId('pdm-mbom-map-summary')).toContainText('연결되지 않은 원본 1행');

    await page.goto(approvalUrl);
    await expect(warnings).toContainText(counts);
    await page.getByTestId('approve-approval-btn').click();
    await expect(page.getByTestId('approval-detail')).toContainText('승인됨');
    await expect(warnings).toContainText(counts);

    // 다음 개정에서 경고를 없애도 이 ECO에는 발행한 개정의 개수가 남는다.
    const next = await scope.write<BomDetail>('post', `/boms/${created.id}/revisions`, { change: 'NEW_REVISION', rootPartRevisionId });
    await scope.write('put', `/boms/${created.id}/mbom`, {
      rootPartRevisionId,
      lines: [{ ...line(x, 10, '9'), clientLineId: 'x' }, line(y, 20, '2', m2), line(y, 30, '3', m3)],
      mappings: [
        { clientLineId: 'x', sourceLineKey: e1 },
        { targetLineKey: m2, sourceLineKey: e2 },
        { targetLineKey: m3, sourceLineKey: e3 },
      ],
    });
    expect(next.revision.revisionId).not.toBe(revisionId);
    await loginAt(page, 'engineer', ecoUrl);
    await expect(target).toContainText(counts);
    await page.setViewportSize({ width: 375, height: 812 });
    await assertNoPageHorizontalOverflow(page);
    tracker.assertClean();
  });

  test('한 행을 둘로 나눠 수량이 달라진 MBOM → ECO 화면, 결재함, MBOM 화면의 숫자가 같다', async ({ page, request }) => {
    const tracker = attachRuntimeErrorTracker(page);
    const scope = await createScope(request);
    const { root, x, y, ebom } = await seedReleasedEbom(scope);
    const created = await scope.write<BomDetail>('post', '/boms/mbom', { sourceBomId: ebom.id, sourceRevisionId: ebom.revision.revisionId });
    const [m1, m2, m3] = created.lines.map((item) => item.lineKey);
    const [e1, e2, e3] = ebom.lines.map((item) => item.lineKey);
    // X 9를 3과 4로 나눠 2가 모자란다.
    await scope.write('put', `/boms/${created.id}/mbom`, {
      rootPartRevisionId: root.revision.revisionId,
      lines: [line(x, 10, '3', m1), { ...line(x, 15, '4'), clientLineId: 'split' }, line(y, 20, '2', m2), line(y, 30, '3', m3)],
      mappings: [
        { targetLineKey: m1, sourceLineKey: e1 },
        { clientLineId: 'split', sourceLineKey: e1 },
        { targetLineKey: m2, sourceLineKey: e2 },
        { targetLineKey: m3, sourceLineKey: e3 },
      ],
    });
    const revisionId = created.revision.revisionId;
    const saved = (await scope.read<PdmItemResponse<BomDetail>>(`/boms/${created.id}`)).item;
    expect(saved.quantityComparisons!.filter((item) => item.state === 'DIFFERENT')).toHaveLength(1);
    const eco = await scope.write<Eco>('post', '/ecos', { number: `ECO-${uniqueProjectCode('S')}`, title: '행을 나눈 MBOM' });
    await scope.write('put', `/ecos/${eco.id}`, { title: eco.title, items: [{ entityType: 'BOM', entityId: created.id, toRevisionId: revisionId }] });
    const submitted = await scope.write<Eco>('post', `/ecos/${eco.id}/submit`, { approverIds: [scope.users.qa.id] });
    const counts = '원본 없음 0행 · 수량 차이 2행 · 연결되지 않은 원본 0행';

    await loginAt(page, 'engineer', `/pdm/bom?scope=${scope.id}&bom=${created.id}&bomRev=${revisionId}`);
    await expect(page.getByTestId('pdm-mbom-map-summary')).toContainText(counts);
    await page.goto(`/pdm/eco?scope=${scope.id}&eco=${eco.id}`);
    await expect(page.getByTestId(`eco-mbom-warnings-${created.id}`)).toContainText(counts);
    await loginAt(page, 'qa', `/approvals?box=mine&id=${submitted.lastApprovalId}`);
    await expect(page.getByTestId('approval-mbom-warnings')).toContainText(counts);
    tracker.assertClean();
  });
});

test('E2E 공개 설정에 따라 제조 BOM 원본 비교 45건을 10건씩 펼친다', async ({ page, request }) => {
  const scope = await createScope(request);
  const { root, ebom, z } = await seedReleasedEbom(scope);
  const mbom = await scope.write<BomDetail>('post', '/boms/mbom', { sourceBomId: ebom.id, sourceRevisionId: ebom.revision.revisionId });
  const next = await scope.write<BomDetail>('post', `/boms/${ebom.id}/revisions`, {
    change: 'NEW_REVISION', rootPartRevisionId: root.revision.revisionId,
  });
  // 원본 세 행을 제거하고 42행을 더한다.
  await scope.write('put', `/boms/${ebom.id}`, {
    rootPartRevisionId: root.revision.revisionId,
    lines: Array.from({ length: 42 }, (_, i) => line(z, (i + 1) * 10, String(i + 1))),
  });
  await scope.release([
    { entityType: 'BOM', entityId: ebom.id, fromRevisionId: ebom.revision.revisionId, toRevisionId: next.revision.revisionId },
  ]);
  const diff = (await scope.read<PdmItemResponse<MbomSourceDiff>>(`/boms/${mbom.id}/source-diff`)).item;
  expect(diff.entries).toHaveLength(45);

  const headers = { 'X-Demo-User': 'admin' };
  const settings = await request.get('/api/v1/admin/settings', { headers });
  expect(settings.ok()).toBe(true);
  const { items } = await settings.json();
  const original = items.find((s: { key: string }) => s.key === 'UI_DEFAULT_PAGE_SIZE');
  const setSize = async (value: number, version: number) => {
    const res = await request.put('/api/v1/admin/settings/UI_DEFAULT_PAGE_SIZE', {
      headers: { ...headers, 'If-Match': `"${version}"` }, data: { value },
    });
    expect(res.ok()).toBe(true);
    return (await res.json()).version;
  };
  const version = await setSize(10, original.version);
  try {
    const tracker = attachRuntimeErrorTracker(page);
    let queries = 0;
    page.on('request', (req) => {
      if (new URL(req.url()).pathname.endsWith('/source-diff')) queries++;
    });
    await loginAt(page, 'engineer', `/pdm/bom?scope=${scope.id}&bom=${mbom.id}`);
    const initialQueries = queries;
    const entries = page.getByTestId(/^pdm-mbom-source-diff-entry-/);
    const more = page.getByTestId('pdm-mbom-source-diff-load-more');
    await expect(entries).toHaveCount(10);
    await expect(more).toHaveText('더 보기 (35건 남음)');
    for (const width of [1440, 375]) {
      await page.setViewportSize({ width, height: 900 });
      await more.scrollIntoViewIfNeeded();
      await assertNoPageHorizontalOverflow(page);
      await page.screenshot({ path: `test-results/visual/mbom-rows-${width}.png` });
    }
    for (const count of [20, 30, 40, 45]) {
      await more.press('Enter');
      await expect(entries).toHaveCount(count);
    }
    await expect(more).toHaveCount(0);
    expect(await entries.evaluateAll((list) => list.map((row) => row.dataset.testid))).toEqual(
      diff.entries.map((entry) => `pdm-mbom-source-diff-entry-${entry.sourceLineKey}`),
    );
    expect(queries).toBe(initialQueries);
    tracker.assertClean();
  } finally {
    await setSize(original.value, version);
  }
});
