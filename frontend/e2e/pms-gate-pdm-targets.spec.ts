import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import type { Approval, BomDetail, Eco, Gate, Part, PdmRevisionView, Project } from '../src/api/types';
import {
  assertNoPageHorizontalOverflow,
  attachRuntimeErrorTracker,
  fetchDemoUsers,
  SAMPLE_SHA256_V1,
  switchDemoUser,
  uniqueProjectCode,
  waitForFontsAndIdle,
} from './helpers';

interface Item {
  entityType: 'PART' | 'BOM';
  entityId: string;
  fromRevisionId?: string;
  toRevisionId: string;
}

async function read<T>(request: APIRequestContext, path: string, login: string): Promise<T> {
  const res = await request.get(`/api/v1${path}`, { headers: { 'X-Demo-User': login } });
  expect(res.ok(), `GET ${path}: ${await res.text()}`).toBeTruthy();
  return (await res.json()) as T;
}

/** 발행한 품목과 EBOM이 있는 PDM 범위와, 그 범위를 모르는 결재자와 조회자가 있는 프로젝트를 만든다. */
async function seed(request: APIRequestContext) {
  const users = await fetchDemoUsers(request);
  const created = await request.post('/api/v1/pdm/scopes', {
    headers: { 'X-Demo-User': 'pm' },
    data: { code: uniqueProjectCode('GPT'), name: '게이트 대상 E2E' },
  });
  expect(created.status(), await created.text()).toBe(201);
  const scopeId = ((await created.json()) as { id: string }).id;
  const scope = `/pdm/scopes/${scopeId}`;
  const write = async <T>(method: 'post' | 'put', suffix: string, data: unknown): Promise<T> => {
    const { scopeVersion } = await read<{ scopeVersion: number }>(request, scope, 'pm');
    const res = await request[method](`/api/v1${scope}${suffix}`, {
      headers: { 'X-Demo-User': 'pm', 'If-Match': `"${scopeVersion}"` },
      data,
    });
    expect(res.ok(), `${method} ${suffix}: ${await res.text()}`).toBeTruthy();
    return ((await res.json()) as { result: T }).result;
  };
  await write('put', `/members/${users.qa.id}`, { role: 'APPROVER' });

  const release = async (items: Item[]) => {
    const eco = await write<Eco>('post', '/ecos', { number: uniqueProjectCode('ECO'), title: '발행' });
    await write('put', `/ecos/${eco.id}`, { title: '발행', items });
    const { lastApprovalId } = await write<Eco>('post', `/ecos/${eco.id}/submit`, { approverIds: [users.qa.id] });
    const { projectVersion } = await read<Approval>(request, `/approvals/${lastApprovalId}`, 'qa');
    const approved = await request.post(`/api/v1/approvals/${lastApprovalId}/approve`, {
      headers: { 'X-Demo-User': 'qa', 'If-Match': `"${projectVersion}"` },
      data: {},
    });
    expect(approved.ok(), await approved.text()).toBeTruthy();
  };
  const newPart = (name: string) => write<Part>('post', '/parts', { number: uniqueProjectCode('GP'), name, unit: 'EA' });
  const root = await newPart('구동 모듈');
  const child = await newPart('회전자');
  const emptyBom = await write<BomDetail>('post', '/boms', { rootPartId: root.id, rootPartRevisionId: root.revision.revisionId });
  const bom = await write<BomDetail>('put', `/boms/${emptyBom.id}`, {
    rootPartRevisionId: root.revision.revisionId,
    lines: [{ sortNo: 10, childPartId: child.id, childPartRevisionId: child.revision.revisionId, quantity: '1', unit: 'EA' }],
  });
  await release([
    { entityType: 'PART', entityId: root.id, toRevisionId: root.revision.revisionId },
    { entityType: 'PART', entityId: child.id, toRevisionId: child.revision.revisionId },
    { entityType: 'BOM', entityId: bom.id, toRevisionId: bom.revision.revisionId },
  ]);
  /** 발행된 EBOM을 원본으로 같은 품목의 MBOM을 만들어 발행한다. */
  const releaseMbom = async () => {
    const mbom = await write<BomDetail>('post', '/boms/mbom', { sourceBomId: bom.id, sourceRevisionId: bom.revision.revisionId });
    await release([{ entityType: 'BOM', entityId: mbom.id, toRevisionId: mbom.revision.revisionId }]);
    return mbom;
  };
  /** 회전자에 새 발행본을 낸다. */
  const rerelease = async () => {
    const next = await write<{ revision: PdmRevisionView }>('post', `/parts/${child.id}/revisions`, { change: 'NEW_REVISION' });
    await release([
      {
        entityType: 'PART',
        entityId: child.id,
        fromRevisionId: child.revision.revisionId,
        toRevisionId: next.revision.revisionId,
      },
    ]);
    return next.revision;
  };

  const projectRes = await request.post('/api/v1/projects', {
    headers: { 'X-Demo-User': 'pm' },
    data: {
      code: uniqueProjectCode('GPT'),
      name: '게이트 PDM 대상 E2E',
      startDate: '2027-01-01',
      endDate: '2027-06-30',
      members: [
        { userId: users.director.id, role: 'APPROVER' },
        { userId: users.viewer.id, role: 'VIEWER' },
      ],
    },
  });
  expect(projectRes.status(), await projectRes.text()).toBe(201);
  const project = (await projectRes.json()) as Project;
  const planGate = async () =>
    (await read<{ items: Gate[] }>(request, `/projects/${project.id}/gates`, 'pm')).items.find((gate) => gate.stage === 'PLAN')!;

  // 상신에는 승인된 필수 산출물이 있어야 한다.
  const post = async <T>(path: string, login: string, data: unknown): Promise<T> => {
    const { projectVersion } = await read<Project>(request, `/projects/${project.id}`, 'pm');
    const res = await request.post(`/api/v1${path}`, { headers: { 'X-Demo-User': login, 'If-Match': `"${projectVersion}"` }, data });
    expect(res.ok(), `${path}: ${await res.text()}`).toBeTruthy();
    return ((await res.json()) as { result: T }).result;
  };
  const deliverables = `/projects/${project.id}/deliverables`;
  const deliverable = await post<{ id: string }>(deliverables, 'pm', {
    gateId: (await planGate()).id,
    title: '필수 기획서',
    ownerId: users.pm.id,
    required: true,
  });
  const revisions = `${deliverables}/${deliverable.id}/revisions`;
  const draft = await post<{ id: string }>(revisions, 'pm', {
    note: 'v1',
    fileName: 'plan_v1.pdf',
    sizeBytes: 4096,
    sha256: SAMPLE_SHA256_V1,
  });
  const submitted = await post<Approval>(`${revisions}/${draft.id}/submit`, 'pm', { approverIds: [users.director.id] });
  await post(`/approvals/${submitted.id}/approve`, 'director', {});
  return { users, scopeId, root, child, bom, releaseMbom, rerelease, project, planGate };
}

