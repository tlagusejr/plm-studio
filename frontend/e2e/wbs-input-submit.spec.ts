import { expect, test } from '@playwright/test';
import { fetchDemoUsers, uniqueProjectCode } from './helpers';

const title = '시험성적서작성검증 '.repeat(20).trim();

for (const action of ['오류 안내 후 입력칸 복귀', '계속 입력', '다른 곳으로 이동 후 복귀']) {
  test(`WBS 입력칸 Enter 저장 거절 후 초점 유지 · ${action}`, async ({ page, request }) => {
    const users = await fetchDemoUsers(request);
    const dates = { startDate: '2027-01-01', endDate: '2027-03-31' };
    const headers = { 'X-Demo-User': 'pm' };
    const project = await request.post('/api/v1/projects', {
      headers,
      data: { ...dates, code: uniqueProjectCode('WBS'), name: '입력 중 오류 검증' },
    });
    expect(project.ok()).toBeTruthy();
    const { id, projectVersion } = await project.json();
    const task = await request.post(`/api/v1/projects/${id}/tasks`, {
      headers: { ...headers, 'If-Match': `"${projectVersion}"` },
      data: { ...dates, title, assigneeId: users.pm.id, sortNo: 10, progress: 25 },
    });
    expect(task.ok()).toBeTruthy();
    const { result } = await task.json();
    const path = `/api/v1/projects/${id}/tasks/${result.id}`;
    await page.setViewportSize({ width: 320, height: 568 });
    await page.addInitScript(() => sessionStorage.setItem('plm_studio_demo_user', 'pm'));
    await page.goto(`/projects/${id}?tab=wbs`);
    await page.getByTestId(`wbs-edit-${result.id}`).press('Enter');
    const modal = page.getByRole('dialog', { name: `작업 수정 — ${title}` });
    const summary = modal.getByText('작업명 전체 보기');
    await summary.press('Enter');
    await expect(modal.getByText(title, { exact: true })).toBeVisible();
    await summary.press('Enter');
    const input = modal.getByTestId('task-progress-input');
    await modal.getByTestId('task-end-input').fill('2027-04-01');
    await input.fill('60.3');

    let requests = 0;
    await page.route('**' + path, async route => {
      requests++;
      const response = await route.fetch();
      expect(response.status()).toBe(400);
      if (action === '계속 입력') await page.keyboard.type('4');
      if (action === '다른 곳으로 이동 후 복귀') {
        await page.keyboard.press('Tab');
        await expect(modal.getByRole('button', { name: '취소' })).toBeFocused();
        await page.keyboard.press('Shift+Tab');
      }
      await route.fulfill({ response });
    });
    await input.press('Enter');
    const notice = modal.getByRole('group', { name: '작업 저장 오류' });
    await expect(notice.getByRole('alert')).toContainText('TASK_OUT_OF_RANGE');
    if (action === '오류 안내 후 입력칸 복귀') {
      await expect(notice).toBeFocused();
      await expect(notice.getByRole('alert')).toBeInViewport({ ratio: 0.99 });
      await notice.getByRole('button', { name: '오류 닫기' }).press('Enter');
    }
    await expect(input).toHaveValue(action === '계속 입력' ? '60.34' : '60.3');
    await expect(input).toBeFocused();
    await expect(input).toBeInViewport();
    expect(requests).toBe(1);
  });
}
