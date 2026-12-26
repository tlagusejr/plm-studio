import { expect, test, type APIRequestContext } from '@playwright/test';
import type { Approval, BomDetail, Eco, Part, PdmScope } from '../src/api/types';
import { assertNoPageHorizontalOverflow, attachRuntimeErrorTracker, fetchDemoUsers, switchDemoUser, uniqueProjectCode } from './helpers';

async function createScope(request: APIRequestContext) {
  const users = await fetchDemoUsers(request);
  const response = await request.post('/api/v1/pdm/scopes', {
    headers: { 'X-Demo-User': 'pm' },
    data: { code: uniqueProjectCode('ROOT'), name: '루트 품목 개정 E2E' },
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
  await write('put', `/members/${users.qa.id}`, { role: 'APPROVER' }, 'pm');
  const part = (name: string, login = 'engineer') =>
    write<Part>('post', '/parts', { number: uniqueProjectCode('P'), name, unit: 'EA' }, login);
  const bomAt = async (bom: BomDetail) =>
    (await read<{ item: BomDetail }>(`/boms/${bom.id}?revisionId=${bom.revision.revisionId}`)).item;
  return { id, base, write, part, bomAt, headers, approver: users.qa.id };
}

const item = (entityType: 'PART' | 'BOM', target: Part | BomDetail, from?: Part | BomDetail) => ({
  entityType, entityId: target.id, fromRevisionId: from?.revision.revisionId ?? null, toRevisionId: target.revision.revisionId,
});

for (const width of [1440, 375]) {
  test(`루트 개정을 골라 같은 ECO 상신 후 EBOM 새 개정과 MBOM 원본을 확인한다 (${width}px)`, async ({ page, request }, testInfo) => {
    const tracker = attachRuntimeErrorTracker(page);
    const { id, base, write, part, bomAt, headers, approver } = await createScope(request);
    const root = await part('조립품');
    const leaf = await part('볼트');
    const rootPartRevisionId = root.revision.revisionId;
    const empty = await write<BomDetail>('post', '/boms', { rootPartId: root.id, rootPartRevisionId });
    const ebom = await write<BomDetail>('put', `/boms/${empty.id}`, {
      rootPartRevisionId,
      lines: [{ sortNo: 1, childPartId: leaf.id, childPartRevisionId: leaf.revision.revisionId, quantity: '2', unit: 'EA' }],
    });
    const a2 = await write<Part>('post', `/parts/${root.id}/revisions`, { change: 'NEW_ITERATION' });
    const eco = await write<Eco>('post', '/ecos', { number: uniqueProjectCode('ECO'), title: '최초 발행' });
    const setTargets = (bom: BomDetail) => write('put', `/ecos/${eco.id}`, {
      title: eco.title, items: [item('PART', a2), item('PART', leaf), item('BOM', bom)],
    });
    // A.1을 고정한 BOM과 품목 A.2의 조합은 계속 거절되어야 한다.
    await setTargets(ebom);
    const blocked = await request.post(`${base}/ecos/${eco.id}/submit`, {
      headers: await headers('engineer'), data: { approverIds: [approver] },
    });
    expect(blocked.status()).toBe(409);
    expect(await blocked.json()).toMatchObject({
      code: 'RELEASE_BLOCKED', violations: [expect.objectContaining({ code: 'COMPONENT_NOT_RELEASED', entityId: rootPartRevisionId })],
    });

    await page.setViewportSize({ width, height: width === 375 ? 667 : 900 });
    await page.goto('/dashboard');
    await switchDemoUser(page, 'engineer');
    const revise = async (bom: BomDetail, target: Part, revision: boolean, conflict = false) => {
      await page.goto(`/pdm/bom?scope=${id}&bom=${bom.id}`);
      const trigger = page.getByTestId(revision ? 'pdm-bom-new-revision-btn' : 'pdm-bom-new-iteration-btn');
      await trigger.press('Enter');
      const dialog = page.getByTestId('pdm-bom-revision-modal');
      const picker = dialog.getByRole('combobox', { name: '루트 품목 개정' });
      const note = dialog.getByTestId('pdm-bom-revision-note');
      const confirm = dialog.getByTestId('pdm-bom-revision-confirm');
      await expect(picker).toBeEnabled();
      await expect(picker).toHaveValue(bom.rootPartRevisionId);
      const label = `${target.revision.revisionLabel}.${target.revision.iteration}`;
      await expect(dialog).toContainText(`최신 ${label}`);
      await page.keyboard.press('Tab');
      await expect(picker).toBeFocused();
      await page.keyboard.type(label);
      await expect(picker).toHaveValue(target.revision.revisionId);
      await page.keyboard.press('Tab');
      await expect(note).toBeFocused();
      await page.keyboard.type('Root change');
      await page.keyboard.press('Tab');
      await page.keyboard.press('Tab');
      await expect(confirm).toBeFocused();
      const create = async () => {
        const [res] = await Promise.all([
          page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(`/boms/${bom.id}/revisions`)),
          page.keyboard.press('Enter'),
        ]);
        expect(res.request().postDataJSON()).toEqual({
          change: revision ? 'NEW_REVISION' : 'NEW_ITERATION', rootPartRevisionId: target.revision.revisionId, note: 'Root change',
        });
        return res;
      };
      if (conflict) {
        await part('동시 변경', 'pm');
        expect((await create()).status()).toBe(409);
        await expect(dialog.getByTestId('stale-version-banner')).toBeVisible();
        await expect(confirm).toBeEnabled();
        await expect(picker).toHaveValue(target.revision.revisionId);
        await expect(note).toHaveValue('Root change');
        // 전송 중 비활성화된 버튼에서 포커스가 빠져도 Tab만으로 재시도할 수 있다.
        for (let i = 0; i < 6 && !(await confirm.evaluate((el) => el === document.activeElement)); i++) {
          await page.keyboard.press('Tab');
        }
        await expect(confirm).toBeFocused();
      }
      await assertNoPageHorizontalOverflow(page);
      await expect(confirm).toBeInViewport({ ratio: 1 });
      await expect(picker).toBeInViewport({ ratio: 1 });
      await page.screenshot({ path: testInfo.outputPath(`${bom.usage}-${revision ? 'revision' : 'iteration'}-${width}.png`) });
      const created = await create();
      expect(created.status(), await created.text()).toBe(201);
      const next = ((await created.json()) as { result: BomDetail }).result;
      await expect(dialog).toHaveCount(0);
      await expect(page.getByTestId('pdm-bom-root-part-link')).toHaveAttribute('href', new RegExp(`revision=${target.revision.revisionId}$`));
      expect(next.rootPartRevisionId).toBe(target.revision.revisionId);
      expect(next.revision).toMatchObject(revision ? { revisionLabel: 'B', iteration: 1 } : { revisionLabel: 'A', iteration: 2 });
      expect(await bomAt(next)).toMatchObject({ rootPartRevisionId: target.revision.revisionId, lines: bom.lines });
      expect(await bomAt(bom)).toMatchObject({ rootPartRevisionId: bom.rootPartRevisionId, lines: bom.lines });
      return next;
    };

    const iteration = await revise(ebom, a2, false, true);
    await setTargets(iteration);
    await page.goto(`/pdm/eco?scope=${id}&eco=${eco.id}`);
    await page.getByTestId('pdm-eco-submit-btn').click();
    await page.getByTestId(`pdm-eco-approver-${approver}`).check();
    const [submitted] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith(`/ecos/${eco.id}/submit`)),
      page.getByTestId('pdm-eco-submit-confirm').click(),
    ]);
    expect(submitted.status(), await submitted.text()).toBe(200);
    const { result } = (await submitted.json()) as { result: Eco };
    expect(result.status).toBe('IN_REVIEW');
    const path = `/api/v1/approvals/${result.lastApprovalId}`;
    const qa = { 'X-Demo-User': 'qa' };
    const approval = (await (await request.get(path, { headers: qa })).json()) as Approval;
    const approved = await request.post(`${path}/approve`, {
      headers: { ...qa, 'If-Match': `"${approval.projectVersion}"` }, data: {},
    });
    expect(approved.ok(), await approved.text()).toBeTruthy();

    const mbom = await write<BomDetail>('post', '/boms/mbom', { sourceBomId: ebom.id, sourceRevisionId: iteration.revision.revisionId });
    const b1 = await write<Part>('post', `/parts/${root.id}/revisions`, { change: 'NEW_REVISION' });
    const revised = await revise(iteration, b1, true);
    const manufactured = await revise(mbom, b1, false);
    expect(await bomAt(iteration)).toMatchObject({ revision: { state: 'RELEASED' }, rootPartRevisionId: a2.revision.revisionId });
    expect(mbom.source?.ebomRevisionId).toBe(iteration.revision.revisionId);
    expect(mbom.lineMappings).toHaveLength(1);
    expect(await bomAt(manufactured)).toMatchObject({ source: mbom.source, lineMappings: mbom.lineMappings });
    const second = await write<Eco>('post', '/ecos', { number: uniqueProjectCode('ECO'), title: '설계·제조 변경' });
    await write('put', `/ecos/${second.id}`, {
      title: second.title, items: [item('PART', b1, a2), item('BOM', revised, iteration), item('BOM', manufactured)],
    });
    const submittedAgain = await write<Eco>('post', `/ecos/${second.id}/submit`, { approverIds: [approver] });
    expect(submittedAgain.status).toBe('IN_REVIEW');
    tracker.assertClean();
  });
}

