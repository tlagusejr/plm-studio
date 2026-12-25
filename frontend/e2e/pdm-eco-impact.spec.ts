import { expect, test, type APIRequestContext, type APIResponse, type Page } from '@playwright/test';
import type { Approval, BomDetail, Eco, Part, PdmScope } from '../src/api/types';
import { attachRuntimeErrorTracker, fetchDemoUsers, switchDemoUser, uniqueProjectCode, waitForFontsAndIdle } from './helpers';

/** L을 쓰는 P1을 발행하고 L의 새 개정을 담은 ECO 초안까지 API로 만든다. 상신부터는 화면에서 한다. */
async function seed(request: APIRequestContext) {
  const users = await fetchDemoUsers(request);
  const created = await request.post('/api/v1/pdm/scopes', {
    headers: { 'X-Demo-User': 'pm' },
    data: { code: uniqueProjectCode('IMP'), name: '영향 근거 E2E' },
  });
  expect(created.status(), await created.text()).toBe(201);
  const scope = (await created.json()) as PdmScope;
  const base = `/api/v1/pdm/scopes/${scope.id}`;
  let version = scope.scopeVersion;
  const headers = (login: string) => ({ 'X-Demo-User': login, 'If-Match': `"${version}"` });
  const accept = async <T>(response: APIResponse): Promise<T> => {
    expect(response.ok(), await response.text()).toBeTruthy();
    const body = (await response.json()) as { scopeVersion?: number; projectVersion?: number; result: T };
    version = (body.scopeVersion ?? body.projectVersion)!;
    return body.result;
  };
  const post = async <T>(path: string, data: unknown, login = 'engineer') =>
    accept<T>(await request.post(path, { headers: headers(login), data }));
  const put = async <T>(path: string, data: unknown, login = 'engineer') => accept<T>(await request.put(path, { headers: headers(login), data }));

  for (const [login, role] of [
    ['engineer', 'EDITOR'],
    ['qa', 'APPROVER'],
    ['director', 'APPROVER'],
  ] as const) {
    await put(`${base}/members/${users[login].id}`, { role }, 'pm');
  }
  const part = (number: string, name: string) => post<Part>(`${base}/parts`, { number, name, unit: 'EA' });
  const item = (entityType: string, target: Part | BomDetail, from?: Part) => ({
    entityType,
    entityId: target.id,
    fromRevisionId: from?.revision.revisionId ?? null,
    toRevisionId: target.revision.revisionId,
  });
  const draft = async (title: string, items: unknown[]) => {
    const eco = await post<Eco>(`${base}/ecos`, { number: uniqueProjectCode('ECO'), title });
    return put<Eco>(`${base}/ecos/${eco.id}`, { title, items });
  };
  /** 라인 하나짜리 BOM을 루트 품목과 함께 발행한다. */
  const releaseParent = async (root: Part, child: Part, extra: unknown[] = []) => {
    const bom = await post<BomDetail>(`${base}/boms`, { rootPartId: root.id, rootPartRevisionId: root.revision.revisionId });
    const line = {
      sortNo: 1,
      childPartId: child.id,
      childPartRevisionId: child.revision.revisionId,
      childBomRevisionId: null,
      quantity: '2',
      unit: 'EA',
      note: null,
    };
    const saved = await put<BomDetail>(`${base}/boms/${bom.id}`, { rootPartRevisionId: root.revision.revisionId, lines: [line] });
    const eco = await draft(`발행 ${root.number}`, [item('PART', root), item('BOM', saved), ...extra]);
    const submitted = await post<Eco>(`${base}/ecos/${eco.id}/submit`, { approverIds: [users.qa.id] });
    await post<Approval>(`/api/v1/approvals/${submitted.lastApprovalId}/approve`, {}, 'qa');
  };

  const leaf = await part('L-100', '브래킷');
  await releaseParent(await part('P-100', '하우징'), leaf, [item('PART', leaf)]);
  const next = await post<Part>(`${base}/parts/${leaf.id}/revisions`, { change: 'NEW_REVISION' });
  const eco = await draft('브래킷 변경', [item('PART', next, leaf)]);
  /** 화면에서 쓴 뒤에는 최신 scopeVersion을 다시 읽어야 한다. */
  const sync = async () => {
    const response = await request.get(base, { headers: { 'X-Demo-User': 'pm' } });
    version = ((await response.json()) as PdmScope).scopeVersion;
  };
  return { users, scope, base, leaf, eco, part, releaseParent, sync, post, item, draft };
}

