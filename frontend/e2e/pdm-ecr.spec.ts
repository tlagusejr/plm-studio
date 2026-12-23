import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import type { Approval, Ecn, Eco, Ecr, Part, PdmRevisionView } from '../src/api/types';
import { attachRuntimeErrorTracker, fetchDemoUsers, switchDemoUser, uniqueProjectCode, waitForFontsAndIdle } from './helpers';

type Users = Awaited<ReturnType<typeof fetchDemoUsers>>;

/** 범위 하나에 대한 API 도구. 쓰기마다 최신 scopeVersion을 읽어 If-Match로 보낸다. */
async function createScope(request: APIRequestContext, users: Users) {
  const created = await request.post('/api/v1/pdm/scopes', {
    headers: { 'X-Demo-User': 'pm' },
    data: { code: uniqueProjectCode('ECR'), name: `ECR E2E 범위 ${uniqueProjectCode('S')}` },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  const path = `/api/v1/pdm/scopes/${id}`;
  const read = async <T>(suffix: string): Promise<T> => {
    const res = await request.get(`${path}${suffix}`, { headers: { 'X-Demo-User': 'pm' } });
    expect(res.ok(), await res.text()).toBeTruthy();
    return (await res.json()) as T;
  };
  const write = async <T>(method: 'post' | 'put', suffix: string, login: string, data: unknown): Promise<T> => {
    const { scopeVersion } = await read<{ scopeVersion: number }>('');
    const res = await request[method](`${path}${suffix}`, {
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
    await write('put', `/members/${users[login].id}`, 'pm', { role });
  }
  return { id, read, write };
}

async function approvalOf(request: APIRequestContext, id: string, login: string): Promise<Approval> {
  const res = await request.get(`/api/v1/approvals/${id}`, { headers: { 'X-Demo-User': login } });
  expect(res.ok(), await res.text()).toBeTruthy();
  return (await res.json()) as Approval;
}

async function loginAt(page: Page, login: string, url: string): Promise<void> {
  await page.goto('/dashboard');
  await switchDemoUser(page, login);
  await page.goto(url);
  await waitForFontsAndIdle(page);
}

/** 화면의 버튼을 누르고 해당 POST·PUT 응답의 상태를 확인한다. */
async function clickAndExpect(page: Page, testId: string, path: RegExp, status = 200): Promise<void> {
  const [response] = await Promise.all([
    page.waitForResponse((res) => res.request().method() !== 'GET' && path.test(new URL(res.url()).pathname)),
    page.getByTestId(testId).click(),
  ]);
  expect(response.status(), await response.text()).toBe(status);
}

test.describe('PDM ECR → ECO E2E', () => {
  test('E2E-08 ECR 반려 → 초안 2 → 승인 → ECO 생성·대상·승인 → ECN 한 건, 직접 ECO 병행', async ({ page, request }) => {
    const tracker = attachRuntimeErrorTracker(page);
    const users = await fetchDemoUsers(request);
    const scope = await createScope(request, users);
    const part = await scope.write<Part>('post', '/parts', 'engineer', {
      number: `P-${uniqueProjectCode('P')}`,
      name: 'ECR 대상 품목',
      unit: 'EA',
    });

    // ECR 없이 직접 만든 ECO로 A.1을 발행한다.
    const direct = await scope.write<Eco>('post', '/ecos', 'engineer', { number: `ECO-${uniqueProjectCode('D')}`, title: '최초 발행' });
    expect(direct.ecrId).toBeNull();
    await scope.write('put', `/ecos/${direct.id}`, 'engineer', {
      title: '최초 발행',
      items: [{ entityType: 'PART', entityId: part.id, toRevisionId: part.revision.revisionId }],
    });
    const directSubmitted = await scope.write<Eco>('post', `/ecos/${direct.id}/submit`, 'engineer', { approverIds: [users.qa.id] });
    const directApproval = await approvalOf(request, directSubmitted.lastApprovalId!, 'qa');
    const approved = await request.post(`/api/v1/approvals/${directApproval.id}/approve`, {
      headers: { 'X-Demo-User': 'qa', 'If-Match': `"${directApproval.projectVersion}"` },
      data: {},
    });
    expect(approved.ok(), await approved.text()).toBeTruthy();

    // ECR 작성 → 발행 개정 지정 → 상신
    await loginAt(page, 'engineer', `/pdm/ecr?scope=${scope.id}`);
    await page.getByTestId('pdm-open-create-ecr-btn').click();
    const createModal = page.getByTestId('pdm-create-ecr-modal');
    const ecrNumber = `ECR-${uniqueProjectCode('R')}`;
    await createModal.getByTestId('pdm-ecr-number-input').fill(ecrNumber);
    await createModal.getByTestId('pdm-ecr-title-input').fill('플레이트 강도 보강 요청');
    await createModal.getByTestId('pdm-ecr-reason-input').fill('내구 시험에서 균열 발생');
    await createModal.getByTestId('pdm-create-ecr-submit').click();
    await expect(createModal).toHaveCount(0);
    await expect(page).toHaveURL(/ecr=/);
    const ecrId = new URL(page.url()).searchParams.get('ecr')!;

    const ecrPicker = page.getByTestId('pdm-ecr-item-picker');
    await expect(ecrPicker.locator(`option[value="${part.id}"]`)).toHaveCount(1);
    await ecrPicker.getByTestId('pdm-ecr-item-entity').selectOption(part.id);
    await expect(ecrPicker.getByTestId('pdm-ecr-item-revision')).toHaveValue(part.revision.revisionId);
    await ecrPicker.getByTestId('pdm-ecr-item-add-btn').click();
    await clickAndExpect(page, 'pdm-ecr-save-btn', /\/ecrs\/[^/]+$/);

    const submitEcr = async () => {
      await expect(page.getByTestId('pdm-ecr-submit-btn')).toBeEnabled();
      await page.getByTestId('pdm-ecr-submit-btn').click();
      await page.getByTestId(`pdm-ecr-approver-${users.qa.id}`).check();
      await clickAndExpect(page, 'pdm-ecr-submit-confirm', /\/ecrs\/[^/]+\/submit$/);
      await expect(page.getByTestId('pdm-ecr-readonly-reason')).toContainText('결재 중인 ECR');
      return (await scope.read<{ item: Ecr }>(`/ecrs/${ecrId}`)).item.lastApprovalId!;
    };

    // QA 반려 → draft 2
    const first = await submitEcr();
    await loginAt(page, 'qa', `/approvals?box=mine&id=${first}`);
    await page.getByRole('link', { name: /대상 화면 이동/ }).click();
    await expect(page.getByTestId('pdm-ecr-detail')).toContainText(ecrNumber);
    await loginAt(page, 'qa', `/approvals?box=mine&id=${first}`);
    await page.getByTestId('approval-comment-input').fill('영향 범위 보완 필요');
    await clickAndExpect(page, 'reject-approval-btn', /\/approvals\/[^/]+\/reject$/);
    await expect(page.getByTestId('approval-detail')).toContainText('반려됨');

    await loginAt(page, 'engineer', `/pdm/ecr?scope=${scope.id}&ecr=${ecrId}`);
    await expect(page.getByTestId('pdm-ecr-draft-revision')).toHaveText('초안 개정 2');
    await expect(page.getByTestId('pdm-ecr-edit-form')).toBeVisible();

    // 재상신 → 승인. 개정과 ECN은 그대로다.
    const second = await submitEcr();
    await loginAt(page, 'qa', `/approvals?box=mine&id=${second}`);
    await clickAndExpect(page, 'approve-approval-btn', /\/approvals\/[^/]+\/approve$/);
    expect((await scope.read<{ item: Part }>(`/parts/${part.id}`)).item.revision.revisionId).toBe(part.revision.revisionId);
    expect((await scope.read<{ items: Ecn[] }>('/ecns')).items).toHaveLength(1);

    // 승인된 ECR에서 ECO 생성
    await loginAt(page, 'engineer', `/pdm/ecr?scope=${scope.id}&ecr=${ecrId}`);
    await expect(page.getByTestId('pdm-ecr-detail')).toContainText('승인됨');
    await page.getByTestId('pdm-ecr-create-eco-btn').click();
    const ecoNumber = `ECO-${uniqueProjectCode('L')}`;
    await page.getByTestId('pdm-ecr-eco-number-input').fill(ecoNumber);
    await clickAndExpect(page, 'pdm-ecr-eco-submit', /\/ecrs\/[^/]+\/eco$/, 201);
    await expect(page.getByTestId('pdm-ecr-eco-status')).toContainText('초안');

    const next = await scope.write<{ revision: PdmRevisionView }>('post', `/parts/${part.id}/revisions`, 'engineer', {
      change: 'NEW_REVISION',
    });

    // ECO에 새 개정을 대상으로 담아 상신 → 승인
    await page.getByTestId('pdm-ecr-eco-link').click();
    await expect(page.getByTestId('pdm-eco-ecr-link')).toBeVisible();
    const ecoId = new URL(page.url()).searchParams.get('eco')!;
    const ecoPicker = page.getByTestId('pdm-eco-item-picker');
    await expect(ecoPicker.locator(`option[value="${part.id}"]`)).toHaveCount(1);
    await ecoPicker.getByTestId('pdm-eco-item-entity').selectOption(part.id);
    await ecoPicker.getByTestId('pdm-eco-item-from').selectOption(part.revision.revisionId);
    await ecoPicker.getByTestId('pdm-eco-item-to').selectOption(next.revision.revisionId);
    await ecoPicker.getByTestId('pdm-eco-item-add-btn').click();
    await clickAndExpect(page, 'pdm-eco-save-btn', /\/ecos\/[^/]+$/);
    await expect(page.getByTestId('pdm-eco-submit-btn')).toBeEnabled();
    await page.getByTestId('pdm-eco-submit-btn').click();
    await page.getByTestId(`pdm-eco-approver-${users.qa.id}`).check();
    await clickAndExpect(page, 'pdm-eco-submit-confirm', /\/ecos\/[^/]+\/submit$/);
    const linked = (await scope.read<{ item: Eco }>(`/ecos/${ecoId}`)).item;
    await loginAt(page, 'qa', `/approvals?box=mine&id=${linked.lastApprovalId}`);
    await clickAndExpect(page, 'approve-approval-btn', /\/approvals\/[^/]+\/approve$/);

    const ecns = (await scope.read<{ items: Ecn[] }>('/ecns')).items;
    expect(ecns.filter((ecn) => ecn.ecoId === ecoId).map((ecn) => ecn.number)).toEqual([`ECN-${ecoNumber}`]);
    expect(ecns).toHaveLength(2);
    const ecr = (await scope.read<{ item: Ecr }>(`/ecrs/${ecrId}`)).item;
    expect([ecr.status, ecr.draftRevision, ecr.ecoId, ecr.ecoStatus]).toEqual(['APPROVED', 2, ecoId, 'RELEASED']);
    expect((await scope.read<{ item: Part }>(`/parts/${part.id}`)).item.revision.state).toBe('RELEASED');

    await loginAt(page, 'engineer', `/pdm/ecr?scope=${scope.id}&ecr=${ecrId}`);
    await expect(page.getByTestId('pdm-ecr-eco-status')).toContainText('발행 완료');
    await expect(page.getByTestId('pdm-ecr-create-eco-btn')).toHaveCount(0);
    tracker.assertClean();
  });
});