async function loginAt(page: Page, login: string, url: string): Promise<void> {
  await page.goto('/dashboard');
  await switchDemoUser(page, login);
  await page.goto(url);
  await waitForFontsAndIdle(page);
}

/** 마우스 없이 대상 하나를 지정한다. */
async function addWithKeyboard(page: Page, scopeId: string, type: 'PART' | 'BOM', id: string): Promise<void> {
  const open = page.getByTestId('add-gate-pdm-target-btn-PLAN');
  await expect(open).toBeEnabled();
  await open.focus();
  await page.keyboard.press('Enter');
  const modal = page.getByTestId('add-gate-pdm-target-modal');
  const label = type === 'PART' ? '품목' : 'BOM';
  await expect(modal.getByLabel('PDM 범위').locator(`option[value="${scopeId}"]`)).toHaveCount(1);
  await modal.getByLabel('PDM 범위').selectOption(scopeId);
  if (type === 'BOM') {
    await modal.getByRole('radio', { name: '품목' }).focus();
    await page.keyboard.press('ArrowRight');
    await expect(modal.getByRole('radio', { name: 'BOM' })).toBeChecked();
  }
  const select = modal.getByRole('combobox', { name: label, exact: true });
  await expect(select.locator(`option[value="${id}"]`)).toHaveCount(1);
  await select.selectOption(id);
  await expect(modal.getByText('(최신 발행본)')).toBeVisible();
  const submit = modal.getByRole('button', { name: '대상 지정' });
  await expect(submit).toBeEnabled();
  await submit.focus();
  await page.keyboard.press('Enter');
  await expect(modal).toHaveCount(0);
  await expect(open).toBeFocused();
}

async function submitGate(page: Page, approverId: string): Promise<void> {
  await page.getByTestId('open-submit-gate-btn-PLAN').click();
  await page.getByTestId(`gate-approver-checkbox-${approverId}`).check();
  await page.getByTestId('confirm-submit-gate-btn').click();
  await expect(page.getByTestId('gate-card-PLAN')).toContainText('결재 진행 중');
}

