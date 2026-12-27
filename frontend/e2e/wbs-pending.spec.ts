import { expect, test } from '@playwright/test';
import type { TaskWriteResult, Wbs } from '../src/api/types';
import { fetchDemoUsers, uniqueProjectCode } from './helpers';

test.use({ hasTouch: true, viewport: { width: 375, height: 667 } });

for (const [login, action] of [
  ['pm', 'Enter'], ['pm', '터치'], ['engineer', 'Enter'], ['engineer', '터치'],
  ['pm', '생성 후 작업명'], ['pm', '담당자 변경 후 충돌'],
] as const) {
  test(`WBS ${login} ${action} 제출 후 이어 쓴 내용은 직접 다시 저장한다`, async ({ page, request }) => {
    const users = await fetchDemoUsers(request);
    const headers = { 'X-Demo-User': 'pm' };
    const dates = { startDate: '2027-01-01', endDate: '2027-03-31' };
    const project = await request.post('/api/v1/projects', {
      headers,
      data: {
        ...dates, code: uniqueProjectCode('WBS'), name: '저장 중 편집',
        members: [{ userId: users.engineer.id, role: 'MEMBER' }],
      },
    });
    expect(project.ok()).toBeTruthy();
    const { id, projectVersion } = await project.json();
    const root = `/api/v1/projects/${id}`;
    let version = projectVersion;
    async function create(title: string, progress: number) {
      const res = await request.post(root + '/tasks', {
        headers: { ...headers, 'If-Match': `"${version}"` },
        data: { ...dates, title, progress, sortNo: progress, assigneeId: users.engineer.id },
      });
      expect(res.status()).toBe(201);
      const write: TaskWriteResult = await res.json();
      version = write.projectVersion;
      return write.result.id;
    }
    const a = await create('제작', 30);
    const b = await create('검증', 10);
    const creating = action === '생성 후 작업명';
    const conflict = action === '담당자 변경 후 충돌';
    const path = root + '/tasks' + (creating ? '' : '/' + a);
    const writes: string[][] = [];
    page.on('request', req => {
      const url = new URL(req.url()).pathname;
      if (url.startsWith(root + '/tasks') && req.method() !== 'GET') {
        writes.push([req.method(), url, req.headers()['if-match']]);
      }
    });
    await page.addInitScript(user => sessionStorage.setItem('plm_studio_demo_user', user), login);
    await page.goto(`/projects/${id}?tab=wbs`);
    await expect(page.getByTestId('wbs-edit-' + a)).toBeVisible();
    await page.getByTestId(creating ? 'open-add-task-btn' : 'wbs-edit-' + a).press('Enter');
    const modal = page.getByTestId('task-modal');
    const save = modal.getByTestId('save-task-btn');
    const input = modal.getByTestId(creating ? 'task-title-input' : 'task-progress-input');
    const field = conflict ? modal.getByTestId('task-assignee-select') : input;
    await input.fill(creating ? '조립' : '60');

    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let received!: (write: TaskWriteResult) => void;
    const first = new Promise<TaskWriteResult>(resolve => { received = resolve; });
    await page.route('**' + path, async route => {
      const response = await route.fetch();
      received(await response.json());
      await held;
      await route.fulfill({ response });
    }, { times: 1 });
    const initial = [creating ? 'POST' : 'PATCH', path, `"${version}"`];
    let saved: TaskWriteResult;
    try {
      if (action === '터치') await save.tap();
      else await input.press('Enter');
      saved = await first;
      expect(saved.result.progress).toBe(creating ? 0 : 60);
      if (!creating) expect(saved.result.id).toBe(a);
      await expect(save).toBeDisabled();
      if (conflict) {
        await field.focus();
        await field.selectOption('');
        version = saved.projectVersion;
        await create('다른 변경', 0);
      } else {
        if (action === '터치') await input.tap();
        await page.keyboard.press('ControlOrMeta+a');
        await page.keyboard.type(creating ? '조립 검사' : '70');
        await input.press('Enter');
      }
      await expect(field).toBeFocused();
    } finally {
      release();
    }
    await expect(page.getByTestId('wbs-progress-' + saved.result.id)).toHaveText(creating ? '0.00%' : '60.00%');
    expect(await modal.isVisible()).toBe(true);
    await expect(save).toBeEnabled();
    await expect(modal.locator('p').filter({ hasText: /이후 변경.*저장되지/ })).toBeInViewport();
    await expect(field).toBeFocused();
    await expect(field).toHaveValue(conflict ? '' : creating ? '조립 검사' : '70');
    expect(writes).toEqual([initial]);
    const target = root + '/tasks/' + saved.result.id;
    const next = page.waitForResponse(r => r.url().endsWith(target) && r.request().method() === 'PATCH');
    await save.tap();
    expect((await next).status()).toBe(conflict ? 409 : 200);
    expect(writes).toEqual([initial, ['PATCH', target, `"${saved.projectVersion}"`]]);
    if (conflict) {
      await expect(modal.getByRole('group', { name: '작업 저장 충돌' })).toBeVisible();
      await expect(field).toHaveValue('');
    } else {
      await expect(modal).toBeHidden();
    }
    const wbs: Wbs = await (await request.get(root + '/wbs', { headers })).json();
    expect(wbs.tasks.find(t => t.id === b)?.progress).toBe(10);
    expect(wbs.tasks.find(t => t.id === a)?.progress).toBe(creating ? 30 : conflict ? 60 : 70);
    if (creating) expect(wbs.tasks.find(t => t.id === saved.result.id)?.title).toBe('조립 검사');
  });
}
