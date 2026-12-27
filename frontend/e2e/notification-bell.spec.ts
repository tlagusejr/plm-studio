import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { assertNoPageHorizontalOverflow, attachRuntimeErrorTracker, fetchDemoUsers, SAMPLE_SHA256_V1, switchDemoUser, uniqueProjectCode } from './helpers';

interface Notice {
  id: string;
  targetId: string;
  scopeId: string;
  readAt: string | null;
}

/** 이 테스트만 쓰는 프로젝트를 만든다. 쓰기마다 돌려받은 projectVersion을 다음 If-Match로 보낸다. */
async function createProject(request: APIRequestContext) {
  const users = await fetchDemoUsers(request);
  const pm = { 'X-Demo-User': 'pm' };
  const created = await request.post('/api/v1/projects', {
    headers: pm,
    data: {
      code: uniqueProjectCode('NTF'), name: '알림 E2E 프로젝트', startDate: '2027-01-01', endDate: '2027-06-30',
      members: [{ userId: users.engineer.id, role: 'MEMBER' }, { userId: users.qa.id, role: 'APPROVER' }],
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const project = (await created.json()) as { id: string; projectVersion: number };
  let version = project.projectVersion;
  const path = `/api/v1/projects/${project.id}`;
  const post = async (suffix: string, data: unknown): Promise<string> => {
    const res = await request.post(`${path}${suffix}`, { headers: { ...pm, 'If-Match': `"${version}"` }, data });
    expect(res.ok(), await res.text()).toBeTruthy();
    const body = (await res.json()) as { projectVersion: number; result: { id: string } };
    version = body.projectVersion;
    return body.result.id;
  };
  const gates = await request.get(`${path}/gates`, { headers: pm });
  const gateId = ((await gates.json()) as { items: { id: string }[] }).items[0].id;
  return { id: project.id, users, gateId, post };
}

const noticesOf = async (request: APIRequestContext, login: string): Promise<Notice[]> => {
  const res = await request.get('/api/v1/notifications?limit=100', { headers: { 'X-Demo-User': login } });
  expect(res.ok(), await res.text()).toBeTruthy();
  return ((await res.json()) as { items: Notice[] }).items;
};

/** 대상의 알림이 도착할 때까지 기다린다. 다른 테스트가 만든 알림은 보지 않는다. */
async function waitForNotice(request: APIRequestContext, login: string, targetId: string): Promise<Notice> {
  await expect.poll(async () => (await noticesOf(request, login)).filter((n) => n.targetId === targetId).length).toBe(1);
  return (await noticesOf(request, login)).find((n) => n.targetId === targetId)!;
}

/** 이 사용자가 전에 받은 알림을 읽음으로 바꿔 새 알림만 안 읽은 채 남긴다. */
async function readAll(request: APIRequestContext, login: string): Promise<void> {
  const res = await request.post('/api/v1/notifications/read-all', { headers: { 'X-Demo-User': login } });
  expect(res.status(), await res.text()).toBe(204);
}

async function openAs(page: Page, login: string): Promise<void> {
  await page.goto('/dashboard');
  await switchDemoUser(page, login);
}

const unreadItems = (page: Page) => page.getByTestId('notification-drawer').locator('[data-testid="notification-item"][data-unread="true"]');

test('E2E 상신하면 결재자의 벨에 보이고 누르면 그 결재가 열린다', async ({ page, request }) => {
  const tracker = attachRuntimeErrorTracker(page);
  const { users, gateId, post } = await createProject(request);
  // 작업자는 오래된 순으로 옮기므로, 뒤에 적은 담당 알림이 도착한 다음 앞선 테스트의 알림까지 모두 읽는다. 전달에 실패해 재시도 중인 알림의 도착은 보장하지 않는다.
  const marker = await post('/tickets', { kind: 'ISSUE', title: '앞선 알림 도착 확인', ownerId: users.qa.id, severity: 'LOW', blocking: false, dueDate: '2027-02-01' });
  const markerNotice = await waitForNotice(request, 'qa', marker);
  await readAll(request, 'qa');
  const deliverable = await post('/deliverables', { gateId, title: '알림 확인 산출물', ownerId: users.pm.id, required: true });
  const revision = await post(`/deliverables/${deliverable}/revisions`, { fileName: 'notice.pdf', sizeBytes: 10, sha256: SAMPLE_SHA256_V1 });
  const approval = await post(`/deliverables/${deliverable}/revisions/${revision}/submit`, { approverIds: [users.qa.id] });
  const notice = await waitForNotice(request, 'qa', approval);
  const received = await noticesOf(request, 'qa');
  expect(received.filter((n) => n.readAt === null).map((n) => [n.id, n.targetId])).toEqual([[notice.id, approval]]);
  expect(received.find((n) => n.id === markerNotice.id)?.readAt).toBeTruthy();
  // 목록은 최근 100건까지이므로 전체 미읽음 수도 확인한다.
  const unread = await request.get('/api/v1/notifications/unread-count', { headers: { 'X-Demo-User': 'qa' } });
  expect(await unread.json()).toEqual({ count: 1 });

  await openAs(page, 'qa');
  const bell = page.getByTestId('notification-bell');
  await expect(page.getByTestId('notification-badge')).toHaveText('1');
  await expect(bell).toHaveAccessibleName('알림, 안 읽은 알림 1건');
  await bell.press('Enter');
  await expect(page.getByTestId('notification-drawer').getByRole('button', { name: '알림 목록 닫기' })).toBeFocused();
  await expect(unreadItems(page)).toHaveCount(1);
  await unreadItems(page).getByRole('button', { name: /결재 요청이 도착했습니다/ }).press('Enter');

  await expect(page).toHaveURL(new RegExp(`/approvals\\?id=${approval}$`));
  await expect(page.getByTestId('notification-drawer')).toHaveCount(0);
  await expect(page.getByTestId('approval-detail')).toContainText('알림 확인 산출물');
  await expect(page.getByTestId('notification-badge')).toHaveCount(0);
  await expect.poll(async () => (await noticesOf(request, 'qa')).find((n) => n.id === notice.id)?.readAt).toBeTruthy();
  tracker.assertClean();
});

test('E2E 담당 알림은 375px 영어 화면에서도 넘치지 않고 지정된 티켓과 작업으로 옮긴다', async ({ page, request }) => {
  const tracker = attachRuntimeErrorTracker(page);
  const { id, users, post } = await createProject(request);
  await readAll(request, 'engineer');
  const ticket = await post('/tickets', { kind: 'ISSUE', title: '알림 확인 이슈', ownerId: users.engineer.id, severity: 'HIGH', blocking: false, dueDate: '2027-02-01' });
  await waitForNotice(request, 'engineer', ticket);

  await page.setViewportSize({ width: 375, height: 812 });
  await openAs(page, 'engineer');
  await page.getByTestId('lang-toggle-en').click();
  await assertNoPageHorizontalOverflow(page);
  const bell = page.getByTestId('notification-bell');
  await expect(bell).toHaveAccessibleName('Notifications, 1 unread');
  await bell.click();
  await expect(unreadItems(page)).toHaveCount(1);
  await assertNoPageHorizontalOverflow(page);
  await page.keyboard.press('Escape');
  await expect(bell).toBeFocused();
  await bell.click();
  await unreadItems(page).getByRole('button', { name: /assigned an item/ }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${id}\\?tab=tickets&highlight=${ticket}$`));
  await expect(page.getByTestId(`ticket-row-${ticket}`)).toBeVisible();

  const task = await post('/tasks', { title: '알림 확인 작업', sortNo: 1, assigneeId: users.engineer.id, startDate: '2027-01-01', endDate: '2027-01-10' });
  await waitForNotice(request, 'engineer', task);
  await bell.click();
  await expect(unreadItems(page)).toHaveCount(1);
  await unreadItems(page).getByRole('button', { name: /assigned an item/ }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${id}\\?tab=wbs&highlight=${task}$`));
  await expect(page.getByTestId(`wbs-tree-row-${task}`)).toBeVisible();
  tracker.assertClean();
});

const approvalStatus = async (request: APIRequestContext, id: string) => {
  const res = await request.get(`/api/v1/approvals/${id}`, { headers: { 'X-Demo-User': 'pm' } });
  expect(res.ok(), await res.text()).toBeTruthy();
  const { status, steps } = (await res.json()) as { status: string; steps: { comment: string | null }[] };
  return `${status}:${steps[0].comment ?? ''}`;
};

for (const { width, locale } of [
  { width: 1440, locale: 'ko' },
  { width: 375, locale: 'en' },
] as const) {
  test(`E2E 다른 결재를 고른 뒤 같은 알림을 다시 누르면 상세와 처리 대상이 알림의 결재다 (${width}px ${locale})`, async ({ page, request }) => {
    const tracker = attachRuntimeErrorTracker(page);
    const { users, gateId, post } = await createProject(request);
    const titles: Record<string, string> = {};
    const submit = async (name: string) => {
      const title = `${uniqueProjectCode('T')} ${name}`;
      const deliverable = await post('/deliverables', { gateId, title, ownerId: users.pm.id, required: true });
      const revision = await post(`/deliverables/${deliverable}/revisions`, { fileName: 'notice.pdf', sizeBytes: 10, sha256: SAMPLE_SHA256_V1 });
      const approval = await post(`/deliverables/${deliverable}/revisions/${revision}/submit`, { approverIds: [users.qa.id] });
      titles[approval] = title;
      return approval;
    };
    const [a, b, c] = [await submit('가'), await submit('나'), await submit('다')];
    for (const id of [a, b, c]) await waitForNotice(request, 'qa', id);

    const writes: string[] = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes('/approvals/')) writes.push(new URL(req.url()).pathname.replace('/api/v1/approvals/', ''));
    });
    const detail = page.getByTestId('approval-detail');
    const shows = (id: string) => expect(detail.getByRole('heading', { level: 2 })).toContainText(titles[id]);
    const actions = page.locator('[data-testid="approve-approval-btn"], [data-testid="reject-approval-btn"], [data-testid="withdraw-approval-btn"]');
    const ring = async (login: string, id: string) => {
      const index = (await noticesOf(request, login)).findIndex((n) => n.targetId === id);
      await page.getByTestId('notification-bell').click();
      const row = page.getByTestId('notification-item').nth(index);
      await row.getByRole('button').first().click();
      await expect(page.getByTestId('notification-drawer')).toHaveCount(0);
    };
    const pick = async (id: string) => {
      const item = page.getByTestId(`approval-item-${id}`);
      await expect(item).toBeAttached();
      if (!(await item.isVisible())) await page.getByTestId('approval-list-toggle').click();
      await item.click();
      await shows(id);
    };

    await page.setViewportSize({ width, height: 900 });
    await openAs(page, 'qa');
    await page.getByTestId(`lang-toggle-${locale}`).click();
    await ring('qa', a);
    await shows(a);
    const url = page.url();
    await pick(b);
    await page.getByTestId('approval-comment-input').fill('나 의견');

    // 확인이 늦거나 실패하는 동안에는 직전에 고른 결재를 처리할 수 없다.
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/api/v1/approvals?box=mine', async (route) => {
      await held;
      await route.fulfill({ status: 500, json: { code: 'INTERNAL_ERROR', message: '잠시 후 다시 시도하세요.', violations: [], traceId: 'e2e' } });
    });
    await ring('qa', a);
    await expect(actions).toHaveCount(0);
    release();
    await expect(page.getByText('잠시 후 다시 시도하세요.')).toBeVisible();
    await expect(actions).toHaveCount(0);
    await expect(page.getByText(titles[b]).and(detail.locator('*'))).toHaveCount(0);
    await page.unroute('**/api/v1/approvals?box=mine');
    // 일부러 만든 500만 지운다.
    expect(tracker.serverErrors).toHaveLength(1);
    expect(tracker.consoleErrors).toHaveLength(1);
    tracker.serverErrors.length = 0;
    tracker.consoleErrors.length = 0;
    await page.getByRole('button', { name: '새로고침' }).click();
    await shows(a);

    await pick(b);
    await ring('qa', a);
    await shows(a);
    expect(page.url()).toBe(url);
    await expect(page.getByTestId('approval-comment-input')).toHaveValue('');
    await page.getByTestId('approval-comment-input').fill('가 승인');
    await page.getByTestId('approve-approval-btn').click();
    await expect.poll(() => approvalStatus(request, a)).toBe('APPROVED:가 승인');
    expect(await approvalStatus(request, b)).toBe('PENDING:');

    await page.route(`**/api/v1/approvals/${c}`, (route) =>
      route.fulfill({ status: 403, json: { code: 'FORBIDDEN', message: '이 결재를 볼 권한이 없습니다.', violations: [], traceId: 'e2e' } }));
    await pick(b);
    await ring('qa', c);
    await expect(page.getByText('이 결재를 볼 권한이 없습니다.')).toBeVisible();
    await expect(actions).toHaveCount(0);
    await expect(detail.getByRole('heading', { level: 2 })).toHaveCount(0);
    await page.unroute(`**/api/v1/approvals/${c}`);
    await pick(b);
    await ring('qa', c);
    await shows(c);
    await page.getByTestId('approval-comment-input').fill('다 반려');
    await page.getByTestId('reject-approval-btn').click();
    await expect.poll(() => approvalStatus(request, c)).toBe('REJECTED:다 반려');
    expect(await approvalStatus(request, b)).toBe('PENDING:');
    // 같은 주소로 두 번 옮겼으므로 기록도 두 개다. 뒤로 가도 그 기록의 결재가 열린다.
    await pick(b);
    await page.goBack();
    await shows(c);
    await page.goBack();
    await shows(a);
    await page.goForward();
    await shows(c);

    // 상신자의 알림은 결과가 난 결재를 가리킨다. 그 알림을 다시 눌러도 진행 중인 나를 회수할 수 없어야 한다.
    await expect.poll(async () => (await noticesOf(request, 'pm')).filter((n) => n.targetId === a || n.targetId === c).length).toBe(2);
    await openAs(page, 'pm');
    await ring('pm', a);
    await shows(a);
    await pick(b);
    await expect(page.getByTestId('withdraw-approval-btn')).toBeVisible();
    await ring('pm', a);
    await shows(a);
    await expect(actions).toHaveCount(0);
    await ring('pm', c);
    await shows(c);
    await pick(b);
    await page.getByTestId('withdraw-approval-btn').click();
    await expect.poll(() => approvalStatus(request, b)).toContain('WITHDRAWN');
    expect(await approvalStatus(request, a)).toBe('APPROVED:가 승인');
    expect(await approvalStatus(request, c)).toBe('REJECTED:다 반려');
    expect(writes).toEqual([`${a}/approve`, `${c}/reject`, `${b}/withdraw`]);
    await assertNoPageHorizontalOverflow(page);
    tracker.assertClean();
  });
}
