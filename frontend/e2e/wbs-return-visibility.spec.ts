import { expect, test } from '@playwright/test';
import { uniqueProjectCode } from './helpers';

test('320px에서 창을 닫고 상단이 한 줄 늘어나도 수정 버튼과 연필 전체가 보인다', async ({ page, request }) => {
  const headers = { 'X-Demo-User': 'pm' };
  const dates = { startDate: '2027-01-01', endDate: '2027-03-31' };
  const project = await request.post('/api/v1/projects', {
    headers, data: { ...dates, code: uniqueProjectCode('WBS'), name: '작업 전환 검증' },
  });
  expect(project.ok()).toBeTruthy();
  const { id, projectVersion } = await project.json();
  let version = projectVersion;
  for (const [index, title] of ['제작', '검증', '완료'].entries()) {
    const task = await request.post(`/api/v1/projects/${id}/tasks`, {
      headers: { ...headers, 'If-Match': `"${version}"` },
      data: { ...dates, title, sortNo: index + 1, progress: 0 },
    });
    expect(task.ok()).toBeTruthy();
    version = (await task.json()).projectVersion;
  }
  await page.setViewportSize({ width: 320, height: 568 });
  await page.addInitScript(() => sessionStorage.setItem('plm_studio_demo_user', 'pm'));
  await page.goto(`/projects/${id}?tab=wbs`);
  const edit = page.getByRole('button', { name: '완료 수정', exact: true });
  await expect(edit).toBeVisible();
  await page.evaluate(async () => { await document.fonts.ready; });
  await edit.evaluate(button => {
    button.scrollIntoView({ block: 'end' });
    // 소수점 좌표의 반올림과 무관하게 버튼 전체가 보이는 상태에서 시작한다.
    window.scrollBy(0, 4);
  });
  await expect(edit).toBeInViewport({ ratio: 1 });
  await edit.press('Enter');
  const close = page.getByRole('button', { name: '모달 닫기' });
  await expect(close).toBeFocused();
  await expect(close).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Escape');
  await expect(edit).toBeFocused();
  await expect(edit).toBeInViewport({ ratio: 1 });
  // 실제 글꼴 로딩 속도와 무관하게 상단 줄바꿈으로 생긴 43px 높이 변화를 재현한다.
  await page.addStyleTag({ content: '[data-testid="project-detail-page"] h1 { padding-bottom: 43px }' });
  await expect(edit).toBeFocused();
  await expect(edit).toBeInViewport({ ratio: 1 });
  await expect(edit.locator('svg')).toBeInViewport({ ratio: 1 });
});
