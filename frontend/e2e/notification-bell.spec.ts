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
  await readAll(request, 'qa');
  const deliverable = await post('/deliverables', { gateId, title: '알림 확인 산출물', ownerId: users.pm.id, required: true });
  const revision = await post(`/deliverables/${deliverable}/revisions`, { fileName: 'notice.pdf', sizeBytes: 10, sha256: SAMPLE_SHA256_V1 });
  const approval = await post(`/deliverables/${deliverable}/revisions/${revision}/submit`, { approverIds: [users.qa.id] });
  const notice = await waitForNotice(request, 'qa', approval);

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
