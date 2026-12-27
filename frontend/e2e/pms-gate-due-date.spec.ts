import { expect, test } from '@playwright/test';
import type { Gate, Project } from '../src/api/types';
import {
  assertNoPageHorizontalOverflow,
  attachRuntimeErrorTracker,
  fetchDemoUsers,
  switchDemoUser,
  uniqueProjectCode,
  waitForFontsAndIdle,
} from './helpers';

test('E2E 종료일을 앞당기다 거절되면 게이트 예정일을 옮긴 뒤 저장할 수 있다', async ({ page, request }) => {
  const tracker = attachRuntimeErrorTracker(page);
  const users = await fetchDemoUsers(request);
  const created = await request.post('/api/v1/projects', {
    headers: { 'X-Demo-User': 'pm' },
    data: {
      code: uniqueProjectCode('GDD'),
      name: '게이트 예정일 E2E',
      startDate: '2027-01-01',
      endDate: '2027-06-30',
      members: [{ userId: users.viewer.id, role: 'VIEWER' }],
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const project = (await created.json()) as Project;

  await page.goto(`/projects/${project.id}?tab=overview`);
  await switchDemoUser(page, 'pm');
  await page.getByTestId('overview-end-date').fill('2027-06-15');
  await page.getByTestId('save-project-meta-btn').click();
  const banner = page.getByTestId('api-error-banner');
  await expect(banner).toContainText('LAUNCH 게이트 예정일이 프로젝트 기간을 벗어납니다.');
  await banner.getByRole('button', { name: /LAUNCH 게이트 예정일/ }).click();

  // 키보드로 열고 바꾸고 저장한다. 좁은 화면에서도 카드와 창이 화면을 넘지 않는다.
  await page.setViewportSize({ width: 375, height: 812 });
  const card = page.getByTestId('gate-card-LAUNCH');
  const edit = page.getByRole('button', { name: '출시 (LAUNCH) 게이트 예정일 변경' });
  await expect(card).toContainText('2027-06-30');
  await edit.focus();
  await page.keyboard.press('Enter');
  const modal = page.getByTestId('gate-due-date-modal');
  const input = modal.getByTestId('gate-due-date-input');
  await expect(input).toHaveValue('2027-06-30');
  await waitForFontsAndIdle(page);
  await assertNoPageHorizontalOverflow(page);
  await test.info().attach('gate-due-date-375', { body: await page.screenshot(), contentType: 'image/png' });

  // 기간을 벗어난 날짜는 브라우저가 막아 보내지 않는다.
  await input.fill('2027-07-01');
  await modal.getByTestId('save-gate-due-btn').click();
  expect(await input.evaluate((el: HTMLInputElement) => el.validity.rangeOverflow)).toBe(true);
  await expect(modal).toBeVisible();

  await input.fill('2027-06-15');
  await modal.getByTestId('save-gate-due-btn').press('Enter');
  await expect(modal).toBeHidden();
  await expect(card).toContainText('2027-06-15');
  await expect(edit).toBeFocused();
  await assertNoPageHorizontalOverflow(page);

  await page.setViewportSize({ width: 1440, height: 900 });
  await test.info().attach('gate-board-1440', { body: await page.screenshot(), contentType: 'image/png' });
  await page.goto(`/projects/${project.id}?tab=overview`);
  await page.getByTestId('overview-end-date').fill('2027-06-15');
  await page.getByTestId('save-project-meta-btn').click();
  await expect(page.getByTestId('project-detail-page')).toContainText('2027-01-01 ~ 2027-06-15');
  await expect(page.getByTestId('api-error-banner')).toHaveCount(0);

  const res = await request.get(`/api/v1/projects/${project.id}/gates`, { headers: { 'X-Demo-User': 'pm' } });
  const gates = ((await res.json()) as { items: Gate[] }).items;
  expect(gates.map((g) => g.dueDate)).toEqual(['2027-02-15', '2027-04-01', '2027-05-16', '2027-06-15']);

  await page.goto(`/projects/${project.id}?tab=gates`);
  await switchDemoUser(page, 'viewer');
  await expect(card).toContainText('2027-06-15');
  await expect(edit).toHaveCount(0);
  tracker.assertClean();
});