async function openAs(page: Page, login: string, url: string): Promise<void> {
  await page.goto('/dashboard');
  await switchDemoUser(page, login);
  await page.goto(url);
  await waitForFontsAndIdle(page);
}

test('E2E ECO 상신 당시 영향 → 결재함 두 단계에서 같은 근거 확인 → ECN에서도 같은 근거', async ({ page, request }) => {
  const tracker = attachRuntimeErrorTracker(page);
  const data = await seed(request);
  const ecoUrl = `/pdm/eco?scope=${data.scope.id}&eco=${data.eco.id}`;

  await openAs(page, 'engineer', ecoUrl);
  await expect(page.getByTestId('pdm-eco-impact')).toContainText('P-100');
  await page.getByTestId('pdm-eco-submit-btn').click();
  const modal = page.getByTestId('pdm-eco-submit-modal');
  await modal.getByTestId(`pdm-eco-approver-${data.users.qa.id}`).check();
  await modal.getByTestId(`pdm-eco-approver-${data.users.director.id}`).check();
  const [submitted] = await Promise.all([
    page.waitForResponse((res) => res.request().method() === 'POST' && /\/ecos\/[^/]+\/submit$/.test(new URL(res.url()).pathname)),
    modal.getByTestId('pdm-eco-submit-confirm').click(),
  ]);
  expect(submitted.status()).toBe(200);
  const approvalId = ((await submitted.json()) as { result: Eco }).result.lastApprovalId!;

  // 상신한 뒤 같은 부품을 쓰는 상위가 하나 더 발행돼 지금의 영향은 달라진다.
  await data.sync();
  await data.releaseParent(await data.part('P-200', '커버'), data.leaf);
  await openAs(page, 'engineer', ecoUrl);
  await expect(page.getByTestId('pdm-eco-impact')).toContainText('P-200');

  const evidence = page.getByTestId('eco-impact-evidence');
  const expectEvidence = async () => {
    await expect(evidence).toContainText('상위 경로 1건');
    await expect(evidence).toContainText('P-100');
    await expect(evidence).toContainText('하우징');
    await expect(evidence).not.toContainText('P-200');
  };
  for (const [login, done] of [
    ['qa', '결재 대기'],
    ['director', '승인됨'],
  ] as const) {
    await openAs(page, login, `/approvals?box=mine&id=${approvalId}`);
    await expectEvidence();
    const [approved] = await Promise.all([
      page.waitForResponse((res) => res.request().method() === 'POST' && /\/approvals\/[^/]+\/approve$/.test(new URL(res.url()).pathname)),
      page.getByTestId('approve-approval-btn').click(),
    ]);
    expect(approved.status()).toBe(200);
    await expect(page.getByTestId('approval-detail')).toContainText(done);
    await expectEvidence();
  }

  await openAs(page, 'engineer', ecoUrl);
  await page.getByTestId('pdm-eco-ecn-link').click();
  await expect(page.getByTestId('pdm-ecn-detail')).toContainText(data.eco.number);
  await expectEvidence();

  tracker.assertClean();
});

