import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import type { Approval, BomDetail, Eco, Part } from '../src/api/types';
import {
  assertNoPageHorizontalOverflow,
  attachRuntimeErrorTracker,
  fetchDemoUsers,
  switchDemoUser,
  uniqueProjectCode,
  waitForFontsAndIdle,
} from './helpers';

/** 이 테스트만 쓰는 범위에 발행된 EBOM과 작성 중인 MBOM을 만든다. 쓰기마다 최신 scopeVersion을 읽어 보낸다. */
async function seed(request: APIRequestContext) {
  const users = await fetchDemoUsers(request);
  const created = await request.post('/api/v1/pdm/scopes', {
    headers: { 'X-Demo-User': 'pm' },
    data: { code: uniqueProjectCode('BOMC'), name: `BOM 개정 충돌 E2E 범위 ${uniqueProjectCode('S')}` },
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
  ] as const) {
    await write('put', `/members/${users[login].id}`, { role }, 'pm');
  }
  const addPart = (login = 'engineer') =>
    write<Part>('post', '/parts', { number: `P-${uniqueProjectCode('P')}`, name: 'BOM 충돌 품목', unit: 'EA' }, login);

  const root = await addPart();
  const child = await addPart();
  const rootPartRevisionId = root.revision.revisionId;
  const empty = await write<BomDetail>('post', '/boms', { rootPartId: root.id, rootPartRevisionId });
  const ebom = await write<BomDetail>('put', `/boms/${empty.id}`, {
    rootPartRevisionId,
    lines: [
      { lineKey: null, sortNo: 10, childPartId: child.id, childPartRevisionId: child.revision.revisionId, quantity: '2', unit: 'EA' },
    ],
  });
  const eco = await write<Eco>('post', '/ecos', { number: `ECO-${uniqueProjectCode('E')}`, title: '최초 발행' });
  await write('put', `/ecos/${eco.id}`, {
    title: '최초 발행',
    items: [
      { entityType: 'PART', entityId: root.id, toRevisionId: rootPartRevisionId },
      { entityType: 'PART', entityId: child.id, toRevisionId: child.revision.revisionId },
      { entityType: 'BOM', entityId: ebom.id, toRevisionId: ebom.revision.revisionId },
    ],
  });
  const { lastApprovalId } = await write<Eco>('post', `/ecos/${eco.id}/submit`, { approverIds: [users.qa.id] });
  const path = `/api/v1/approvals/${lastApprovalId}`;
  const approval = (await (await request.get(path, { headers: { 'X-Demo-User': 'qa' } })).json()) as Approval;
  const approved = await request.post(`${path}/approve`, {
    headers: { 'X-Demo-User': 'qa', 'If-Match': `"${approval.projectVersion}"` },
    data: {},
  });
  expect(approved.ok(), await approved.text()).toBeTruthy();
  const mbom = await write<BomDetail>('post', '/boms/mbom', { sourceBomId: ebom.id, sourceRevisionId: ebom.revision.revisionId });
  return { id, ebom, mbom, rootPartRevisionId, read, write, addPart };
}

/** 키보드로 만들기를 누르고 응답의 상태를 확인한다. */
async function pressCreate(page: Page, status: number): Promise<void> {
  const button = page.getByTestId('pdm-bom-revision-confirm');
  await expect(button).toBeEnabled();
  await button.focus();
  const [response] = await Promise.all([
    page.waitForResponse((res) => res.request().method() === 'POST' && /\/boms\/[^/]+\/revisions$/.test(new URL(res.url()).pathname)),
    page.keyboard.press('Enter'),
  ]);
  expect(response.status(), await response.text()).toBe(status);
}

for (const width of [1440, 375]) {
  test(`EBOM과 MBOM의 개정 창은 버전 충돌 뒤 새로고침 없이 이어 간다 (${width}px)`, async ({ page, request }, testInfo) => {
    const tracker = attachRuntimeErrorTracker(page);
    await page.setViewportSize({ width, height: 900 });
    const data = await seed(request);
    const modal = page.getByTestId('pdm-bom-revision-modal');
    const openBom = async (bomId: string) => {
      await page.goto(`/pdm/bom?scope=${data.id}&bom=${bomId}`);
      await waitForFontsAndIdle(page);
    };
    const capture = async (name: string) => {
      await waitForFontsAndIdle(page);
      await assertNoPageHorizontalOverflow(page);
      await page.screenshot({ path: testInfo.outputPath(`${name}-${width}.png`) });
    };
    /** 창을 열고 메모를 적은 사이 다른 사용자가 범위를 바꾼다. 409 뒤 메모가 남고, 다시 눌러야 만들어진다. */
    const conflictThenCreate = async (name: string, openButton: string) => {
      await page.getByTestId(openButton).click();
      await modal.getByTestId('pdm-bom-revision-note').fill('충돌 뒤에도 남을 메모');
      await data.addPart('pm');
      await pressCreate(page, 409);
      await expect(modal.getByTestId('stale-version-banner')).toBeVisible();
      await expect(modal.getByTestId('pdm-bom-revision-confirm')).toBeEnabled();
      await expect(modal.getByTestId('pdm-bom-revision-note')).toHaveValue('충돌 뒤에도 남을 메모');
      await capture(`${name}-conflict`);
      await pressCreate(page, 201);
      await expect(modal).toHaveCount(0);
    };

    await page.goto('/dashboard');
    await switchDemoUser(page, 'engineer');
    await openBom(data.mbom.id);
    await conflictThenCreate('mbom-iteration', 'pdm-bom-new-iteration-btn');
    await expect(page.getByTestId('pdm-bom-revision-select')).toContainText('최신 (A.2)');

    await openBom(data.ebom.id);
    await conflictThenCreate('ebom-revision', 'pdm-bom-new-revision-btn');
    await expect(page.getByTestId('pdm-bom-revision-select')).toContainText('최신 (B.1)');

    // 창을 연 사이 같은 MBOM의 새 반복이 이미 생겼으면 그 창에서는 만들 수 없고, 화면은 그 반복을 보여 준다.
    await openBom(data.mbom.id);
    await page.getByTestId('pdm-bom-new-iteration-btn').click();
    await data.write('post', `/boms/${data.mbom.id}/revisions`, {
      change: 'NEW_ITERATION',
      rootPartRevisionId: data.rootPartRevisionId,
    });
    await pressCreate(page, 409);
    await expect(modal.getByTestId('pdm-bom-revision-blocked')).toBeVisible();
    await expect(modal.getByTestId('pdm-bom-revision-confirm')).toBeDisabled();
    await expect(modal).toContainText('A.3');
    await capture('mbom-blocked');
    await page.keyboard.press('Escape');
    await expect(modal).toHaveCount(0);
    await expect(page.getByTestId('pdm-bom-revision-select')).toContainText('최신 (A.3)');
    await page.getByTestId('pdm-bom-new-iteration-btn').click();
    await expect(modal.getByRole('alert')).toHaveCount(0);
    await expect(modal.getByTestId('pdm-bom-revision-confirm')).toBeEnabled();
    expect((await data.read<{ items: unknown[] }>(`/boms/${data.mbom.id}/revisions`)).items).toHaveLength(3);
    tracker.assertClean();
  });
}
