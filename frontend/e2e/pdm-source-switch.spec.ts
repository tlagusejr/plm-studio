import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import type { Approval, BomDetail, Ecn, Eco, EcnSourceHistory, Part, PdmItemResponse, PdmItemsResponse, PdmRevisionView } from '../src/api/types';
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
    data: { code: uniqueProjectCode('SRC'), name: `원본 전환 E2E ${uniqueProjectCode('S')}` },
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
    ['director', 'APPROVER'],
    ['viewer', 'VIEWER'],
  ] as const) {
    await write('put', `/members/${users[login].id}`, { role }, 'pm');
  }
  /** 지금 버전으로 승인을 보내고 응답 상태만 돌려준다. */
  const approve = async (approvalId: string, login: string): Promise<number> => {
    const found = await request.get(`/api/v1/approvals/${approvalId}`, { headers: { 'X-Demo-User': 'qa' } });
    const { projectVersion } = (await found.json()) as Approval;
    const res = await request.post(`/api/v1/approvals/${approvalId}/approve`, {
      headers: { 'X-Demo-User': login, 'If-Match': `"${projectVersion}"` },
      data: {},
    });
    return res.status();
  };
  const release = async (items: Array<{ entityType: string; entityId: string; fromRevisionId?: string; toRevisionId: string }>) => {
    const eco = await write<Eco>('post', '/ecos', { number: `ECO-${uniqueProjectCode('E')}`, title: '발행' });
    await write('put', `/ecos/${eco.id}`, { title: '발행', items });
    const submitted = await write<Eco>('post', `/ecos/${eco.id}/submit`, { approverIds: [users.qa.id] });
    expect(await approve(submitted.lastApprovalId!, 'qa')).toBe(200);
  };
  return { id, users, read, write, approve, release };
}

const line = (part: Part, sortNo: number, quantity: string, lineKey: string | null = null) => ({
  lineKey,
  sortNo,
  childPartId: part.id,
  childPartRevisionId: part.revision.revisionId,
  quantity,
  unit: 'EA',
});

async function loginAt(page: Page, login: string, url: string): Promise<void> {
  await page.goto('/dashboard');
  await switchDemoUser(page, login);
  await page.goto(url);
  await waitForFontsAndIdle(page);
}

