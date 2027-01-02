import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { uniqueProjectCode } from './helpers';

const dates = { startDate: '2027-01-01', endDate: '2027-03-31' };
const headers = { 'X-Demo-User': 'pm' };

async function openWbs(page: Page, request: APIRequestContext, titles: string[]) {
  const project = await request.post('/api/v1/projects', {
    headers, data: { ...dates, code: uniqueProjectCode('WBS'), name: '창 복귀 검증' },
  });
  expect(project.ok()).toBeTruthy();
  const { id, projectVersion } = await project.json();
  const root = `/api/v1/projects/${id}`;
  let version = projectVersion;
  const ids: string[] = [];
  for (const title of titles) {
    const response = await request.post(root + '/tasks', {
      headers: { ...headers, 'If-Match': `"${version}"` },
      data: { ...dates, title, sortNo: ids.length + 1, progress: ids.length ? 0 : 25 },
    });
    expect(response.ok()).toBeTruthy();
    const write = await response.json();
    ids.push(write.result.id);
    version = write.projectVersion;
  }
  await page.setViewportSize({ width: 320, height: 568 });
  await page.addInitScript(() => sessionStorage.setItem('plm_studio_demo_user', 'pm'));
  await page.goto(`/projects/${id}?tab=wbs`);
  return { root, ids };
}

async function focused(target: Locator) {
  await expect(target).toBeFocused();
  await expect(target).toBeInViewport();
}

async function checkNotice(modal: Locator, code: string) {
  const notice = modal.getByRole('group', { name: /작업 저장 (오류|충돌)/ });
  await focused(notice);
  const alert = notice.getByRole('alert');
  await expect(alert).toContainText(code);
  await expect(alert).toBeInViewport({ ratio: 0.99 });
}

test('이전 작업 저장으로 행이 교체돼도 재시도 후 Esc는 현재 작업의 수정 버튼으로 돌아간다', async ({ page, request }) => {
  const { root, ids: [a, b] } = await openWbs(page, request, ['제작', '검증']);
  const first = page.getByTestId('wbs-edit-' + a);
  const second = page.getByTestId('wbs-edit-' + b);
  const modal = page.getByTestId('task-modal');
  const input = modal.getByTestId('task-progress-input');
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let received!: (status: number) => void;
  const saved = new Promise<number>(resolve => { received = resolve; });
  await page.route(`**${root}/tasks/${a}`, async route => {
    const response = await route.fetch();
    received(response.status());
    await held;
    await route.fulfill({ response });
  }, { times: 1 });
  try {
    await first.press('Enter');
    await focused(modal.getByRole('button', { name: '모달 닫기' }));
    await input.fill('60.3');
    await focused(input);
    await page.keyboard.press('Enter');
    expect(await saved).toBe(200);
    await focused(input);
    await page.keyboard.press('Escape');
    await focused(first);
    await second.press('Enter');
    await focused(modal.getByRole('button', { name: '모달 닫기' }));
    await input.fill('39.75');
    await focused(input);
    await page.keyboard.press('Enter');
    await checkNotice(modal, 'STALE_VERSION');
  } finally {
    release();
  }
  await expect(page.getByTestId('wbs-progress-' + a)).toHaveText('60.30%');
  await checkNotice(modal, 'STALE_VERSION');
  await page.keyboard.press('Tab');
  await focused(modal.getByTestId('task-compare-btn'));
  await page.keyboard.press('Enter');
  await expect(modal.getByTestId('task-conflict-progress')).toHaveAttribute('data-outcome', 'mine');
  await expect(input).toHaveValue('39.75');
  await modal.getByTestId('task-conflict-apply').press('Enter');
  await focused(modal.getByTestId('save-task-btn'));
  await expect(input).toHaveValue('39.75');
  await page.keyboard.press('Escape');
  await focused(second);
});

test('새 작업 기간 오류는 진척률 Enter와 저장 버튼 제출 모두 안내에 초점을 둔다', async ({ page, request }) => {
  await openWbs(page, request, []);
  const add = page.getByTestId('open-add-task-btn');
  await add.press('Enter');
  const modal = page.getByTestId('task-modal');
  const input = modal.getByTestId('task-progress-input');
  await focused(modal.getByRole('button', { name: '모달 닫기' }));
  const title = modal.getByTestId('task-title-input');
  const end = modal.getByTestId('task-end-input');
  await title.fill('시제품 검증');
  await focused(title);
  await end.fill('2027-04-01');
  await focused(end);
  await input.fill('21.5');
  await focused(input);
  await page.keyboard.press('Enter');
  await checkNotice(modal, 'TASK_OUT_OF_RANGE');
  await page.keyboard.press('Tab');
  await focused(modal.getByRole('button', { name: '오류 닫기' }));
  await page.keyboard.press('Enter');
  await focused(input);
  await expect(input).toHaveValue('21.5');
  await page.keyboard.press('Tab');
  await focused(modal.getByRole('button', { name: '취소' }));
  await page.keyboard.press('Tab');
  await focused(modal.getByTestId('save-task-btn'));
  await page.keyboard.press('Enter');
  await checkNotice(modal, 'TASK_OUT_OF_RANGE');
  await page.keyboard.press('Escape');
  await focused(add);
});
