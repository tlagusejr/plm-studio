import { expect, test } from '@playwright/test';
import { fetchDemoUsers, uniqueProjectCode } from './helpers';

for (const status of [400, 403]) {
  test(`WBS 수정 실패 ${status} 안내와 입력을 유지하고 연속 실패에도 초점을 복구한다`, async ({ page, request }) => {
    const users = await fetchDemoUsers(request);
    const dates = { startDate: '2027-01-01', endDate: '2027-03-31' };
    const headers = { 'X-Demo-User': 'pm' };
    const project = await request.post('/api/v1/projects', {
      headers,
      data: {
        ...dates, code: uniqueProjectCode('WBS'), name: '수정 오류 확인',
        members: [{ userId: users.engineer.id, role: 'MEMBER' }],
      },
    });
    expect(project.ok()).toBeTruthy();
    const { id, projectVersion } = await project.json();
    const task = await request.post(`/api/v1/projects/${id}/tasks`, {
      headers: { ...headers, 'If-Match': `"${projectVersion}"` },
      data: { ...dates, title: '시제품 ' + '내구성시험및검증결과작성'.repeat(5), assigneeId: users.engineer.id, sortNo: 10, progress: 25 },
    });
    expect(task.ok()).toBeTruthy();
    const { result, projectVersion: version } = await task.json();
    const path = `/api/v1/projects/${id}/tasks/${result.id}`;

    await page.setViewportSize({ width: 375, height: 667 });
    await page.addInitScript(login => sessionStorage.setItem('plm_studio_demo_user', login), status === 400 ? 'pm' : 'engineer');
    await page.goto(`/projects/${id}?tab=wbs`);
    const edit = page.getByTestId(`wbs-edit-${result.id}`);
    await edit.press('Enter');
    const modal = page.getByTestId('task-modal');
    const input = modal.getByTestId('task-progress-input');
    await input.fill('60.34');
    if (status === 400) {
      await modal.getByTestId('task-end-input').fill('2027-04-01');
    } else {
      // 담당자가 편집하는 동안 PM이 작업을 가져간다.
      const reassigned = await request.patch(path, {
        headers: { ...headers, 'If-Match': `"${version}"` },
        data: { assigneeId: users.pm.id },
      });
      expect(reassigned.ok()).toBeTruthy();
    }

    const save = modal.getByTestId('save-task-btn');
    const notice = modal.getByRole('group', { name: '작업 저장 오류' });
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = page.waitForResponse(r => r.url().endsWith(path) && r.request().method() === 'PATCH');
      await save.focus();
      await page.keyboard.press('Enter');
      expect((await response).status()).toBe(status);
      await expect(notice).toBeFocused();
      const alert = notice.getByRole('alert');
      await expect(alert).toContainText(status === 400 ? 'TASK_OUT_OF_RANGE' : 'FORBIDDEN');
      await expect(alert).toBeInViewport({ ratio: 0.99 });
      await expect(input).toHaveValue('60.34');
      if (status === 400) await expect(modal.getByTestId('task-end-input')).toHaveValue('2027-04-01');
    }
    await page.keyboard.press('Escape');
    await expect(edit).toBeFocused();
    await page.reload();
    await expect(page.getByTestId(`wbs-progress-${result.id}`)).toHaveText('25.00%');
    if (status === 403) await expect(edit).toHaveCount(0);
  });
}