test('E2E-10 최신이 아닌 EBOM 발행본으로 원본 전환 → 낡은 검토 거절 → ECO 지정 결재 → ECN의 전후 원본', async ({ page, request }) => {
  test.setTimeout(150_000);
  const tracker = attachRuntimeErrorTracker(page);
  const scope = await createScope(request);
  const suffix = uniqueProjectCode('P');
  const part = (name: string) => scope.write<Part>('post', '/parts', { number: `${name}-${suffix}`, name: `품목 ${name}`, unit: 'EA' });
  const [root, x, y, z] = [await part('R'), await part('X'), await part('Y'), await part('Z')];
  const rootPartRevisionId = root.revision.revisionId;

  // EBOM A(X 9, Y 2)와 MBOM A, 이어서 EBOM B(X 10, Y 삭제, Z 추가)와 행이 B와 같은 EBOM C를 발행한다.
  const empty = await scope.write<BomDetail>('post', '/boms', { rootPartId: root.id, rootPartRevisionId });
  const first = await scope.write<BomDetail>('put', `/boms/${empty.id}`, {
    rootPartRevisionId,
    lines: [line(x, 10, '9'), line(y, 20, '2')],
  });
  const [e1, e2] = first.lines.map((item) => item.lineKey);
  await scope.release([
    ...[root, x, y, z].map((item) => ({ entityType: 'PART', entityId: item.id, toRevisionId: item.revision.revisionId })),
    { entityType: 'BOM', entityId: first.id, toRevisionId: first.revision.revisionId },
  ]);
  const mbom = await scope.write<BomDetail>('post', '/boms/mbom', { sourceBomId: first.id, sourceRevisionId: first.revision.revisionId });
  const [m1] = mbom.lines.map((item) => item.lineKey);
  await scope.release([{ entityType: 'BOM', entityId: mbom.id, toRevisionId: mbom.revision.revisionId }]);
  const releaseNext = async (previous: BomDetail, lines?: ReturnType<typeof line>[]) => {
    const next = await scope.write<BomDetail>('post', `/boms/${first.id}/revisions`, { change: 'NEW_REVISION', rootPartRevisionId });
    if (lines) await scope.write('put', `/boms/${first.id}`, { rootPartRevisionId, lines });
    await scope.release([
      { entityType: 'BOM', entityId: first.id, fromRevisionId: previous.revision.revisionId, toRevisionId: next.revision.revisionId },
    ]);
    return next;
  };
  const second = await releaseNext(first, [line(x, 10, '10', e1), line(z, 30, '1')]);
  const third = await releaseNext(second);
  const revisionsOf = async () => (await scope.read<PdmItemsResponse<PdmRevisionView>>(`/boms/${mbom.id}/revisions`)).items;

  // 최신은 C지만 B를 직접 고른다. 제외할 대응을 확인해야 만들 수 있다.
  const mbomUrl = `/pdm/bom?scope=${scope.id}&bom=${mbom.id}`;
  const review = async () => {
    await page.getByTestId('pdm-mbom-source-diff-target').selectOption(second.revision.revisionId);
    await expect(page.getByTestId('pdm-mbom-source-diff-versions')).toContainText('A.1');
    await expect(page.getByTestId('pdm-mbom-source-diff-versions')).toContainText('B.1');
    await expect(page.getByTestId(`pdm-mbom-source-diff-entry-${e2}`)).toContainText('사라진 원본 행에 대응된 MBOM 행');
    await page.getByTestId('mbom-switch-review').click();
    await expect(page.getByTestId('mbom-switch-summary')).toContainText(second.revision.revisionId);
    await expect(page.getByTestId('mbom-switch-confirm')).toBeDisabled();
    await page.getByTestId('mbom-switch-ack').check();
  };
  const confirm = async () => {
    const [response] = await Promise.all([
      page.waitForResponse((res) => res.request().method() === 'POST' && res.url().endsWith('/source-revisions')),
      page.getByTestId('mbom-switch-confirm').click(),
    ]);
    return response;
  };
  await loginAt(page, 'engineer', mbomUrl);
  await expect(page.getByTestId('pdm-mbom-source-diff-versions')).toContainText('C.1');
  await review();

  // 검토하는 동안 범위가 바뀌면 거절하고 새 개정을 만들지 않는다. 자동으로 다시 보내지도 않는다.
  await scope.write('post', '/parts', { number: `N-${uniqueProjectCode('N')}`, name: '다른 변경', unit: 'EA' });
  expect((await confirm()).status()).toBe(409);
  await expect(page.getByTestId('mbom-switch-status')).toContainText('범위가 변경되어');
  expect((await revisionsOf()).map((item) => item.revisionId)).toEqual([mbom.revision.revisionId]);

  await page.goto(mbomUrl);
  await review();
  const created = await confirm();
  expect(created.status(), await created.text()).toBe(201);
  expect(created.request().postDataJSON()).toEqual({
    mbomRevisionId: mbom.revision.revisionId,
    sourceEbomRevisionId: first.revision.revisionId,
    targetEbomRevisionId: second.revision.revisionId,
    acknowledgeLostLinks: true,
  });
  await expect(page.getByTestId('mbom-switch-status')).toContainText('제조 BOM 새 초안을 만들었습니다.');
  const draft = (await scope.read<PdmItemResponse<BomDetail>>(`/boms/${mbom.id}`)).item;
  expect(draft.revision.state).toBe('IN_WORK');
  expect(draft.source?.ebomRevisionId).toBe(second.revision.revisionId);
  expect(draft.source?.ebomRevisionId).not.toBe(third.revision.revisionId);
  expect(draft.lines.map((item) => item.quantity)).toEqual(['9', '2']);
  expect(draft.lineMappings).toEqual([{ lineKey: m1, sourceLineKey: e1 }]);
  const old = (await scope.read<PdmItemResponse<BomDetail>>(`/boms/${mbom.id}?revisionId=${mbom.revision.revisionId}`)).item;
  expect(old.source?.ebomRevisionId).toBe(first.revision.revisionId);
  expect(old.lineMappings).toHaveLength(2);

  // 변경 전후 개정을 ECO에 담고 결재자를 지정해 상신한다.
  const eco = await scope.write<Eco>('post', '/ecos', { number: `ECO-${uniqueProjectCode('M')}`, title: 'MBOM 원본 전환' });
  await page.goto(`/pdm/eco?scope=${scope.id}&eco=${eco.id}`);
  await page.getByTestId('pdm-eco-item-type').selectOption('BOM');
  await page.getByTestId('pdm-eco-item-entity').selectOption(mbom.id);
  await expect(page.getByTestId('pdm-eco-item-from')).toHaveValue(mbom.revision.revisionId);
  await expect(page.getByTestId('pdm-eco-item-to')).toHaveValue(draft.revision.revisionId);
  await page.getByTestId('pdm-eco-item-add-btn').click();
  await page.getByTestId('pdm-eco-save-btn').click();
  await expect(page.getByTestId('pdm-eco-submit-btn')).toBeEnabled();
  await page.getByTestId('pdm-eco-submit-btn').click();
  await page.getByTestId(`pdm-eco-approver-${scope.users.qa.id}`).check();
  await page.getByTestId('pdm-eco-submit-confirm').click();
  await expect(page.getByTestId('pdm-eco-items-table')).toContainText('MBOM');
  const approvalId = (await scope.read<PdmItemResponse<Eco>>(`/ecos/${eco.id}`)).item.lastApprovalId!;

  // 결재 권한이 있어도 지정되지 않았으면 승인하지 못한다.
  expect(await scope.approve(approvalId, 'director')).toBe(403);
  expect((await scope.read<PdmItemResponse<Eco>>(`/ecos/${eco.id}`)).item.ecnId).toBeNull();
  await loginAt(page, 'qa', `/approvals?box=mine&id=${approvalId}`);
  await page.getByTestId('approve-approval-btn').click();
  await expect(page.getByTestId('approval-detail')).toContainText('승인됨');

  // ECN은 발행 당시의 전후 원본을 정확한 개정 링크로 보여 준다.
  const ecnId = (await scope.read<PdmItemResponse<Eco>>(`/ecos/${eco.id}`)).item.ecnId!;
  const notices = (await scope.read<PdmItemsResponse<Ecn>>('/ecns')).items.filter((item) => item.ecoId === eco.id);
  expect(notices.map((item) => item.id)).toEqual([ecnId]);
  await loginAt(page, 'viewer', `/pdm/ecn?scope=${scope.id}&ecn=${ecnId}`);
  const sources = page.getByRole('region', { name: '발행 시점 MBOM 원본' });
  await expect(sources).toContainText('원본 변경');
  for (const [name, revisionId] of [
    ['이전, MBOM A.1', mbom.revision.revisionId],
    ['이전, EBOM A.1', first.revision.revisionId],
    ['발행, MBOM B.1', draft.revision.revisionId],
    ['발행, EBOM B.1', second.revision.revisionId],
  ]) {
    await expect(sources.getByRole('link', { name: `${root.number}, ${name}` })).toHaveAttribute('href', new RegExp(`bomRev=${revisionId}`));
  }
  const history = await scope.read<PdmItemsResponse<EcnSourceHistory>>(`/ecns/${ecnId}/source-history`);
  expect(history.items.map((item) => [item.firstRelease, item.before?.source?.ebomRevisionId, item.after?.source?.ebomRevisionId])).toEqual([
    [false, first.revision.revisionId, second.revision.revisionId],
  ]);
  await page.setViewportSize({ width: 375, height: 812 });
  await assertNoPageHorizontalOverflow(page);

  // 조회자는 비교만 하고 전환은 시작하지 못한다.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(mbomUrl);
  await page.getByTestId('pdm-mbom-source-diff-target').selectOption(third.revision.revisionId);
  await expect(page.getByTestId('pdm-mbom-source-diff-versions')).toContainText('C.1');
  await expect(page.getByTestId('mbom-switch-review')).toHaveCount(0);
  tracker.assertClean();
});
