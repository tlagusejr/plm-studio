import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import type { Project, TaskWriteResult } from '../src/api/types';
import { assertNoPageHorizontalOverflow, attachRuntimeErrorTracker, fetchDemoUsers, switchDemoUser, uniqueProjectCode } from './helpers';

const title = '제어기 시제품 ' + '내구성검증및시험성적서작성'.repeat(5);

async function createWbs(request: APIRequestContext) {
  const users = await fetchDemoUsers(request);
  const dates = { startDate: '2027-01-01', endDate: '2027-03-31' };
  const headers = { 'X-Demo-User': 'pm' };
  const response = await request.post('/api/v1/projects', {
    headers,
    data: {
      code: uniqueProjectCode('WBS'), name: '구동 모듈 검증', ...dates,
      members: [{ userId: users.engineer.id, role: 'MEMBER' }, { userId: users.viewer.id, role: 'VIEWER' }],
    },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
  const project: Project = await response.json();
  let version = project.projectVersion;
  async function addTask(name: string, sortNo: number, assigneeId: string, parentId?: string, progress = 0) {
    const result = await request.post(`/api/v1/projects/${project.id}/tasks`, {
      headers: { ...headers, 'If-Match': `"${version}"` },
      data: { ...dates, title: name, sortNo, assigneeId, parentId, progress },
    });
    expect(result.ok(), await result.text()).toBeTruthy();
    const written: TaskWriteResult = await result.json();
    version = written.projectVersion;
    return written.result.id;
  }
  const group = await addTask('검증 계획', 10, users.engineer.id);
  const own = await addTask(title, 10, users.engineer.id, group, 100);
  const other = await addTask('결과 검토', 20, users.pm.id, group);
  return { url: `/projects/${project.id}?tab=wbs`, group, own, other };
}

async function checkRow(page: Page, id: string, width: number) {
  const row = page.getByTestId(`wbs-tree-row-${id}`);
  const name = row.getByText(title, { exact: true });
  const progress = row.getByTestId(`wbs-progress-${id}`);
  const edit = row.getByRole('button', { name: `${title} 수정`, exact: true });
  await expect(edit).toBeVisible();
  await assertNoPageHorizontalOverflow(page);
  expect(await page.locator('main').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  const [label, value, button, line, gantt] = await Promise.all(
    [name, progress, edit, row, page.getByTestId(`gantt-row-${id}`)].map(locator => locator.boundingBox()),
  );
  expect(label!.width).toBeGreaterThan(30);
  expect(label!.x + label!.width).toBeLessThanOrEqual(value!.x);
  expect(await progress.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  expect(value!.x + value!.width).toBeLessThanOrEqual(button!.x);
  expect(button!.x + button!.width).toBeLessThanOrEqual(line!.x + line!.width);
  expect(line!.y).toBe(gantt!.y);
  expect(line!.height).toBe(44);
  if (width < 640) {
    expect(button!.width).toBeGreaterThanOrEqual(40);
    expect(button!.height).toBeGreaterThanOrEqual(40);
  }
}

test.use({ hasTouch: true });

test('WBS 담당자와 PM이 휴대폰에서 진척을 저장하고 다시 읽는다. 조회자는 수정할 수 없다', async ({ page, request }) => {
  const tracker = attachRuntimeErrorTracker(page);
  const { url, group, own, other } = await createWbs(request);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(url);
  const edit = page.getByTestId(`wbs-edit-${own}`);
  const modal = page.getByTestId('task-modal');
  const progress = page.getByTestId(`wbs-progress-${own}`);
  for (const [login, value] of [['engineer', '42.75'], ['pm', '100']] as const) {
    await switchDemoUser(page, login);
    await expect(edit).toBeVisible();
    const isPm = login === 'pm';
    for (const id of [group, other]) {
      await expect(page.getByTestId(`wbs-edit-${id}`)).toHaveCount(isPm ? 1 : 0);
    }
    await edit.tap();
    await expect(modal.getByTestId('task-title-input')).toBeEnabled({ enabled: isPm });
    await modal.getByRole('button', { name: '취소' }).tap();

    await page.getByTestId(`wbs-toggle-${group}`).focus();
    // PM은 상위 행의 수정 버튼도 거친다.
    if (isPm) await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await expect(edit).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(modal.getByRole('button', { name: '모달 닫기' })).toBeFocused();
    for (let i = 0; i < 3; i++) await page.keyboard.press('Shift+Tab');
    await expect(modal.getByTestId('task-progress-input')).toBeFocused();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type(value);
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await expect(modal.getByTestId('save-task-btn')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(modal).toBeHidden();
    const saved = `${Number(value).toFixed(2)}%`;
    await expect(progress).toHaveText(saved);
    await expect(page.getByTestId('project-header-progress')).toHaveText(`${(Number(value) / 2).toFixed(2)}%`);
    await expect(edit).toBeFocused();
    await expect(edit).toBeInViewport();
    await page.reload();
    await expect(progress).toHaveText(saved);
  }
  await switchDemoUser(page, 'viewer');
  await expect(progress).toHaveText('100.00%');
  await expect(page.getByTestId('wbs-tree-pane').getByRole('button', { name: /수정$/ })).toHaveCount(0);
  tracker.assertClean();
});

test('WBS 긴 작업명과 진척률, 수정 버튼이 겹치지 않고 키보드로 열고 취소할 수 있다', async ({ page, request }) => {
  const tracker = attachRuntimeErrorTracker(page);
  const { url, own } = await createWbs(request);
  await page.goto(url);
  await switchDemoUser(page, 'pm');
  for (const width of [320, 375, 639, 640, 1440]) {
    await page.setViewportSize({ width, height: 812 });
    await checkRow(page, own, width);
    for (const action of ['add-child', 'delete']) {
      await expect(page.getByTestId(`wbs-${action}-${own}`)).toBeVisible({ visible: width >= 640 });
    }
    const edit = page.getByTestId(`wbs-edit-${own}`);
    await edit.focus();
    await page.keyboard.press('Space');
    await expect(page.getByRole('dialog', { name: `작업 수정 — ${title}` })).toBeVisible();
    await assertNoPageHorizontalOverflow(page);
    await page.keyboard.press('Escape');
    await expect(edit).toBeFocused();
    await expect(edit).toBeInViewport();
  }
  tracker.assertClean();
});
