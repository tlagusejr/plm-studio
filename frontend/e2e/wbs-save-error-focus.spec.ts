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
    }
    let current = version;
    const assignTo = async (assigneeId: string) => {
      const reassigned = await request.patch(path, {
        headers: { ...headers, 'If-Match': `"${current}"` },
        data: { assigneeId },
      });
      expect(reassigned.ok()).toBeTruthy();
      current = (await reassigned.json()).projectVersion;
    };
    const sent: string[] = [];
    page.on('request', r => {
      if (r.url().endsWith(path) && r.method() === 'PATCH') sent.push(r.headers()['if-match']);
    });
    const check = modal.getByTestId('task-compare-btn');
    const expected: string[] = [];

    const save = modal.getByTestId('save-task-btn');
    const notice = modal.getByRole('group', { name: '작업 저장 오류' });
    for (let attempt = 0; attempt < 2; attempt++) {
      if (status === 403) {
        if (attempt === 1) {
          // 권한을 돌려받은 것을 확인하고 이어서 편집한다. 확인은 저장을 보내지 않는다.
          await assignTo(users.engineer.id);
          await check.press('Enter');
          await modal.getByTestId('task-conflict-apply').press('Enter');
          await expect(save).toBeFocused();
          await expect(input).toHaveValue('60.34');
          expect(sent).toEqual(expected);
        }
        expected.push(`"${current}"`);
        // 담당자가 편집하는 동안 PM이 작업을 가져간다.
        await assignTo(users.pm.id);
      }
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
      else {
        // 확인하기 전에는 같은 저장을 다시 보내지 않는다.
        await expect(save).toBeDisabled();
        await input.press('Enter');
        expect(sent).toEqual(expected);
      }
    }
    if (status === 403) {
      await check.press('Enter');
      const denied = modal.getByTestId('task-conflict-denied').getByRole('heading');
      await expect(denied).toBeFocused();
      await expect(denied).toBeInViewport();
      await expect(input).toHaveValue('60.34');
      await expect(save).toBeDisabled();
    }
    await page.keyboard.press('Escape');
    if (status === 400) await expect(edit).toBeFocused();
    else {
      // 권한이 없는 수정 버튼은 남지 않으므로 필터가 초점을 받는다.
      await expect(edit).toHaveCount(0);
      await expect(page.getByRole('checkbox', { name: '지연 작업만 보기' })).toBeFocused();
      expect(sent).toEqual(expected);
    }
    await page.reload();
    await expect(page.getByTestId(`wbs-progress-${result.id}`)).toHaveText('25.00%');
    if (status === 403) await expect(edit).toHaveCount(0);
  });
}