test('기존 루트 A.1을 다시 선택하면 다른 창에서 A.2로 수정한 뒤에도 새 반복에는 A.1을 쓴다', async ({ page, request }, testInfo) => {
  const tracker = attachRuntimeErrorTracker(page);
  const { id, write, part, bomAt } = await createScope(request);
  const root = await part('재선택 조립품');
  const a1 = root.revision.revisionId;
  const bom = await write<BomDetail>('post', '/boms', { rootPartId: root.id, rootPartRevisionId: a1 });
  const next = await write<Part>('post', `/parts/${root.id}/revisions`, { change: 'NEW_ITERATION' });
  const a2 = next.revision.revisionId;
  await page.goto('/dashboard');
  await switchDemoUser(page, 'engineer');
  await page.goto(`/pdm/bom?scope=${id}&bom=${bom.id}`);
  await page.getByTestId('pdm-bom-new-iteration-btn').press('Enter');
  const dialog = page.getByTestId('pdm-bom-revision-modal');
  const picker = dialog.getByRole('combobox', { name: '루트 품목 개정' });
  const note = dialog.getByTestId('pdm-bom-revision-note');
  await expect(picker).toHaveValue(a1);
  await picker.selectOption(a2);
  await expect(picker).toHaveValue(a2);
  await picker.selectOption(a1);
  await note.fill('기존 루트 유지');

  const changed = await write<BomDetail>('put', `/boms/${bom.id}`, { rootPartRevisionId: a2, lines: [] });
  expect(changed.rootPartRevisionId).toBe(a2);
  const create = async () => {
    const [res] = await Promise.all([
      page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(`/boms/${bom.id}/revisions`)),
      dialog.getByTestId('pdm-bom-revision-confirm').press('Enter'),
    ]);
    expect(res.request().postDataJSON()).toEqual({ change: 'NEW_ITERATION', rootPartRevisionId: a1, note: '기존 루트 유지' });
    return res;
  };
  expect((await create()).status()).toBe(409);
  await expect(dialog.getByTestId('stale-version-banner')).toBeVisible();
  await expect(dialog).toContainText('기존 루트(최신) A.2 · 선택한 루트 A.1');
  await expect(picker).toHaveValue(a1);
  await expect(note).toHaveValue('기존 루트 유지');
  for (const width of [1440, 375]) {
    await page.setViewportSize({ width, height: width === 375 ? 667 : 900 });
    await assertNoPageHorizontalOverflow(page);
    await page.screenshot({ path: testInfo.outputPath(`reselect-${width}.png`) });
  }
  const created = await create();
  expect(created.status()).toBe(201);
  const { result } = (await created.json()) as { result: BomDetail };
  expect(await bomAt(result)).toMatchObject({ rootPartRevisionId: a1, revision: { iteration: 2, note: '기존 루트 유지' } });
  expect((await bomAt(bom)).rootPartRevisionId).toBe(a2);
  tracker.assertClean();
});