test('PDM 대상 지정 → 상신 → 새 발행본으로 승인 거절 → 다시 지정 → 승인 → 기준선 확인', async ({ page, request }) => {
  const tracker = attachRuntimeErrorTracker(page);
  const { users, scopeId, root, child, bom, rerelease, project, planGate } = await seed(request);
  const gatesUrl = `/projects/${project.id}?tab=gates`;
  const card = page.getByTestId('gate-card-PLAN');
  const targets = page.getByTestId('gate-pdm-targets-PLAN');

  // PDM을 모르는 결재자에게 대상이 없는 게이트는 지금 화면 그대로다.
  await loginAt(page, 'director', gatesUrl);
  await expect(card).toBeVisible();
  await expect(targets).toHaveCount(0);

  await loginAt(page, 'pm', gatesUrl);
  await addWithKeyboard(page, scopeId, 'PART', child.id);
  await expect(targets.getByRole('listitem')).toHaveCount(1);
  await addWithKeyboard(page, scopeId, 'BOM', bom.id);
  await expect(targets.getByRole('listitem')).toHaveCount(2);
  await expect(targets.getByRole('listitem').nth(1)).toContainText('BOM · EBOM');
  await expect(targets.getByRole('listitem').nth(1)).toContainText(root.number);

  await submitGate(page, users.director.id);
  await expect(targets.getByRole('listitem')).toHaveCount(2);
  await expect(targets.getByRole('button')).toHaveCount(0);

  // 결재 중에 새 발행본이 나오면 PDM을 볼 수 없는 결재자에게는 일반 이유만 보이고 결재는 대기로 남는다.
  const released = await rerelease();
  const approvalId = (await planGate()).activeRequestId!;
  await loginAt(page, 'director', gatesUrl);
  await expect(targets).toHaveText('PDM 대상접근 제한된 항목 있음');
  await page.goto(`/approvals?box=mine&id=${approvalId}`);
  await page.getByTestId('approve-approval-btn').click();
  const banner = page.getByTestId('api-error-banner');
  await expect(banner).toContainText('GATE_BLOCKED');
  await expect(banner).toContainText('접근이 제한된 PDM 대상의 조건이 맞지 않습니다.');
  await expect(banner).not.toContainText(child.id);
  expect((await read<Approval>(request, `/approvals/${approvalId}`, 'director')).status).toBe('PENDING');
  await expect(page.getByTestId('approve-approval-btn')).toBeEnabled();

  // PM은 어느 대상인지 보고, 산출물 탭으로 가는 연결은 없다.
  await loginAt(page, 'pm', gatesUrl);
  await expect(targets.getByRole('listitem').filter({ hasText: child.number })).toContainText('확인 필요');
  await expect(page.getByTestId('gate-violations-PLAN')).toContainText('새 발행본이 나왔습니다');
  await expect(page.getByTestId('gate-violations-PLAN').getByRole('button')).toHaveCount(0);

  // 회수하고 새 발행본으로 다시 지정한다.
  await page.goto(`/approvals?box=sent&id=${approvalId}`);
  await page.getByTestId('withdraw-approval-btn').click();
  await expect(page.getByTestId('approval-detail')).toContainText('회수됨');
  await page.goto(gatesUrl);
  await targets.getByRole('button', { name: `품목 ${child.number} 제거` }).click();
  await expect(targets.getByRole('listitem')).toHaveCount(1);
  await addWithKeyboard(page, scopeId, 'PART', child.id);
  await expect(targets.getByRole('listitem').filter({ hasText: child.number })).toContainText(`지정 개정 ${released.revisionLabel}`);
  await submitGate(page, users.director.id);

  const second = (await planGate()).activeRequestId!;
  await loginAt(page, 'director', `/approvals?box=mine&id=${second}`);
  await page.getByTestId('approve-approval-btn').click();
  await expect(page.getByTestId('approval-detail')).toContainText('승인됨');

  // PM은 고정된 개정을 PDM 화면으로 연다.
  await loginAt(page, 'pm', gatesUrl);
  await expect(card).toContainText('통과 완료');
  await card.getByRole('button', { name: /고정된 항목 보기/ }).click();
  const pinned = card.getByRole('list', { name: '기획 (PLAN) 기준선 항목' }).getByRole('listitem');
  await expect(pinned).toHaveCount(3);
  await expect(pinned.filter({ hasText: 'BOM · EBOM' })).toContainText('구동 모듈');
  await pinned.getByRole('link', { name: `${child.number} 회전자` }).click();
  await expect(page).toHaveURL(`/pdm/parts?scope=${scopeId}&part=${child.id}&revision=${released.revisionId}`);

  // PDM을 볼 수 없는 사람에게는 이름도 개수도 없다.
  await loginAt(page, 'viewer', gatesUrl);
  await card.getByRole('button', { name: /고정된 항목 보기/ }).click();
  await expect(card.getByText('접근 제한된 항목 있음')).toBeVisible();
  await expect(pinned).toHaveCount(1);
  await expect(pinned).toContainText('필수 기획서');
  await expect(card).not.toContainText(child.number);
  tracker.assertClean();
});

