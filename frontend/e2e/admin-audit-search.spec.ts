import { readFile } from 'node:fs/promises';
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import type { AuditSearchResult, PermissionMatrix } from '../src/api/adminAudit';
import {
  assertNoPageHorizontalOverflow,
  attachRuntimeErrorTracker,
  fetchDemoUsers,
  uniqueProjectCode,
  waitForFontsAndIdle,
} from './helpers';

const LABELS = {
  ko: { menu: '주 메뉴', tabs: '관리자 화면', audit: '변경 기록', permissions: '권한 매트릭스' },
  en: { menu: 'Main navigation', tabs: 'Administration tabs', audit: 'Audit Log', permissions: 'Permission Matrix' },
} as const;
const TASKS = 12;
const ADMIN = { 'X-Demo-User': 'admin' };

const seconds = (time: number) => new Date(time).toISOString().slice(0, 19);

/**
 * 작업 12건을 만들고, 그 기록을 모두 담으면서 이미 끝난 UTC 구간을 돌려준다.
 * 구간이 닫혀 있어 뒤에 생기는 기록이 끼어들지 않는다. 같은 구간의 다른 기록은 API 결과와 대조하므로 문제가 되지 않는다.
 */
async function seed(request: APIRequestContext) {
  const pm = (await fetchDemoUsers(request)).pm;
  const headers = { 'X-Demo-User': 'pm' };
  const res = await request.post('/api/v1/projects', {
    headers,
    data: { code: uniqueProjectCode('AUD'), name: '감사 검색 확인', startDate: '2027-01-01', endDate: '2027-06-30', members: [] },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
  const project = (await res.json()) as { id: string; projectVersion: number };
  let version = project.projectVersion;
  const traces: string[] = [];
  for (let i = 1; i <= TASKS; i += 1) {
    const task = await request.post(`/api/v1/projects/${project.id}/tasks`, {
      headers: { ...headers, 'If-Match': `"${version}"` },
      data: { title: `감사 작업 ${i}`, sortNo: i, startDate: '2027-01-01', endDate: '2027-01-31' },
    });
    expect(task.ok(), await task.text()).toBeTruthy();
    version = ((await task.json()) as { projectVersion: number }).projectVersion;
    traces.push(task.headers()['x-trace-id']);
  }
  const timeOf = async (traceId: string) => {
    const found = await request.get('/api/v1/admin/audit/search', { headers: ADMIN, params: { traceId, action: 'TASK_CREATED' } });
    expect(found.ok(), await found.text()).toBeTruthy();
    const { items } = (await found.json()) as AuditSearchResult;
    expect(items).toHaveLength(1);
    return Date.parse(items[0].occurredAt);
  };
  const from = seconds(await timeOf(traces[0]));
  const end = Math.floor((await timeOf(traces[TASKS - 1])) / 1000) * 1000 + 1000;
  await expect.poll(() => Date.now()).toBeGreaterThan(end);
  return { pm, projectId: project.id, from, to: seconds(end), lastTrace: traces[TASKS - 1] };
}

async function openMenu(page: Page, width: number, menu: string, name: string): Promise<void> {
  if (width === 375) {
    await page.getByTestId('mobile-menu-button').press('Enter');
    await page.getByTestId('mobile-nav-drawer').getByRole('link', { name }).press('Enter');
    await expect(page.getByTestId('mobile-nav-drawer')).toHaveCount(0);
  } else {
    await page.getByRole('navigation', { name: menu }).getByRole('link', { name }).press('Enter');
  }
}

/** main은 넘친 폭을 스스로 처리하므로 문서 폭과 따로 본다. */
async function expectNoOverflow(page: Page): Promise<void> {
  await waitForFontsAndIdle(page);
  await assertNoPageHorizontalOverflow(page);
  expect(await page.locator('main').evaluate((el) => el.scrollWidth - el.clientWidth), '본문의 가로 넘침').toBeLessThanOrEqual(1);
}

async function download(page: Page, button: Locator) {
  const [file] = await Promise.all([page.waitForEvent('download'), button.press('Enter')]);
  return { name: file.suggestedFilename(), text: await readFile(await file.path(), 'utf8') };
}

for (const locale of ['ko', 'en'] as const) {
  for (const width of [1440, 375]) {
    test(`E2E 관리자가 권한 표를 보고 감사 기록을 검색해 CSV로 받는다 (${locale}, ${width}px)`, async ({ page, request }, testInfo) => {
      const tracker = attachRuntimeErrorTracker(page);
      const label = LABELS[locale];
      const shot = (name: string) => page.screenshot({ path: testInfo.outputPath(`${name}-${locale}-${width}.png`), fullPage: true });
      const data = await seed(request);
      await page.setViewportSize({ width, height: 900 });
      // 표시 단위는 모든 화면에 쓰는 값이라, 서버 값을 바꾸지 않고 이 화면의 응답만 정한다.
      await page.route('**/api/v1/settings/public', (route) => route.fulfill({ json: { UI_DEFAULT_PAGE_SIZE: 10 } }));
      await page.addInitScript((code) => {
        sessionStorage.setItem('plm_studio_demo_user', 'admin');
        localStorage.setItem('plm_studio_locale', code);
      }, locale);
      const searches: string[] = [];
      page.on('request', (req) => {
        if (req.url().includes('/admin/audit/search')) searches.push(req.url());
      });
      await page.goto('/admin/users');

      // 권한 매트릭스: 메뉴와 탭의 이름, 서버 표와 같은 칸
      const matrix = (await (await request.get('/api/v1/admin/permissions/matrix', { headers: ADMIN })).json()) as PermissionMatrix;
      await openMenu(page, width, label.menu, label.permissions);
      await expect(page).toHaveURL(/\/admin\/permissions$/);
      const tabs = page.getByRole('navigation', { name: label.tabs });
      await expect(tabs.getByRole('link', { name: label.permissions })).toHaveAttribute('aria-current', 'page');
      for (const table of matrix.tables) {
        const region = page.getByRole('region', { name: `${table.title} 권한 표` });
        await expect(region.locator('tbody td')).toHaveText(
          table.rows.flatMap((row) =>
            row.cells.map((cell) => `${{ ALLOW: '허용', CONDITIONAL: '조건부', DENY: '불가' }[cell.decision]}${cell.condition ?? ''}`),
          ),
        );
        // 넓은 표는 페이지가 아니라 표 영역이 움직인다.
        await region.focus();
        await expect(region).toBeFocused();
      }
      await expectNoOverflow(page);
      await shot('permissions');

      // 감사 검색: 누르기 전에는 검색 API를 부르지 않는다.
      await tabs.getByRole('link', { name: label.audit }).press('Enter');
      const search = page.getByRole('button', { name: '검색', exact: true });
      await expect(page.getByText('최근 200건')).toBeVisible();
      await expectNoOverflow(page);
      await shot('audit-default');
      expect(searches).toEqual([]);

      await page.getByLabel('한 사람').selectOption(data.pm.id);
      await page.getByLabel('모듈').selectOption('PMS');
      await page.getByLabel('시작 (UTC, 포함)').fill(data.from);
      await page.getByLabel('종료 (UTC, 제외)').fill(data.to);
      await page.getByLabel('최대 건수 (1~1000)').fill(String(TASKS));
      await page.getByLabel('행위 코드').fill('TASK_CREATED');
      await page.keyboard.press('Enter');

      const params = {
        actorId: data.pm.id, module: 'PMS', action: 'TASK_CREATED', from: `${data.from}Z`, to: `${data.to}Z`, limit: String(TASKS),
      };
      const expected = (await (await request.get('/api/v1/admin/audit/search', { headers: ADMIN, params })).json()) as AuditSearchResult;
      expect(expected.items).toHaveLength(TASKS);
      const rows = page.getByTestId(/^admin-audit-search-row-/);
      const csv = page.getByRole('button', { name: 'CSV 내보내기' });
      await expect(rows).toHaveCount(10);
      expect(searches).toHaveLength(1);
      expect(Object.fromEntries(new URL(searches[0]).searchParams)).toEqual(params);
      await expect(page.getByText(/더 있을 수 있으니/)).toBeVisible();
      await expectNoOverflow(page);
      await shot('audit-search');

      // 펼치기 전후의 CSV가 같고 화면 표시 건수에 묶이지 않는다.
      const before = await download(page, csv);
      await page.getByRole('button', { name: '더 보기 (2건 남음)' }).press('Enter');
      await expect(rows).toHaveCount(TASKS);
      await expect(rows.nth(10)).toBeFocused();
      const ids = await rows.evaluateAll((els) => els.map((el) => el.getAttribute('data-testid')!.replace('admin-audit-search-row-', '')));
      expect(ids).toEqual(expected.items.map((item) => item.id));
      const after = await download(page, csv);
      expect(after).toEqual(before);
      expect(before.name).toBe('audit-search.csv');
      expect(before.text.startsWith('\ufeffoccurredAt,actorId,action,')).toBe(true);
      const lines = before.text.split('\r\n');
      expect(lines.pop()).toBe('');
      expect(lines.slice(1).map((line) => line.split(',').at(-1))).toEqual(ids);
      expect(lines.slice(1).map((line) => line.split(',')[0])).toEqual(expected.items.map((item) => item.occurredAt));

      // 바꾼 조건은 적용할 때까지 내보내지 못한다.
      await page.getByLabel('추적 ID').fill(data.lastTrace);
      await expect(csv).toBeDisabled();
      await expect(page.getByText(/아직 적용하지 않았습니다/)).toBeVisible();
      await expectNoOverflow(page);
      await shot('audit-changed');
      await search.press('Enter');
      await expect(rows).toHaveCount(1);
      await expect(rows).toContainText(data.lastTrace);
      await expect(csv).toBeEnabled();

      await page.getByRole('button', { name: '초기화' }).press('Enter');
      await expect(csv).toHaveCount(0);
      await expect(page.getByLabel('시작 (UTC, 포함)')).toHaveValue('');
      await expect(page.getByText('최근 200건')).toBeVisible();
      tracker.assertClean();
    });
  }
}

test('E2E 관리자가 아니면 주소로 들어와도 관리자 API를 부르지 않는다', async ({ page }) => {
  const calls: string[] = [];
  page.on('request', (req) => {
    if (req.url().includes('/api/v1/admin/')) calls.push(req.url());
  });
  await page.addInitScript(() => sessionStorage.setItem('plm_studio_demo_user', 'viewer'));
  for (const url of ['/admin/permissions', '/admin/audit']) {
    await page.goto(url);
    await expect(page.getByText('관리자만 볼 수 있습니다')).toBeVisible();
    await waitForFontsAndIdle(page);
  }
  expect(calls).toEqual([]);
});
