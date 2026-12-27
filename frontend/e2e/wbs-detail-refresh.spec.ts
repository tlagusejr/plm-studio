import { expect, test } from '@playwright/test';
import type { TaskWriteResult, Wbs } from '../src/api/types';
import { fetchDemoUsers, uniqueProjectCode } from './helpers';

test.use({ viewport: { width: 320, height: 568 }, hasTouch: true });

for (const [login, endpoint, action] of [
  ['engineer', '', '저장'],
  ['pm', '/members', '취소'],
  ['engineer', '/gates', '충돌 후 취소'],
] as const) {
  test(`WBS ${login} 후속 입력 ${action} 뒤에만 ${endpoint || '상세'} 503이 표시된다`, async ({ page, request }) => {
    const users = await fetchDemoUsers(request);
    const headers = { 'X-Demo-User': 'pm' };
    const dates = { startDate: '2027-01-01', endDate: '2027-03-31' };
    const project = await request.post('/api/v1/projects', {
      headers, data: {
        ...dates, code: uniqueProjectCode('WBS'), name: '상세 조회 검증',
        members: [{ userId: users.engineer.id, role: 'MEMBER' }],
      },
    });
    expect(project.status()).toBe(201);
    const { id } = await project.json();
    const root = `/api/v1/projects/${id}`;
    async function create(title: string, progress: number, version: number) {
      const result = await request.post(root + '/tasks', {
        headers: { ...headers, 'If-Match': `"${version}"` },
        data: { ...dates, title, progress, sortNo: version + 1, assigneeId: users.engineer.id },
      });
      expect(result.status()).toBe(201);
      const write: TaskWriteResult = await result.json();
      return write.result.id;
    }
    const a = await create('제작', 25, 0);
    const b = await create('검사', 10, 1);
    const target = root + '/tasks/' + a;
    async function checkServer(version: number, progress: number) {
      const wbs: Wbs = await (await request.get(root + '/wbs', { headers })).json();
      expect(wbs.projectVersion).toBe(version);
      expect(wbs.tasks.find(t => t.id === a)?.progress).toBe(progress);
      expect(wbs.tasks.find(t => t.id === b)?.progress).toBe(10);
    }

    await page.addInitScript(user => sessionStorage.setItem('plm_studio_demo_user', user), login);
    await page.goto(`/projects/${id}?tab=wbs`);
    await page.getByTestId('wbs-edit-' + a).press('Enter');
    const modal = page.getByTestId('task-modal');
    const input = modal.getByTestId('task-progress-input');
    const save = modal.getByTestId('save-task-btn');
    const writes: unknown[] = [];
    const reads: string[] = [];
    page.on('request', req => {
      const path = new URL(req.url()).pathname;
      if (path.startsWith(root + '/tasks') && req.method() !== 'GET') {
        writes.push([req.method(), path, req.headers()['if-match'], req.postDataJSON()]);
      }
      if ([root, root + '/members', root + '/gates'].includes(path)) reads.push(path);
    });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let received!: (write: TaskWriteResult) => void;
    const first = new Promise<TaskWriteResult>(resolve => { received = resolve; });
    await page.route('**' + target, async route => {
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      received(await response.json());
      await held;
      await route.fulfill({ response });
    }, { times: 1 });
    await page.route('**' + root + endpoint, route => route.fulfill({
      status: 503, json: { code: 'UNAVAILABLE', message: '상세 동기화 실패' },
    }), { times: 1 });
    const refreshed = page.waitForResponse('**' + root + '/wbs');
    try {
      await expect(input).toHaveValue('25');
      await input.fill('60');
      await input.press('Enter');
      expect(await first).toMatchObject({ projectVersion: 3, result: { id: a, progress: 60 } });
      await expect(save).toBeDisabled();
      await input.fill('70');
      await input.press('Enter');
      await checkServer(3, 60);
    } finally {
      release();
    }
    expect((await refreshed).status()).toBe(200);
    await expect(save).toBeEnabled({ timeout: 3000 });
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('70');
    await expect(modal.getByRole('status')).toContainText('이후 변경은 저장되지 않았습니다');
    expect(reads).toEqual([]);
    const initial = ['PATCH', target, '"2"', login === 'engineer' ? { progress: 60 } : expect.objectContaining({ progress: 60 })];
    expect(writes).toEqual([initial]);

    const failed = page.waitForResponse('**' + root + endpoint);
    if (action === '충돌 후 취소') await create('별도 변경', 0, 3);
    if (action !== '취소') {
      const next = page.waitForResponse('**' + target);
      await input.press('Enter');
      expect((await next).status()).toBe(action === '저장' ? 200 : 409);
    }
    if (action === '충돌 후 취소') {
      await expect(modal.getByRole('group', { name: '작업 저장 충돌' })).toBeFocused();
      await expect(input).toHaveValue('70');
      expect(reads).toEqual([]);
    }
    if (action !== '저장') await page.keyboard.press('Escape');
    expect((await failed).status()).toBe(503);
    await expect(page.getByTestId('project-detail-error')).toContainText('상세 동기화 실패');
    expect(reads.sort()).toEqual([root, root + '/gates', root + '/members']);
    expect(writes).toEqual(action === '취소' ? [initial] : [initial, ['PATCH', target, '"3"', { progress: 70 }]]);
    await checkServer(action === '취소' ? 3 : 4, action === '저장' ? 70 : 60);
  });
}
