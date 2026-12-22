import { expect, test } from '@playwright/test';
import {
  attachRuntimeErrorTracker,
  fetchDemoUsers,
  SAMPLE_SHA256_V1,
  SAMPLE_SHA256_V2,
  switchDemoUser,
  uniqueProjectCode,
} from './helpers';

test.describe('PLM Studio Real-API E2E Flows', () => {
  test('Flow 1: PM creates project with members, dashboard matches detail, viewer restricted, outsider denied', async ({
    page,
    request,
  }) => {
    const tracker = attachRuntimeErrorTracker(page);
    const users = await fetchDemoUsers(request);
    const code = uniqueProjectCode('E2E1');

    await page.goto('/projects');
    await switchDemoUser(page, 'pm');

    await page.getByTestId('open-create-project-btn').click();
    await page.getByTestId('create-project-code').fill(code.toLowerCase());
    await page.getByTestId('create-project-name').fill(`E2E 프로젝트 ${code}`);
    await page.getByTestId('create-project-start').fill('2027-01-01');
    await page.getByTestId('create-project-end').fill('2027-06-30');

    // Add engineer (MEMBER), qa (APPROVER), viewer (VIEWER)
    for (const [login, role] of [
      ['engineer', 'MEMBER'],
      ['qa', 'APPROVER'],
      ['viewer', 'VIEWER'],
    ] as const) {
      await page.getByTestId('create-member-user').selectOption(users[login].id);
      await page.getByTestId('create-member-role').selectOption(role);
      await page.getByTestId('add-member-row-btn').click();
    }

    await page.getByTestId('submit-create-project-btn').click();
    await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+/i);
    const projectUrl = page.url();

    // Normalized uppercase code displayed on detail header and overview
    await expect(page.getByRole('heading', { name: new RegExp(code) })).toBeVisible();
    await expect(page.getByTestId('overview-tab').getByText(code, { exact: true })).toBeVisible();

    // Verify dashboard lists the created project
    await page.goto('/dashboard');
    await expect(page.getByRole('link', { name: code, exact: true })).toBeVisible();

    // Switch to viewer -> cannot edit meta or see cancel button
    await page.goto(projectUrl);
    await switchDemoUser(page, 'viewer');
    await expect(page.getByTestId('overview-project-name')).toBeDisabled();
    await expect(page.getByTestId('save-project-meta-btn')).toHaveCount(0);
    await expect(page.getByTestId('open-cancel-project-btn')).toHaveCount(0);

    // Switch to outsider -> project hidden from list and direct URL returns FORBIDDEN
    await switchDemoUser(page, 'outsider');
    await expect(page.getByTestId('project-detail-error')).toBeVisible();
    await expect(page.getByTestId('project-detail-error').getByTestId('api-error-banner')).toContainText('FORBIDDEN');

    await page.goto('/projects');
    await expect(page.getByRole('link', { name: code, exact: true })).toHaveCount(0);

    tracker.assertClean();
  });

  test('Flow 2: WBS tree creation, weight rollup, move, Gantt 1:1 alignment, cycle/FS rejection, reload persistence', async ({
    page,
    request,
  }) => {
    const tracker = attachRuntimeErrorTracker(page);
    const users = await fetchDemoUsers(request);
    const code = uniqueProjectCode('E2E2');

    // Create project via real API as pm
    const createRes = await request.post('/api/v1/projects', {
      headers: { 'X-Demo-User': 'pm' },
      data: {
        code,
        name: `WBS 테스트 ${code}`,
        startDate: '2027-01-01',
        endDate: '2027-06-30',
        members: [{ userId: users.engineer.id, role: 'MEMBER' }],
      },
    });
    expect(createRes.status()).toBe(201);
    const project = (await createRes.json()) as { id: string };

    await page.goto(`/projects/${project.id}?tab=wbs`);
    await switchDemoUser(page, 'pm');

    // Create Parent group task
    await page.getByTestId('open-add-task-btn').click();
    await page.getByTestId('task-title-input').fill('1. 설계 패키지');
    await page.getByTestId('task-start-input').fill('2027-01-01');
    await page.getByTestId('task-end-input').fill('2027-02-28');
    await page.getByTestId('task-weight-input').fill('1');
    await page.getByTestId('save-task-btn').click();
    await expect(page.getByTestId('wbs-tree-pane').getByText('1. 설계 패키지')).toBeVisible();

    // Add Child A (weight 1, progress 100, Jan 1 ~ Jan 15)
    await page.getByRole('button', { name: '1. 설계 패키지 하위 작업 추가' }).click();
    await page.getByTestId('task-title-input').fill('A. 요구사항 확정');
    await page.getByTestId('task-assignee-select').selectOption(users.engineer.id);
    await page.getByTestId('task-start-input').fill('2027-01-01');
    await page.getByTestId('task-end-input').fill('2027-01-15');
    await page.getByTestId('task-weight-input').fill('1');
    await page.getByTestId('task-progress-input').fill('100');
    await page.getByTestId('save-task-btn').click();

    // Add Child B (weight 3, progress 0, Jan 20 ~ Feb 20)
    await page.getByRole('button', { name: '1. 설계 패키지 하위 작업 추가' }).click();
    await page.getByTestId('task-title-input').fill('B. 상세 모델링');
    await page.getByTestId('task-assignee-select').selectOption(users.engineer.id);
    await page.getByTestId('task-start-input').fill('2027-01-20');
    await page.getByTestId('task-end-input').fill('2027-02-20');
    await page.getByTestId('task-weight-input').fill('3');
    await page.getByTestId('task-progress-input').fill('0');
    await page.getByTestId('save-task-btn').click();

    // Weighted rollup: (1*100 + 3*0) / (1+3) = 25.00%
    await expect(page.getByTestId('wbs-project-progress')).toHaveText('25.00%');

    // Add valid FS A -> B
    await page.getByTestId('open-add-dependency-btn').click();
    const predSelect = page.getByTestId('dep-pred-select');
    const succSelect = page.getByTestId('dep-succ-select');
    const predOpt = await predSelect.locator('option', { hasText: 'A. 요구사항 확정' }).getAttribute('value');
    const succOpt = await succSelect.locator('option', { hasText: 'B. 상세 모델링' }).getAttribute('value');
    expect(predOpt).toBeTruthy();
    expect(succOpt).toBeTruthy();
    await predSelect.selectOption(predOpt!);
    await succSelect.selectOption(succOpt!);
    await page.getByTestId('save-dep-btn').click();
    await expect(page.getByTestId('dependency-modal')).toHaveCount(0);

    // Attempt reverse FS B -> A (cycle / date conflict -> 409 FS_CONFLICT)
    await page.getByTestId('open-add-dependency-btn').click();
    await page.getByTestId('dep-pred-select').selectOption(succOpt!);
    await page.getByTestId('dep-succ-select').selectOption(predOpt!);
    await page.getByTestId('save-dep-btn').click();
    await expect(page.getByTestId('dependency-modal').getByTestId('api-error-banner')).toContainText('FS_CONFLICT');
    await page.getByRole('button', { name: '모달 닫기' }).click();

    // Create a second group task '2. 검증 패키지' and move 'B. 상세 모델링' under it (valid WBS move)
    await page.getByTestId('open-add-task-btn').click();
    await page.getByTestId('task-title-input').fill('2. 검증 패키지');
    await page.getByTestId('task-start-input').fill('2027-01-20');
    await page.getByTestId('task-end-input').fill('2027-03-15');
    await page.getByTestId('task-weight-input').fill('3');
    await page.getByTestId('save-task-btn').click();
    await expect(page.getByTestId('wbs-tree-pane').getByText('2. 검증 패키지')).toBeVisible();

    await page.getByRole('button', { name: 'B. 상세 모델링 수정' }).click();
    const pkg2Opt = await page
      .getByTestId('task-parent-select')
      .locator('option', { hasText: '2. 검증 패키지' })
      .getAttribute('value');
    expect(pkg2Opt).toBeTruthy();
    await page.getByTestId('task-parent-select').selectOption(pkg2Opt!);
    await page.getByTestId('save-task-btn').click();
    await expect(page.getByTestId('task-modal')).toHaveCount(0);

    // Verify recalculated rollups after valid move:
    // '1. 설계 패키지' now has only Child A (100%), '2. 검증 패키지' has Child B (0%), project weight 1:3 = 25.00%
    await expect(page.getByTestId('wbs-project-progress')).toHaveText('25.00%');
    await expect(page.getByTestId(`wbs-progress-${pkg2Opt}`)).toHaveText('0.00%');

    // Attempt parent cycle: move '2. 검증 패키지' under its child 'B. 상세 모델링' -> 409 WBS_CYCLE
    await page.getByRole('button', { name: '2. 검증 패키지 수정' }).click();
    await page.getByTestId('task-parent-select').selectOption(succOpt!);
    await page.getByTestId('save-task-btn').click();
    await expect(page.getByTestId('task-modal').getByTestId('api-error-banner')).toContainText('WBS_CYCLE');
    await page.getByRole('button', { name: '모달 닫기' }).click();

    // Verify 1:1 row alignment between tree & Gantt and persistence across reload
    const treeCount = await page.locator('[data-testid="wbs-tree-pane"] [data-row-task-id]').count();
    const ganttCount = await page.locator('[data-testid="gantt-scroll-container"] [data-row-task-id]').count();
    expect(treeCount).toBe(4);
    expect(ganttCount).toBe(4);

    await page.reload();
    await expect(page.getByTestId('wbs-project-progress')).toHaveText('25.00%');
    await expect(page.getByTestId('wbs-tree-pane').getByText('1. 설계 패키지')).toBeVisible();
    await expect(page.getByTestId('wbs-tree-pane').getByText('2. 검증 패키지')).toBeVisible();
    await expect(page.getByTestId('wbs-tree-pane').getByText('A. 요구사항 확정')).toBeVisible();
    await expect(page.getByTestId('wbs-tree-pane').getByText('B. 상세 모델링')).toBeVisible();

    tracker.assertClean();
  });

  test('Flow 3: Engineer submits v1 -> QA rejects with reason -> v2 created -> QA & Director sequentially approve -> v1 history kept', async ({
    page,
    request,
  }) => {
    const tracker = attachRuntimeErrorTracker(page);
    const users = await fetchDemoUsers(request);
    const code = uniqueProjectCode('E2E3');

    const createRes = await request.post('/api/v1/projects', {
      headers: { 'X-Demo-User': 'pm' },
      data: {
        code,
        name: `산출물 결재 ${code}`,
        startDate: '2027-01-01',
        endDate: '2027-06-30',
        members: [
          { userId: users.engineer.id, role: 'MEMBER' },
          { userId: users.qa.id, role: 'APPROVER' },
          { userId: users.director.id, role: 'APPROVER' },
        ],
      },
    });
    const project = (await createRes.json()) as { id: string; projectVersion: number };
    const gatesRes = await request.get(`/api/v1/projects/${project.id}/gates`, { headers: { 'X-Demo-User': 'pm' } });
    const gates = ((await gatesRes.json()) as { items: Array<{ id: string; stage: string }> }).items;
    const planGate = gates.find((g) => g.stage === 'PLAN')!;

    // PM creates required deliverable owned by engineer
    const delivRes = await request.post(`/api/v1/projects/${project.id}/deliverables`, {
      headers: { 'X-Demo-User': 'pm', 'If-Match': `"${project.projectVersion}"` },
      data: { gateId: planGate.id, title: '시스템 요구사항서', ownerId: users.engineer.id, required: true },
    });
    expect(delivRes.status()).toBe(201);
    const deliv = ((await delivRes.json()) as { result: { id: string } }).result;

    // Engineer creates v1 and submits to qa -> director
    await page.goto(`/projects/${project.id}?tab=deliverables`);
    await switchDemoUser(page, 'engineer');

    await page.getByTestId(`new-revision-btn-${deliv.id}`).click();
    await page.getByTestId('rev-note-input').fill('초안 v1 작성');
    await page.getByTestId('rev-filename-input').fill('sys_req_v1.pdf');
    await page.getByTestId('rev-size-input').fill('120000');
    await page.getByTestId('rev-sha256-input').fill(SAMPLE_SHA256_V1);
    await page.getByTestId('save-revision-btn').click();
    await expect(page.getByTestId('revision-item-v1')).toBeVisible();

    await page.getByTestId(`submit-revision-btn-${deliv.id}`).click();
    await page.getByTestId(`rev-approver-checkbox-${users.qa.id}`).check();
    await page.getByTestId(`rev-approver-checkbox-${users.director.id}`).check();
    await page.getByTestId('confirm-submit-revision-btn').click();

    // QA rejects with mandatory reason
    await page.goto('/approvals?box=mine');
    await switchDemoUser(page, 'qa');
    await page.getByText('시스템 요구사항서').first().click();
    await page.getByTestId('approval-comment-input').fill('환경 시험 항목 누락');
    await page.getByTestId('reject-approval-btn').click();
    await expect(page.getByTestId('approval-detail')).toContainText('반려됨');

    // Engineer creates v2 and submits to qa -> director
    await page.goto(`/projects/${project.id}?tab=deliverables`);
    await switchDemoUser(page, 'engineer');
    await page.getByTestId(`new-revision-btn-${deliv.id}`).click();
    await page.getByTestId('rev-note-input').fill('환경 시험 항목 추가 v2');
    await page.getByTestId('rev-filename-input').fill('sys_req_v2.pdf');
    await page.getByTestId('rev-size-input').fill('140000');
    await page.getByTestId('rev-sha256-input').fill(SAMPLE_SHA256_V2);
    await page.getByTestId('save-revision-btn').click();
    await expect(page.getByTestId('revision-item-v2')).toBeVisible();

    await page.getByTestId(`submit-revision-btn-${deliv.id}`).click();
    await page.getByTestId(`rev-approver-checkbox-${users.qa.id}`).check();
    await page.getByTestId(`rev-approver-checkbox-${users.director.id}`).check();
    await page.getByTestId('confirm-submit-revision-btn').click();

    // QA approves step 1
    await page.goto('/approvals?box=mine');
    await switchDemoUser(page, 'qa');
    await page.getByText('시스템 요구사항서').first().click();
    await page.getByTestId('approval-comment-input').fill('1차 QA 승인');
    await page.getByTestId('approve-approval-btn').click();

    // Director approves step 2
    await switchDemoUser(page, 'director');
    await page.getByText('시스템 요구사항서').first().click();
    await page.getByTestId('approval-comment-input').fill('최종 승인');
    await page.getByTestId('approve-approval-btn').click();

    // Verify v2 is APPROVED and v1 REJECTED history is preserved
    await page.goto(`/projects/${project.id}?tab=deliverables`);
    await page.getByTestId(`deliverable-row-${deliv.id}`).click();
    await expect(page.getByTestId('revision-item-v2')).toContainText('승인됨');
    await expect(page.getByTestId('revision-item-v1')).toContainText('반려됨');

    tracker.assertClean();
  });

  test('Flow 4: Approver demoted to VIEWER before submit returns 400 INVALID_INPUT + APPROVER_NOT_ELIGIBLE', async ({
    page,
    request,
  }) => {
    const tracker = attachRuntimeErrorTracker(page);
    const users = await fetchDemoUsers(request);
    const code = uniqueProjectCode('E2E4');

    const createRes = await request.post('/api/v1/projects', {
      headers: { 'X-Demo-User': 'pm' },
      data: {
        code,
        name: `부적격 결재자 검증 ${code}`,
        startDate: '2027-01-01',
        endDate: '2027-06-30',
        members: [
          { userId: users.engineer.id, role: 'MEMBER' },
          { userId: users.qa.id, role: 'APPROVER' },
        ],
      },
    });
    const project = (await createRes.json()) as { id: string; projectVersion: number };
    const gatesRes = await request.get(`/api/v1/projects/${project.id}/gates`, { headers: { 'X-Demo-User': 'pm' } });
    const planGate = ((await gatesRes.json()) as { items: Array<{ id: string; stage: string }> }).items.find(
      (g) => g.stage === 'PLAN',
    )!;

    const delivRes = await request.post(`/api/v1/projects/${project.id}/deliverables`, {
      headers: { 'X-Demo-User': 'pm', 'If-Match': `"${project.projectVersion}"` },
      data: { gateId: planGate.id, title: '테스트 문서', ownerId: users.pm.id, required: true },
    });
    const delivEnv = (await delivRes.json()) as { projectVersion: number; result: { id: string } };

    const revRes = await request.post(`/api/v1/projects/${project.id}/deliverables/${delivEnv.result.id}/revisions`, {
      headers: { 'X-Demo-User': 'pm', 'If-Match': `"${delivEnv.projectVersion}"` },
      data: { note: 'v1', fileName: 'doc_v1.pdf', sizeBytes: 1024, sha256: SAMPLE_SHA256_V1 },
    });
    const revEnv = (await revRes.json()) as { projectVersion: number; result: { id: string } };

    // Open UI and select qa while qa is still APPROVER
    await page.goto(`/projects/${project.id}?tab=deliverables`);
    await switchDemoUser(page, 'pm');
    await page.getByTestId(`submit-revision-btn-${delivEnv.result.id}`).click();
    await page.getByTestId(`rev-approver-checkbox-${users.qa.id}`).check();

    // Right before submit, demote qa to VIEWER via API
    const demoteRes = await request.put(`/api/v1/projects/${project.id}/members/${users.qa.id}`, {
      headers: { 'X-Demo-User': 'pm', 'If-Match': `"${revEnv.projectVersion}"` },
      data: { role: 'VIEWER' },
    });
    expect(demoteRes.status()).toBe(200);
    const demoteEnv = (await demoteRes.json()) as { projectVersion: number };

    // Forward the real browser UI submit request with the post-demotion If-Match (real backend, no mock)
    // so we assert BOTH real HTTP 400 INVALID_INPUT + APPROVER_NOT_ELIGIBLE and UI error banner rendering
    const submitPath = `/api/v1/projects/${project.id}/deliverables/${delivEnv.result.id}/revisions/${revEnv.result.id}/submit`;
    await page.route(`**${submitPath}`, async (route) => {
      const headers = {
        ...route.request().headers(),
        'if-match': `"${demoteEnv.projectVersion}"`,
      };
      await route.continue({ headers });
    });

    const [uiSubmitResponse] = await Promise.all([
      page.waitForResponse((res) => res.url().includes(submitPath) && res.request().method() === 'POST'),
      page.getByTestId('confirm-submit-revision-btn').click(),
    ]);
    await page.unroute(`**${submitPath}`);

    expect(uiSubmitResponse.status()).toBe(400);
    const errBody = (await uiSubmitResponse.json()) as {
      code: string;
      violations: Array<{ code: string; field?: string }>;
    };
    expect(errBody.code).toBe('INVALID_INPUT');
    expect(errBody.violations.some((v) => v.code === 'APPROVER_NOT_ELIGIBLE')).toBe(true);
    await expect(page.getByTestId('submit-revision-modal').getByTestId('api-error-banner')).toContainText(
      'INVALID_INPUT',
    );
    await expect(page.getByTestId('submit-revision-modal').getByTestId('api-error-banner')).toContainText(
      'APPROVER_NOT_ELIGIBLE',
    );

    // Confirm no approval was created
    const sentRes = await request.get('/api/v1/approvals?box=sent', { headers: { 'X-Demo-User': 'pm' } });
    const sentItems = ((await sentRes.json()) as { items: Array<{ projectId: string }> }).items;
    expect(sentItems.filter((a) => a.projectId === project.id)).toHaveLength(0);

    tracker.assertClean();
  });

  test('Flow 5: Gate blocked -> ticket resolved -> gate submitted -> new blocker rejects final approval -> resolved -> passed & next stage OPEN', async ({
    page,
    request,
  }) => {
    const tracker = attachRuntimeErrorTracker(page);
    const users = await fetchDemoUsers(request);
    const code = uniqueProjectCode('E2E5');

    const createRes = await request.post('/api/v1/projects', {
      headers: { 'X-Demo-User': 'pm' },
      data: {
        code,
        name: `게이트 통과 시나리오 ${code}`,
        startDate: '2027-01-01',
        endDate: '2027-06-30',
        members: [
          { userId: users.engineer.id, role: 'MEMBER' },
          { userId: users.qa.id, role: 'APPROVER' },
        ],
      },
    });
    const project = (await createRes.json()) as { id: string; projectVersion: number };
    const gatesRes = await request.get(`/api/v1/projects/${project.id}/gates`, { headers: { 'X-Demo-User': 'pm' } });
    const planGate = ((await gatesRes.json()) as { items: Array<{ id: string; stage: string }> }).items.find(
      (g) => g.stage === 'PLAN',
    )!;

    // Create required deliverable + v1 + approve it
    let ver = project.projectVersion;
    const dRes = await request.post(`/api/v1/projects/${project.id}/deliverables`, {
      headers: { 'X-Demo-User': 'pm', 'If-Match': `"${ver}"` },
      data: { gateId: planGate.id, title: '필수 기획서', ownerId: users.pm.id, required: true },
    });
    const dEnv = (await dRes.json()) as { projectVersion: number; result: { id: string } };
    ver = dEnv.projectVersion;

    const rRes = await request.post(`/api/v1/projects/${project.id}/deliverables/${dEnv.result.id}/revisions`, {
      headers: { 'X-Demo-User': 'pm', 'If-Match': `"${ver}"` },
      data: { note: 'v1', fileName: 'plan_v1.pdf', sizeBytes: 4096, sha256: SAMPLE_SHA256_V1 },
    });
    const rEnv = (await rRes.json()) as { projectVersion: number; result: { id: string } };
    ver = rEnv.projectVersion;

    // Also create blocking ticket on PLAN gate
    const tRes = await request.post(`/api/v1/projects/${project.id}/tickets`, {
      headers: { 'X-Demo-User': 'pm', 'If-Match': `"${ver}"` },
      data: {
        kind: 'ISSUE',
        title: '초기 차단 이슈',
        description: '게이트 통과 전 해소 필요',
        ownerId: users.pm.id,
        gateId: planGate.id,
        severity: 'HIGH',
        blocking: true,
        dueDate: '2027-01-15',
      },
    });
    const tEnv = (await tRes.json()) as { projectVersion: number; result: { id: string } };
    ver = tEnv.projectVersion;

    // Verify both violations visible in UI
    await page.goto(`/projects/${project.id}?tab=gates`);
    await switchDemoUser(page, 'pm');
    await expect(page.getByTestId('gate-violations-PLAN')).toContainText('필수 산출물 미승인');
    await expect(page.getByTestId('gate-violations-PLAN')).toContainText('미해결 차단 티켓');

    // Submit & approve deliverable
    const subD = await request.post(
      `/api/v1/projects/${project.id}/deliverables/${dEnv.result.id}/revisions/${rEnv.result.id}/submit`,
      {
        headers: { 'X-Demo-User': 'pm', 'If-Match': `"${ver}"` },
        data: { approverIds: [users.qa.id] },
      },
    );
    const subDEnv = (await subD.json()) as { projectVersion: number; result: { id: string } };
    ver = subDEnv.projectVersion;

    const appD = await request.post(`/api/v1/approvals/${subDEnv.result.id}/approve`, {
      headers: { 'X-Demo-User': 'qa', 'If-Match': `"${ver}"` },
      data: { comment: '승인' },
    });
    ver = ((await appD.json()) as { projectVersion: number }).projectVersion;

    // Click blocking ticket violation link -> resolve ticket in UI
    await page.reload();
    await page.getByTestId(`violation-deeplink-BLOCKING_TICKET_OPEN-${tEnv.result.id}`).click();
    await page.getByTestId(`resolve-ticket-btn-${tEnv.result.id}`).click();
    await expect(page.getByTestId(`ticket-row-${tEnv.result.id}`)).toContainText('해결됨');

    // PM submits PLAN gate
    await page.getByTestId('project-tab-gates').click();
    await page.getByTestId('open-submit-gate-btn-PLAN').click();
    await page.getByTestId(`gate-approver-checkbox-${users.qa.id}`).check();
    await page.getByTestId('confirm-submit-gate-btn').click();
    await expect(page.getByTestId('gate-card-PLAN')).toContainText('결재 대기');

    // Add a NEW blocking ticket while gate is IN_REVIEW
    const projNow = (await (await request.get(`/api/v1/projects/${project.id}`, { headers: { 'X-Demo-User': 'pm' } })).json()) as {
      projectVersion: number;
    };
    const t2Res = await request.post(`/api/v1/projects/${project.id}/tickets`, {
      headers: { 'X-Demo-User': 'pm', 'If-Match': `"${projNow.projectVersion}"` },
      data: {
        kind: 'ISSUE',
        title: '심사 중 신규 블로커',
        ownerId: users.pm.id,
        gateId: planGate.id,
        severity: 'HIGH',
        blocking: true,
      },
    });
    const t2Env = (await t2Res.json()) as { projectVersion: number; result: { id: string } };

    // QA tries to approve gate -> rejected with 409 GATE_BLOCKED
    await page.goto('/approvals?box=mine');
    await switchDemoUser(page, 'qa');
    await page.getByText('PLAN').first().click();
    await page.getByTestId('approve-approval-btn').click();
    await expect(page.getByTestId('api-error-banner')).toContainText('GATE_BLOCKED');

    // PM resolves the new blocker
    await request.patch(`/api/v1/projects/${project.id}/tickets/${t2Env.result.id}`, {
      headers: { 'X-Demo-User': 'pm', 'If-Match': `"${t2Env.projectVersion}"` },
      data: { status: 'RESOLVED' },
    });

    // QA refreshes and approves gate -> succeeds!
    await page.reload();
    await page.getByText('PLAN').first().click();
    await page.getByTestId('approve-approval-btn').click();

    // Verify PLAN PASSED with baselineId, DESIGN OPEN, and audit recorded
    await page.goto(`/projects/${project.id}?tab=gates`);
    await switchDemoUser(page, 'pm');
    await expect(page.getByTestId('gate-card-PLAN')).toContainText('통과 완료');
    await expect(page.getByTestId('gate-baseline-PLAN')).toBeVisible();
    await expect(page.getByTestId('gate-card-DESIGN')).toContainText('진행 중');

    await page.getByTestId('project-tab-overview').click();
    const gateAuditRow = page
      .getByTestId('overview-tab')
      .locator('tbody tr')
      .filter({ hasText: `GATE:${planGate.id.slice(0, 8)}` })
      .filter({ hasText: 'APPROVAL_APPROVED' })
      .filter({ hasText: 'PENDING → APPROVED' })
      .first();
    await expect(gateAuditRow).toBeVisible();

    tracker.assertClean();
  });

  test('Flow 6: RISK score/filters, approval withdraw, two-context 409 stale recovery, and owner cancel read-only', async ({
    browser,
    request,
  }) => {
    const users = await fetchDemoUsers(request);
    const code = uniqueProjectCode('E2E6');

    const createRes = await request.post('/api/v1/projects', {
      headers: { 'X-Demo-User': 'pm' },
      data: {
        code,
        name: `리스크 및 충돌 ${code}`,
        startDate: '2027-01-01',
        endDate: '2027-06-30',
        members: [{ userId: users.qa.id, role: 'APPROVER' }],
      },
    });
    const project = (await createRes.json()) as { id: string; projectVersion: number };
    const gatesRes = await request.get(`/api/v1/projects/${project.id}/gates`, { headers: { 'X-Demo-User': 'pm' } });
    const planGate = ((await gatesRes.json()) as { items: Array<{ id: string; stage: string }> }).items.find(
      (g) => g.stage === 'PLAN',
    )!;

    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();
    const trackerA = attachRuntimeErrorTracker(pageA);
    const trackerB = attachRuntimeErrorTracker(pageB);

    try {
      // 1. RISK creation (4 x 5 = 20) & filter
      await pageA.goto(`/projects/${project.id}?tab=tickets`);
      await switchDemoUser(pageA, 'pm');
      await pageA.getByTestId('open-create-ticket-btn').click();
      await pageA.getByTestId('ticket-kind-select').selectOption('RISK');
      await pageA.getByTestId('ticket-title-input').fill('핵심 부품 납기 지연');
      await pageA.getByTestId('ticket-prob-input').fill('4');
      await pageA.getByTestId('ticket-impact-input').fill('5');
      await expect(pageA.getByTestId('ticket-score-preview')).toContainText('4×5 = 20');
      await pageA.getByTestId('save-ticket-btn').click();

      await pageA.getByTestId('ticket-filter-kind').selectOption('RISK');
      await expect(pageA.getByText('4×5=20')).toBeVisible();

      // 2. Submit deliverable revision then withdraw it from /approvals?box=sent
      const projAfterRisk = (await (await request.get(`/api/v1/projects/${project.id}`, { headers: { 'X-Demo-User': 'pm' } })).json()) as {
        projectVersion: number;
      };
      const dRes = await request.post(`/api/v1/projects/${project.id}/deliverables`, {
        headers: { 'X-Demo-User': 'pm', 'If-Match': `"${projAfterRisk.projectVersion}"` },
        data: { gateId: planGate.id, title: '회수 테스트 문서', ownerId: users.pm.id, required: false },
      });
      const dEnv = (await dRes.json()) as { projectVersion: number; result: { id: string } };
      const rRes = await request.post(`/api/v1/projects/${project.id}/deliverables/${dEnv.result.id}/revisions`, {
        headers: { 'X-Demo-User': 'pm', 'If-Match': `"${dEnv.projectVersion}"` },
        data: { note: 'v1', fileName: 'wd_v1.pdf', sizeBytes: 512, sha256: SAMPLE_SHA256_V1 },
      });
      const rEnv = (await rRes.json()) as { projectVersion: number; result: { id: string } };
      await request.post(
        `/api/v1/projects/${project.id}/deliverables/${dEnv.result.id}/revisions/${rEnv.result.id}/submit`,
        {
          headers: { 'X-Demo-User': 'pm', 'If-Match': `"${rEnv.projectVersion}"` },
          data: { approverIds: [users.qa.id] },
        },
      );

      await pageA.goto('/approvals?box=sent');
      await pageA.getByText('회수 테스트 문서').first().click();
      await pageA.getByTestId('withdraw-approval-btn').click();
      await expect(pageA.getByTestId('approval-detail')).toContainText('회수됨');

      // 3. Two browser contexts stale write 409 + reload recovery
      await pageA.goto(`/projects/${project.id}?tab=overview`);
      await pageB.goto(`/projects/${project.id}?tab=overview`);
      await switchDemoUser(pageB, 'pm');

      // Context A saves first (bumps projectVersion)
      await pageA.getByTestId('overview-project-name').fill(`A가 수정함 ${code}`);
      await pageA.getByTestId('save-project-meta-btn').click();
      await expect(pageA.getByRole('heading', { name: `A가 수정함 ${code}` })).toBeVisible();

      // Context B attempts to save with stale version -> 409 STALE_VERSION banner
      await pageB.getByTestId('overview-project-name').fill(`B가 충돌 수정 ${code}`);
      await pageB.getByTestId('save-project-meta-btn').click();
      await expect(pageB.getByTestId('stale-version-banner')).toBeVisible();

      // Context B reloads latest data and clears conflict
      await pageB.getByTestId('stale-reload-btn').click();
      await expect(pageB.getByTestId('stale-version-banner')).toHaveCount(0);
      await expect(pageB.getByTestId('overview-project-name')).toHaveValue(`A가 수정함 ${code}`);

      // 4. Owner PM cancels project -> transitions to read-only
      await pageB.getByTestId('open-cancel-project-btn').click();
      await pageB.getByTestId('cancel-reason-input').fill('사업성 재검토에 따른 취소');
      await pageB.getByTestId('confirm-cancel-project-btn').click();

      await expect(pageB.getByTestId('project-readonly-banner')).toBeVisible();
      await expect(pageB.getByTestId('overview-project-name')).toBeDisabled();
      await expect(pageB.getByTestId('save-project-meta-btn')).toHaveCount(0);

      trackerA.assertClean();
      trackerB.assertClean();
    } finally {
      await ctxA.close();
      await ctxB.close();
    }
  });
});
