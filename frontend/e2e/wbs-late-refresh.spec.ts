import { expect, test } from '@playwright/test';
import type { Task, Wbs } from '../src/api/types';
import { fetchDemoUsers, uniqueProjectCode } from './helpers';

for (const login of ['engineer', 'pm']) {
  test(`WBS ${login}의 첫 저장 재조회가 다음 작업의 충돌 안내와 초안을 지우지 않는다`, async ({ page, request }) => {
    const users = await fetchDemoUsers(request);
    const dates = { startDate: '2027-01-01', endDate: '2027-03-31' };
    const headers = { 'X-Demo-User': 'pm' };
    const project = await request.post('/api/v1/projects', {
      headers,
      data: {
        ...dates, code: uniqueProjectCode('WBS'), name: '작업 전환 검증',
        members: [{ userId: users.engineer.id, role: 'MEMBER' }],
      },
    });
    expect(project.ok()).toBeTruthy();
    const { id, projectVersion } = await project.json();
    const root = `/api/v1/projects/${id}`;
    let version = projectVersion;
    async function create(title: string, progress: number, sortNo: number): Promise<Task> {
      const response = await request.post(root + '/tasks', {
        headers: { ...headers, 'If-Match': `"${version}"` },
        data: { ...dates, title, assigneeId: users.engineer.id, sortNo, progress, weight: 1 },
      });
      expect(response.ok()).toBeTruthy();
      const write = await response.json();
      version = write.projectVersion;
      return write.result;
    }
    const a = await create('시제품 제작', 25, 10);
    const b = await create('시제품 검증', 0, 20);
    await page.setViewportSize({ width: 320, height: 568 });
    await page.addInitScript(user => sessionStorage.setItem('plm_studio_demo_user', user), login);
    await page.goto(`/projects/${id}?tab=wbs`);
    const modal = page.getByTestId('task-modal');
    const input = modal.getByTestId('task-progress-input');
    const save = modal.getByTestId('save-task-btn');
    const notice = modal.getByRole('group', { name: '작업 저장 충돌' });
    const patches: unknown[] = [];
    page.on('request', req => {
      if (req.method() === 'PATCH') {
        patches.push({ path: new URL(req.url()).pathname, body: req.postDataJSON(), version: req.headers()['if-match'] });
      }
    });
    function expected(task: Task, progress: number) {
      const { title, parentId, sortNo, assigneeId, weight, startDate, endDate } = task;
      return {
        path: `${root}/tasks/${task.id}`, version: `"${version}"`,
        body: login === 'engineer' ? { progress } : { title, parentId, sortNo, assigneeId, weight, startDate, endDate, progress },
      };
    }

    // 서버가 A를 저장한 뒤 브라우저에 성공 응답을 전달하는 시점만 늦춘다.
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let received!: (status: number) => void;
    const first = new Promise<number>(resolve => { received = resolve; });
    await page.route(`**${root}/tasks/${a.id}`, async route => {
      const response = await route.fetch();
      received(response.status());
      await held;
      await route.fulfill({ response });
    }, { times: 1 });
    try {
      await page.getByTestId('wbs-edit-' + a.id).press('Enter');
      await expect(modal).toHaveAccessibleName('작업 수정 — ' + a.title);
      await expect(input).toHaveValue('25');
      await input.fill('60.3');
      await input.press('Enter');
      expect(await first).toBe(200);
      await expect(save).toBeDisabled();
      await page.keyboard.press('Escape');
      await page.getByTestId('wbs-edit-' + b.id).press('Enter');
      await expect(modal).toHaveAccessibleName('작업 수정 — ' + b.title);
      await expect(input).toHaveValue('0');
      await input.fill('39.75');
      const second = page.waitForResponse(r => r.url().endsWith(`/tasks/${b.id}`) && r.request().method() === 'PATCH');
      await (login === 'pm' ? save : input).press('Enter');
      const conflict = await second;
      expect(conflict.status()).toBe(409);
      expect((await conflict.json()).code).toBe('STALE_VERSION');
      await expect(notice).toBeFocused();
    } finally {
      release();
    }
    await expect(page.getByTestId('wbs-progress-' + a.id)).toHaveText('60.30%');
    await expect(page.getByTestId('wbs-progress-' + b.id)).toHaveText('0.00%');
    await expect(notice).toBeFocused();
    await expect(notice.getByRole('alert')).toBeInViewport({ ratio: 0.99 });
    await expect(input).toHaveValue('39.75');
    expect(patches).toEqual([expected(a, 60.3), expected(b, 39.75)]);
    await notice.getByRole('button', { name: '닫기' }).press('Enter');
    await expect(notice).toHaveCount(0);
    await expect(input).toBeFocused();

    // 재조회로 탭 버전은 바뀌었지만 B의 초안은 편집 시작 버전으로만 재시도한다.
    await input.press('Enter');
    await expect(notice).toBeFocused();
    await expect(input).toHaveValue('39.75');
    expect(patches).toEqual([expected(a, 60.3), expected(b, 39.75), expected(b, 39.75)]);
    await page.keyboard.press('Escape');
    await page.getByTestId('wbs-edit-' + b.id).press('Enter');
    await expect(modal.getByRole('alert')).toHaveCount(0);
    await expect(input).toHaveValue('0');
    const wbs: Wbs = await (await request.get(root + '/wbs', { headers })).json();
    expect(wbs.tasks.find(t => t.id === a.id)?.progress).toBe(60.3);
    expect(wbs.tasks.find(t => t.id === b.id)?.progress).toBe(0);
  });
}
