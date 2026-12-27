import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { assertNoPageHorizontalOverflow, fetchDemoUsers, SAMPLE_SHA256_V1, switchDemoUser, uniqueProjectCode } from './helpers';

const headers = (login: string) => ({ 'X-Demo-User': login });

/** 이 테스트만 쓰는 결재 두 건을 올려 director에게 안 읽은 알림 두 건만 남긴다. */
async function twoNotices(request: APIRequestContext) {
  const users = await fetchDemoUsers(request);
  expect((await request.post('/api/v1/notifications/read-all', { headers: headers('director') })).status()).toBe(204);
  const created = await request.post('/api/v1/projects', {
    headers: headers('pm'),
    data: {
      code: uniqueProjectCode('NTR'), name: '알림 복구 E2E 프로젝트', startDate: '2027-01-01', endDate: '2027-06-30',
      members: [{ userId: users.director.id, role: 'APPROVER' }],
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const project = (await created.json()) as { id: string; projectVersion: number };
  const path = `/api/v1/projects/${project.id}`;
  let version = project.projectVersion;
  const post = async (suffix: string, data: unknown): Promise<string> => {
    const res = await request.post(`${path}${suffix}`, { headers: { ...headers('pm'), 'If-Match': `"${version}"` }, data });
    expect(res.ok(), await res.text()).toBeTruthy();
    const body = (await res.json()) as { projectVersion: number; result: { id: string } };
    version = body.projectVersion;
    return body.result.id;
  };
  const gates = (await (await request.get(`${path}/gates`, { headers: headers('pm') })).json()) as { items: { id: string }[] };
  for (const title of ['복구 산출물 1', '복구 산출물 2']) {
    const deliverable = await post('/deliverables', { gateId: gates.items[0].id, title, ownerId: users.pm.id, required: true });
    const revision = await post(`/deliverables/${deliverable}/revisions`, { fileName: 'notice.pdf', sizeBytes: 10, sha256: SAMPLE_SHA256_V1 });
    await post(`/deliverables/${deliverable}/revisions/${revision}/submit`, { approverIds: [users.director.id] });
  }
  await expect.poll(() => unreadCount(request)).toBe(2);
}

const unreadCount = async (request: APIRequestContext): Promise<number> =>
  ((await (await request.get('/api/v1/notifications/unread-count', { headers: headers('director') })).json()) as { count: number }).count;

/** 서버는 바로 처리하게 두고 첫 응답의 전달만 늦춘다. */
async function holdOnce(page: Page, url: string) {
  let release!: () => void;
  let arrived!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const received = new Promise<void>((resolve) => { arrived = resolve; });
  await page.route(url, async (route) => {
    const response = await route.fetch();
    arrived();
    await gate;
    await route.fulfill({ response });
  }, { times: 1 });
  return { received, release };
}

async function openList(page: Page, width: number, lang: string) {
  await page.setViewportSize({ width, height: 812 });
  await page.goto('/dashboard');
  await switchDemoUser(page, 'director');
  await page.getByTestId(`lang-toggle-${lang}`).click();
  await expect(page.getByTestId('notification-badge')).toHaveText('2');
  await page.getByTestId('notification-bell').press('Enter');
  await expect(page.getByTestId('notification-read')).toHaveCount(2);
  await expect(page.getByTestId('notification-read-all')).toBeEnabled();
  const calls: string[] = [];
  page.on('request', (req) => {
    if (req.url().includes('/api/v1/notifications')) calls.push(`${req.method()} ${new URL(req.url()).pathname.split('/').pop()}`);
  });
  return calls;
}

for (const [width, lang] of [[1440, 'ko'], [375, 'en']] as const) {
  test(`수와 목록을 받는 사이 다른 창이 모두 읽어도 닫지 않고 맞춘다 (${width}px ${lang})`, async ({ page, request }) => {
    await twoNotices(request);
    const calls = await openList(page, width, lang);
    const count = await holdOnce(page, '**/notifications/unread-count');
    await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
    await count.received;
    expect((await request.post('/api/v1/notifications/read-all', { headers: headers('director') })).status()).toBe(204);
    count.release();
    await expect(page.getByTestId('notification-badge')).toHaveCount(0);
    await expect(page.getByTestId('notification-drawer').getByRole('status')).toHaveText(lang === 'ko' ? '안 읽은 알림이 없습니다' : 'No unread notifications');
    await expect(page.getByTestId('notification-read')).toHaveCount(0);
    await expect(page.getByTestId('notification-item').first().getByRole('button')).toBeEnabled();
    await expect(page.getByTestId('notification-read-all')).toBeDisabled();
    expect(calls).toEqual(['GET unread-count', 'GET notifications', 'GET unread-count']);
    await assertNoPageHorizontalOverflow(page);
  });

  test(`읽음을 기다리다 다른 행으로 옮긴 초점이 그 행에 남는다 (${width}px ${lang})`, async ({ page, request }) => {
    await twoNotices(request);
    const calls = await openList(page, width, lang);
    const rows = page.getByTestId('notification-item');
    const read = await holdOnce(page, '**/notifications/*/read');
    await rows.nth(0).getByTestId('notification-read').press('Enter');
    await read.received;
    for (let i = 0; i < 3; i += 1) await page.keyboard.press('Tab');
    await expect(rows.nth(1).getByRole('button').first()).toBeFocused();
    const count = await holdOnce(page, '**/notifications/unread-count');
    read.release();
    await count.received;
    await expect(rows.nth(1)).toBeFocused();
    count.release();
    await expect(page.getByTestId('notification-badge')).toHaveText('1');
    await expect(rows.nth(1)).toBeFocused();
    await expect(rows.nth(1).getByRole('button').first()).toBeEnabled();
    await page.keyboard.press('Tab');
    await expect(rows.nth(1).getByRole('button').first()).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('notification-bell')).toBeFocused();
    expect(calls).toEqual(['POST read', 'GET unread-count']);
    expect(await unreadCount(request)).toBe(1);
  });
}