test('같은 품목의 EBOM과 MBOM을 화면에서 용도로 구분해 지정하고 기준선에서 확인한다', async ({ page, request }) => {
  const tracker = attachRuntimeErrorTracker(page);
  const { users, scopeId, root, bom, releaseMbom, project, planGate } = await seed(request);
  const mbom = await releaseMbom();
  const gatesUrl = `/projects/${project.id}?tab=gates`;
  const card = page.getByTestId('gate-card-PLAN');
  const targets = page.getByTestId('gate-pdm-targets-PLAN').getByRole('listitem');

  await loginAt(page, 'pm', gatesUrl);
  await page.getByTestId('add-gate-pdm-target-btn-PLAN').click();
  const modal = page.getByTestId('add-gate-pdm-target-modal');
  await modal.getByLabel('PDM 범위').selectOption(scopeId);
  await modal.getByRole('radio', { name: 'BOM' }).check();
  await expect(modal.locator(`option[value="${mbom.id}"]`)).toHaveText(`${root.number} 구동 모듈 · MBOM`);
  await expect(modal.locator(`option[value="${bom.id}"]`)).toHaveText(`${root.number} 구동 모듈 · EBOM`);
  await modal.getByRole('button', { name: '취소' }).click();

  await addWithKeyboard(page, scopeId, 'BOM', mbom.id);
  await expect(targets).toHaveCount(1);
  await expect(targets).toContainText('BOM · MBOM');
  await addWithKeyboard(page, scopeId, 'BOM', bom.id);
  await expect(targets).toHaveCount(2);
  await expect(targets.nth(1)).toContainText('BOM · EBOM');

  await submitGate(page, users.director.id);
  await loginAt(page, 'director', `/approvals?box=mine&id=${(await planGate()).activeRequestId!}`);
  await page.getByTestId('approve-approval-btn').click();
  await expect(page.getByTestId('approval-detail')).toContainText('승인됨');

  await loginAt(page, 'pm', gatesUrl);
  await card.getByRole('button', { name: /고정된 항목 보기/ }).click();
  const pinned = card.getByRole('list', { name: '기획 (PLAN) 기준선 항목' }).getByRole('listitem');
  await expect(pinned).toHaveCount(3);
  await expect(pinned.filter({ hasText: 'BOM · EBOM' })).toHaveCount(1);
  await pinned.filter({ hasText: 'BOM · MBOM' }).getByRole('link', { name: `${root.number} 구동 모듈` }).click();
  await expect(page).toHaveURL(`/pdm/bom?scope=${scopeId}&bom=${mbom.id}&bomRev=${mbom.revision.revisionId}`);
  tracker.assertClean();
});

test('다른 사람이 먼저 바꾼 게이트에 지정하면 다시 보내지 않고 최신 목록을 보여 준다', async ({ page, request }) => {
  const tracker = attachRuntimeErrorTracker(page);
  const { scopeId, child, bom, project, planGate } = await seed(request);
  await loginAt(page, 'pm', `/projects/${project.id}?tab=gates`);
  await expect(page.getByTestId('add-gate-pdm-target-btn-PLAN')).toBeVisible();

  const path = `/api/v1/projects/${project.id}/gates/${(await planGate()).id}/pdm-targets`;
  const { projectVersion } = await read<Project>(request, `/projects/${project.id}`, 'pm');
  const other = await request.post(path, {
    headers: { 'X-Demo-User': 'pm', 'If-Match': `"${projectVersion}"` },
    data: { entityType: 'BOM', entityId: bom.id, revisionId: bom.revision.revisionId },
  });
  expect(other.status(), await other.text()).toBe(201);

  const posts: number[] = [];
  page.on('response', (res) => {
    if (res.request().method() === 'POST' && res.url().endsWith('/pdm-targets')) posts.push(res.status());
  });
  await addWithKeyboard(page, scopeId, 'PART', child.id);
  const targets = page.getByTestId('gate-pdm-targets-PLAN');
  await expect(targets.getByRole('alert')).toContainText('자동으로 다시 보내지 않았습니다');
  await expect(targets.getByRole('listitem')).toHaveCount(1);
  await expect(targets.getByRole('listitem')).toContainText('BOM · EBOM');
  await waitForFontsAndIdle(page);
  expect(posts).toEqual([409]);

  await page.setViewportSize({ width: 375, height: 812 });
  await assertNoPageHorizontalOverflow(page);
  await addWithKeyboard(page, scopeId, 'PART', child.id);
  await expect(targets.getByRole('listitem')).toHaveCount(2);
  expect(posts).toEqual([409, 201]);
  tracker.assertClean();
});
