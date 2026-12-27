import { expect, test } from '@playwright/test';
import type { Task } from '../src/api/types';
import { fetchDemoUsers, uniqueProjectCode } from './helpers';

for (const [login, width] of [['engineer', 320], ['pm', 320], ['pm', 640]] as const) {
  test(`WBS ${login} ${width}px 저장 후 Tab으로 이동한 작업을 재조회 뒤에도 유지한다`, async ({ page, request }) => {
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
    const c = await create('시제품 승인', 0, 30);
    await page.setViewportSize({ width, height: 568 });
    await page.addInitScript(user => sessionStorage.setItem('plm_studio_demo_user', user), login);
    await page.goto(`/projects/${id}?tab=wbs`);
    const first = page.getByTestId('wbs-edit-' + a.id);
    const second = page.getByTestId(width === 640 ? 'wbs-add-child-' + a.id : 'wbs-edit-' + b.id);
    const third = page.getByTestId(width === 640 ? 'wbs-delete-' + a.id : 'wbs-edit-' + c.id);
    async function visibleFocus(button: typeof first) {
      await expect(button).toBeFocused();
      await expect(button).toBeInViewport({ ratio: 1 });
      await expect(button.locator('svg')).toBeInViewport({ ratio: 1 });
    }
    await first.press('Enter');
    const input = page.getByTestId('task-progress-input');
    await input.fill('60.3');
    await expect(input).toBeFocused();

    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const writes: string[] = [];
    page.on('request', req => {
      if (req.method() === 'PATCH') writes.push(new URL(req.url()).pathname);
    });
    await page.route('**' + root, async route => {
      const response = await route.fetch();
      await held;
      await route.fulfill({ response });
    }, { times: 1 });
    const saved = page.waitForResponse(res => res.request().method() === 'PATCH');
    let refreshed: Promise<unknown>;
    try {
      await page.keyboard.press('Enter');
      expect((await saved).status()).toBe(200);
      await expect(page.getByTestId('wbs-progress-' + a.id)).toHaveText('60.30%');
      await visibleFocus(first);
      await page.keyboard.press('Tab');
      await visibleFocus(second);
      // 첫 WBS 조회 이후 프로젝트 상세 응답이 두 번째 조회를 시작한다.
      refreshed = page.waitForResponse('**' + root + '/wbs');
    } finally {
      release();
    }
    await refreshed;
    await visibleFocus(second);
    await page.keyboard.press('Tab');
    await visibleFocus(third);
    expect(writes).toEqual([root + '/tasks/' + a.id]);
    const result = await request.get(root + '/wbs', { headers });
    expect(result.ok()).toBeTruthy();
    const { tasks } = await result.json();
    expect(tasks.find((task: Task) => task.id === a.id).progress).toBe(60.3);
    expect(tasks.find((task: Task) => task.id === b.id).progress).toBe(0);
  });
}
