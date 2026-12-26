import { expect, test, type Page } from '@playwright/test';
import { assertNoPageHorizontalOverflow, waitForFontsAndIdle } from './helpers';

const post = '/api/v1/client-errors';
const list = '/api/v1/admin/monitoring/client-errors';
const marker = 'SyntheticMarker';
const original = 'cd4b2147-993e-4c1a-8533-b25f05f86ca2';

async function open(page: Page, user = 'admin') {
  const reports: { kind: string; originalTraceId?: string; version: string }[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === post) {
      expect(request.headers()['referer'] ?? '').toBe('');
      expect(request.postData()).not.toContain(marker);
      reports.push(request.postDataJSON());
    }
  });
  await page.addInitScript((login) => sessionStorage.setItem('plm_studio_demo_user', login), user);
  await page.goto(user === 'admin' ? '/admin/monitoring' : '/dashboard');
  await waitForFontsAndIdle(page);
  return reports;
}

test('브라우저에서 원문 없이 오류를 전송하고 관리자가 키보드로 확인한다', async ({ page, request }, testInfo) => {
  const reports = await open(page);
  const accepted: number[] = [];
  page.on('response', (res) => {
    if (new URL(res.url()).pathname === post) accepted.push(res.status());
  });
  await page.route('**/missing-image*', (route) => route.fulfill({ status: 404 }));
  await page.evaluate((mark) => {
    history.replaceState({}, '', '?test=' + mark + '#' + mark);
    const field = document.createElement('input');
    field.type = 'hidden';
    field.value = mark;
    document.body.appendChild(field);
    for (let i = 0; i < 2; i++) setTimeout(() => { throw new TypeError(mark); });
    void Promise.reject(new RangeError(mark));
    const image = new Image();
    document.body.appendChild(image);
    image.hidden = true;
    image.src = '/missing-image?' + mark;
  }, marker);
  await expect.poll(() => reports.map((item) => item.kind).sort()).toEqual(['JS', 'PROMISE', 'RESOURCE']);
  const refresh = page.getByTestId('monitoring-refresh-btn');
  await page.route('**/api/v1/admin/monitoring/slow-requests*', (route) => route.fulfill({
    status: 500, headers: { 'X-Trace-Id': original, 'X-Example': marker }, body: marker,
  }), { times: 1 });
  await refresh.click();
  await expect.poll(() => reports.find((item) => item.kind === 'API_5XX')?.originalTraceId).toBe(original);
  await page.route('**/api/v1/admin/monitoring/slow-requests*', (route) => route.abort(), { times: 1 });
  await refresh.click();
  await expect.poll(() => reports.filter((item) => item.kind === 'NETWORK')).toHaveLength(1);
  await expect.poll(() => accepted).toEqual([202, 202, 202, 202, 202]);
  expect(reports.every((item) => /^[0-9a-f]{12}$/.test(item.version))).toBe(true);
  expect(reports.filter((item) => item.originalTraceId)).toHaveLength(1);
  expect((await request.get(list, { headers: { 'X-Demo-User': 'pm' } })).status()).toBe(403);
  const toggle = page.getByRole('button', { name: '브라우저 오류 보기' });
  await refresh.click();
  await toggle.focus();
  await page.keyboard.press('Enter');
  const log = page.getByRole('list', { name: '최근 브라우저 오류 목록' });
  await expect(log).toContainText(original);
  await expect(log).not.toContainText(marker);
  await expect(log).toContainText('네트워크 연결 실패');
  await page.keyboard.press('Tab');
  await expect(log).toBeFocused();
  for (const width of [1440, 375]) {
    await page.setViewportSize({ width, height: 900 });
    await assertNoPageHorizontalOverflow(page);
    await log.evaluate((element) => element.scrollIntoView({ block: 'center' }));
    await page.screenshot({ path: testInfo.outputPath(`client-errors-${width}.png`) });
  }
  await page.getByTestId('demo-user-select').selectOption('pm');
  await expect(log).toHaveCount(0);
});

test('오프라인 대기 중 같은 로그인만 전송하고 사용자 전환 시 버린다', async ({ page, context }) => {
  const reports = await open(page, 'qa');
  await context.setOffline(true);
  const thrown = page.waitForEvent('pageerror');
  await page.evaluate(() => { setTimeout(() => { throw new SyntaxError('SyntheticMarker'); }); });
  await thrown;
  await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
  expect(reports).toHaveLength(0);
  await context.setOffline(false);
  await expect.poll(() => reports.map((item) => item.kind)).toEqual(['JS']);
  await context.setOffline(true);
  const rejected = page.waitForEvent('pageerror');
  await page.evaluate(() => { void Promise.reject(new Error('SyntheticMarker')); });
  await rejected;
  await page.getByTestId('demo-user-select').selectOption('pm');
  await expect(page.getByTestId('demo-user-select')).toHaveValue('pm');
  await context.setOffline(false);
  await waitForFontsAndIdle(page);
  expect(reports.map((item) => item.kind)).toEqual(['JS']);
});

test('청크 실패와 React 렌더링 실패는 자동 새로고침 없이 직접 복구한다', async ({ page }) => {
  const reports = await open(page);
  const chunk = '**/assets/PdmBomPage-*.js';
  // 모듈 사전 로드와 실제 import 요청 모두 실패시킨다.
  await page.route(chunk, (route) => route.abort());
  await page.locator('a[href="/pdm/bom"]:visible').first().click();
  const reopen = page.getByRole('button', { name: '이 화면 다시 열기' });
  await expect(reopen).toBeFocused();
  await expect.poll(() => reports.map((report) => report.kind)).toEqual(['CHUNK']);
  await page.unroute(chunk);
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('demo-user-select')).toBeVisible();
  await page.goto('/admin/monitoring');
  await expect(page.getByTestId('monitoring-summary-cards')).toBeVisible();
  await page.route('**/api/v1/admin/monitoring/summary', (route) => route.fulfill({ json: { jvm: null } }), { times: 1 });
  await page.getByTestId('monitoring-refresh-btn').click();
  await expect(reopen).toBeFocused();
  await expect.poll(() => reports.map((report) => report.kind)).toEqual(['CHUNK', 'REACT']);
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('monitoring-summary-cards')).toBeVisible();
});

test('보고 요청의 401·503은 다시 보고하지 않고 업무 화면을 유지한다', async ({ page }) => {
  const reports = await open(page);
  await page.route('**/api/v1/client-errors', (route) => route.fulfill({ status: reports.length === 1 ? 401 : 503 }));
  await page.evaluate(() => {
    setTimeout(() => { throw new Error('SyntheticMarker'); });
    void Promise.reject(new ReferenceError('SyntheticMarker'));
  });
  await expect.poll(() => reports.length).toBe(2);
  await page.getByTestId('monitoring-refresh-btn').click();
  await waitForFontsAndIdle(page);
  await expect(page.getByTestId('monitoring-summary-cards')).toBeVisible();
  expect(reports).toHaveLength(2);
});
