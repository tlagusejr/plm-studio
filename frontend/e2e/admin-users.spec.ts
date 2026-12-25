import path from 'node:path';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import type { AdminUser } from '../src/api/types';
import {
  assertNoPageHorizontalOverflow,
  attachRuntimeErrorTracker,
  fetchDemoUsers,
  switchDemoUser,
  uniqueProjectCode,
  waitForFontsAndIdle,
} from './helpers';

const VISUAL_DIR = path.join('test-results', 'visual', 'admin');
const WIDTHS = [375, 1440];
const DEMO_LOGINS = ['admin', 'director', 'engineer', 'outsider', 'pm', 'qa', 'viewer'];
const ADMIN = { 'X-Demo-User': 'admin' };

async function adminUsers(request: APIRequestContext): Promise<AdminUser[]> {
  const res = await request.get('/api/v1/admin/users', { headers: ADMIN });
  expect(res.ok(), await res.text()).toBeTruthy();
  return ((await res.json()) as { items: AdminUser[] }).items;
}
/** 다른 E2E가 함께 쓰는 기본 사용자. 버전까지 비교해 되돌린 변경도 찾는다. */
const demoState = async (request: APIRequestContext) => (await adminUsers(request)).filter((u) => DEMO_LOGINS.includes(u.login));

const uniqueLogin = () => uniqueProjectCode('e2e').toLowerCase();

let demoBefore: AdminUser[];
let created: string[];

test.beforeEach(async ({ request }) => {
  created = [];
  demoBefore = await demoState(request);
  expect(demoBefore.map((u) => u.login)).toEqual(DEMO_LOGINS);
});

// 중간에 실패해도 만든 사용자를 활성으로 남기지 않는다.
test.afterEach(async ({ request }) => {
  for (const user of (await adminUsers(request)).filter((u) => created.includes(u.login) && u.active)) {
    const res = await request.put(`/api/v1/admin/users/${user.id}/active`, {
      headers: { ...ADMIN, 'If-Match': `"${user.version}"` },
      data: { active: false },
    });
    expect(res.ok(), await res.text()).toBeTruthy();
  }
  expect(await demoState(request)).toEqual(demoBefore);
});

async function createUser(request: APIRequestContext, displayName: string): Promise<AdminUser> {
  const login = uniqueLogin();
  created.push(login);
  const res = await request.post('/api/v1/admin/users', { headers: ADMIN, data: { login, displayName, systemRole: 'USER' } });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()) as AdminUser;
}