test('E2E 대상이 여러 개인 ECO → 접힌 근거를 키보드로 펼쳐 보고 승인 → ECN에서도 접힌 근거', async ({ page, request }) => {
  const tracker = attachRuntimeErrorTracker(page);
  const data = await seed(request);
  const items: unknown[] = [];
  for (const n of [1, 2, 3, 4]) {
    const leaf = await data.part(`M-${n}`, `부품 ${n}`);
    await data.releaseParent(await data.part(`T-${n}`, `조립품 ${n}`), leaf, [data.item('PART', leaf)]);
    items.push(data.item('PART', await data.post<Part>(`${data.base}/parts/${leaf.id}/revisions`, { change: 'NEW_REVISION' }), leaf));
  }
  const eco = await data.draft('부품 일괄 변경', items);
  const submitted = await data.post<Eco>(`${data.base}/ecos/${eco.id}/submit`, { approverIds: [data.users.qa.id] });

  const evidence = page.getByTestId('eco-impact-evidence');
  const summary = (n: number) => evidence.getByRole('button', { name: new RegExp(`M-${n} .*영향 있음.*상위 경로 1건`) });
  const expectCollapsed = async () => {
    for (const n of [1, 2, 3, 4]) await expect(summary(n)).toHaveAttribute('aria-expanded', 'false');
    await expect(evidence).not.toContainText('T-2');
  };

  await openAs(page, 'qa', `/approvals?box=mine&id=${submitted.lastApprovalId}`);
  await expectCollapsed();
  await summary(2).focus();
  await page.keyboard.press('Enter');
  await expect(summary(2)).toHaveAttribute('aria-expanded', 'true');
  await expect(evidence).toContainText('T-2');
  await expect(evidence).toContainText('조립품 2');
  await expect(evidence).not.toContainText('T-3');
  await page.keyboard.press('Space');
  await expectCollapsed();

  const [approved] = await Promise.all([
    page.waitForResponse((res) => res.request().method() === 'POST' && /\/approvals\/[^/]+\/approve$/.test(new URL(res.url()).pathname)),
    page.getByTestId('approve-approval-btn').click(),
  ]);
  expect(approved.status()).toBe(200);
  await expect(page.getByTestId('approval-detail')).toContainText('승인됨');

  await openAs(page, 'engineer', `/pdm/eco?scope=${data.scope.id}&eco=${eco.id}`);
  await page.getByTestId('pdm-eco-ecn-link').click();
  await expect(page.getByTestId('pdm-ecn-detail')).toContainText(eco.number);
  await expectCollapsed();
  await summary(3).click();
  await expect(evidence).toContainText('T-3');

  tracker.assertClean();
});

test('E2E 영향 다시 계산 실패 → 이전 계산 결과라고 알리고 결과는 남김 → 키보드로 다시 계산하면 안내가 사라짐', async ({ page, request }) => {
  const tracker = attachRuntimeErrorTracker(page);
  const data = await seed(request);
  const impact = page.getByTestId('pdm-eco-impact');
  const reload = page.getByTestId('pdm-eco-impact-reload');
  const notice = impact.getByRole('status').filter({ hasText: '이전 계산 결과입니다' });

  await openAs(page, 'engineer', `/pdm/eco?scope=${data.scope.id}&eco=${data.eco.id}`);
  await expect(impact).toContainText('P-100');
  await expect(notice).toHaveCount(0);

  const url = `**${data.base}/ecos/${data.eco.id}/impact`;
  await page.route(url, (route) => route.fulfill({ status: 400, json: { code: 'VALIDATION_FAILED', message: '계산 실패' } }));
  await reload.focus();
  await page.keyboard.press('Enter');
  await expect(notice).toBeVisible();
  await expect(impact.getByRole('alert')).toBeVisible();
  await expect(impact).toContainText('P-100');

  await page.unroute(url);
  await expect(reload).toBeEnabled();
  await reload.focus();
  await page.keyboard.press('Enter');
  await expect(notice).toHaveCount(0);
  await expect(impact.getByRole('alert')).toHaveCount(0);
  await expect(impact).toContainText('P-100');
  tracker.assertClean();
});