async function createProject(request: APIRequestContext) {
  const res = await request.post('/api/v1/projects', {
    headers: { 'X-Demo-User': 'pm' },
    data: { code: uniqueProjectCode('ADM'), name: '사용자 관리 확인', startDate: '2027-01-01', endDate: '2027-06-30', members: [] },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
  return (await res.json()) as { id: string; code: string };
}

async function openAs(page: Page, login: string, url: string): Promise<void> {
  if (page.url() === 'about:blank') await page.goto('/dashboard');
  await switchDemoUser(page, login);
  await page.goto(url);
  await waitForFontsAndIdle(page);
}

/** main과 창은 넘친 폭을 스스로 처리하므로 문서 폭과 따로 본다. */
async function expectNoOverflow(page: Page): Promise<void> {
  await assertNoPageHorizontalOverflow(page);
  const extra = await page
    .locator('main, [role="dialog"] .overflow-y-auto')
    .evaluateAll((els) => els.map((el) => el.scrollWidth - el.clientWidth));
  expect(Math.max(...extra), '본문이나 창의 가로 넘침').toBeLessThanOrEqual(1);
}

test('E2E 관리자가 추가한 사용자를 멤버로 쓰고, 남은 일을 본 뒤 비활성화하고 재활성화한다', async ({ page, request }) => {
  const tracker = attachRuntimeErrorTracker(page);
  const project = await createProject(request);
  const login = uniqueLogin();
  const name = `임시 ${login}`;
  created.push(login);
  const switcher = page.getByTestId('demo-user-select');
  const option = switcher.locator(`option[value="${login}"]`);
  const row = page.getByTestId(`admin-user-row-${login}`);
  const notice = page.getByTestId('admin-user-notice');

  await openAs(page, 'admin', '/admin/users');
  await page.getByTestId('admin-user-create-btn').click();
  await page.getByTestId('admin-create-login').fill(login.toUpperCase());
  await page.getByTestId('admin-create-name').fill(name);
  await page.getByTestId('admin-create-submit').click();
  await expect(notice).toContainText('추가했습니다');
  await expect(row.getByText('활성', { exact: true })).toBeVisible();
  await expect(option).toHaveCount(1);
  const user = (await fetchDemoUsers(request))[login];

  // 새로고침 없이 멤버 선택까지 이어지는지 보려고 화면 안의 링크로 옮긴다.
  await switchDemoUser(page, 'pm');
  await page.getByRole('link', { name: '대시보드로 가기' }).click();
  await page.getByTestId('global-project-select').selectOption(project.id);
  await page.getByTestId('member-add-user-select').selectOption(user.id);
  await page.getByTestId('member-add-role-select').selectOption('MEMBER');
  await page.getByTestId('member-add-btn').click();
  await expect(page.getByTestId(`member-row-${user.id}`)).toContainText(name);
  await page.goto(`/projects/${project.id}?tab=tickets`);
  await page.getByTestId('open-create-ticket-btn').click();
  await page.getByTestId('ticket-title-input').fill('남은 일 확인');
  await page.getByTestId('ticket-owner-select').selectOption(user.id);
  await page.getByTestId('save-ticket-btn').click();
  await expect(page.getByTestId('ticket-modal')).toBeHidden();

  await openAs(page, 'admin', '/admin/users');
  await page.getByTestId(`admin-user-manage-${login}`).click();
  const work = page.getByRole('region', { name: '진행 중인 소유 항목 · 이슈/리스크' });
  await expect(work).toContainText('1건');
  await expect(work).toContainText(project.code);
  await expect(work).toContainText('남은 일 확인');
  await page.getByTestId('admin-user-deactivate').click();
  await expect(notice).toContainText('비활성화했습니다');
  await expect(row).toContainText('비활성');
  await expect(option).toHaveCount(0);

  // 기존 티켓에는 이름이 남고, 새 티켓의 담당자로는 고를 수 없다.
  await openAs(page, 'pm', `/projects/${project.id}?tab=tickets`);
  await expect(page.getByTestId('tickets-panel')).toContainText(`${name} (${login})`);
  await page.getByTestId('open-create-ticket-btn').click();
  await expect(page.getByTestId('ticket-owner-select').locator('option')).not.toHaveCount(0);
  await expect(page.getByTestId('ticket-owner-select').locator(`option[value="${user.id}"]`)).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('ticket-modal')).toBeHidden();

  await openAs(page, 'admin', '/admin/users');
  await page.getByTestId(`admin-user-manage-${login}`).click();
  await page.getByTestId('admin-user-reactivate').click();
  await expect(notice).toContainText('재활성화했습니다');
  await expect(option).toHaveCount(1);

  await page.goto('/admin/audit');
  const history = page.getByRole('region', { name: '변경 기록 표' }).getByRole('row').filter({ hasText: `${name} (${login})` });
  await expect(history).toHaveCount(3);
  await expect(history.nth(0)).toContainText('재활성화');
  await expect(history.nth(1)).toContainText('비활성화');
  await expect(history.nth(2)).toContainText(`사용자 추가: login ${login}`);
  tracker.assertClean();
});

test('E2E USER가 관리자 주소를 직접 열면 안내만 보이고 관리자 요청이 나가지 않는다', async ({ page }) => {
  const tracker = attachRuntimeErrorTracker(page);
  await page.goto('/dashboard');
  await switchDemoUser(page, 'pm');
  const requests: string[] = [];
  page.on('request', (req) => {
    if (new URL(req.url()).pathname.startsWith('/api/v1/admin')) requests.push(req.url());
  });
  for (const url of ['/admin/users', '/admin/audit']) {
    await page.goto(url);
    await expect(page.getByText('관리자만 볼 수 있습니다')).toBeVisible();
    await waitForFontsAndIdle(page);
    await expect(page).toHaveURL(new RegExp(`${url}$`));
    await expect(page.getByTestId('admin-nav')).toHaveCount(0);
  }
  expect(requests).toEqual([]);
  tracker.assertClean();
});

test('E2E 관리자 화면을 375px과 1440px에서 넘치지 않게 보고 키보드로 비활성화한다', async ({ page, request }) => {
  const tracker = attachRuntimeErrorTracker(page);
  await openAs(page, 'admin', '/admin/users');
  for (const width of WIDTHS) {
    const user = await createUser(request, '띄어쓰기없는아주긴표시이름'.repeat(4));
    const shot = (name: string) => page.screenshot({ path: path.join(VISUAL_DIR, `${name}-${width}.png`), animations: 'disabled' });
    await page.setViewportSize({ width, height: 812 });
    await page.goto('/admin/users');
    await waitForFontsAndIdle(page);
    const table = page.getByRole('region', { name: '사용자 표' });
    await expect(table).toBeVisible();
    await expectNoOverflow(page);
    await shot('users');
    if (width === 375) {
      await table.focus();
      await page.keyboard.press('ArrowRight');
      await expect.poll(() => table.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
    }

    const create = page.getByTestId('admin-user-create-btn');
    await create.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('user-create-modal')).toBeVisible();
    await expectNoOverflow(page);
    await shot('create');
    await page.keyboard.press('Escape');
    await expect(create).toBeFocused();

    await page.getByTestId(`admin-user-manage-${user.login}`).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('user-work-empty')).toBeVisible();
    await expectNoOverflow(page);
    await shot('manage');
    // 닫기 → 역할 → 비활성화. 역할 저장은 고른 것이 없어 건너뛴다.
    await page.keyboard.press('Tab');
    await expect(page.getByTestId('admin-user-role')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByTestId('admin-user-deactivate')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId(`admin-user-row-${user.login}`)).toContainText('비활성');

    await page.goto('/admin/audit');
    await waitForFontsAndIdle(page);
    await expect(page.getByRole('region', { name: '변경 기록 표' })).toBeVisible();
    await expectNoOverflow(page);
    await shot('audit');
  }
  tracker.assertClean();
});
