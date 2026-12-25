import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import type { Approval, Ecn, Eco, Part } from '../src/api/types';
import {
  assertNoPageHorizontalOverflow,
  attachRuntimeErrorTracker,
  fetchDemoUsers,
  SAMPLE_SHA256_V1,
  switchDemoUser,
  uniqueProjectCode,
  waitForFontsAndIdle,
} from './helpers';

const WIDTHS = [375, 1440];
/** 띄어쓰기 없는 55자 이름 */
const longName = (head: string) => `${head}${'내구강화형알루미늄합금브래킷조립체고정용플레이트'.repeat(3)}`.slice(0, 55);

/** 쓸 때마다 돌려받은 버전을 다음 If-Match로 보낸다. */
function writer(request: APIRequestContext, start: number) {
  let version = start;
  return async <T>(method: 'post' | 'put', path: string, login: string, data: unknown): Promise<T> => {
    const res = await request[method](`/api/v1${path}`, { headers: { 'X-Demo-User': login, 'If-Match': `"${version}"` }, data });
    expect(res.ok(), `${method} ${path}: ${await res.text()}`).toBeTruthy();
    const body = (await res.json()) as { scopeVersion?: number; projectVersion?: number; result: T };
    version = (body.scopeVersion ?? body.projectVersion)!;
    return body.result;
  };
}

/** 긴 이름의 프로젝트와, qa가 결재할 산출물 count건, 이슈 하나 */
async function seedProject(request: APIRequestContext, count: number) {
  const users = await fetchDemoUsers(request);
  const name = longName('프로젝트');
  const created = await request.post('/api/v1/projects', {
    headers: { 'X-Demo-User': 'pm' },
    data: {
      code: uniqueProjectCode('NRW'),
      name,
      startDate: '2027-01-01',
      endDate: '2027-06-30',
      members: [{ userId: users.qa.id, role: 'APPROVER' }],
    },
  });
  expect(created.ok(), await created.text()).toBeTruthy();
  const project = (await created.json()) as { id: string; projectVersion: number };
  const path = `/projects/${project.id}`;
  const gates = await request.get(`/api/v1${path}/gates`, { headers: { 'X-Demo-User': 'pm' } });
  const gateId = ((await gates.json()) as { items: Array<{ id: string; stage: string }> }).items.find((g) => g.stage === 'PLAN')!.id;
  const write = writer(request, project.projectVersion);
  const approvals: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const deliverable = await write<{ id: string }>('post', `${path}/deliverables`, 'pm', {
      gateId,
      title: longName(`산출물${i}`),
      ownerId: users.pm.id,
      required: false,
    });
    const revision = await write<{ id: string }>('post', `${path}/deliverables/${deliverable.id}/revisions`, 'pm', {
      note: '첫 개정',
      fileName: 'spec.pdf',
      sizeBytes: 1024,
      sha256: SAMPLE_SHA256_V1,
    });
    const submitted = await write<{ id: string }>('post', `${path}/deliverables/${deliverable.id}/revisions/${revision.id}/submit`, 'pm', {
      approverIds: [users.qa.id],
    });
    approvals.push(submitted.id);
  }
  const issue = longName('이슈');
  await write('post', `${path}/tickets`, 'pm', {
    kind: 'ISSUE',
    title: issue,
    description: null,
    severity: 'HIGH',
    ownerId: users.pm.id,
    gateId,
    blocking: false,
    dueDate: null,
  });
  return { id: project.id, name, issue, approvals };
}

async function openAs(page: Page, login: string, url: string): Promise<void> {
  await page.goto('/dashboard');
  await switchDemoUser(page, login);
  await page.goto(url);
  await waitForFontsAndIdle(page);
}

/** 이름이 한 글자씩 접히지 않고, 스크롤 영역 밖의 무엇에도 잘리지 않는다. */
async function expectReadable(name: Locator): Promise<void> {
  await expect(name).toBeVisible();
  const box = await name.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const rects = [...range.getClientRects()].filter((r) => r.width > 0);
    const right = Math.max(...rects.map((r) => r.right));
    let limit = document.documentElement.clientWidth;
    for (let a: Element | null = el; a; a = a.parentElement) {
      const overflow = getComputedStyle(a).overflowX;
      if (overflow === 'auto' || overflow === 'scroll') {
        limit = Infinity;
        break;
      }
      if (overflow === 'hidden') limit = Math.min(limit, a.getBoundingClientRect().right);
    }
    return { lines: new Set(rects.map((r) => Math.round(r.top))).size, right, limit };
  });
  expect(box.lines, '55자 이름의 줄 수').toBeLessThanOrEqual(8);
  expect(box.right, '이름의 오른쪽 끝').toBeLessThanOrEqual(box.limit + 1);
}

/** main은 넘친 폭을 숨기므로 문서 폭과 따로 본다. */
async function expectNoOverflow(page: Page): Promise<void> {
  await assertNoPageHorizontalOverflow(page);
  expect(await page.locator('main').evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
}

async function expectKeyboardScroll(page: Page, name: string): Promise<void> {
  const region = page.getByRole('region', { name, exact: true });
  await region.focus();
  await expect(region).toBeFocused();
  expect(await region.evaluate((el) => el.scrollWidth - el.clientWidth), `${name}의 넘친 폭`).toBeGreaterThan(0);
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => region.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
}

test('E2E 긴 이름의 프로젝트, 산출물, 이슈 표를 375px과 1440px에서 읽고 키보드로 스크롤한다', async ({ page, request }) => {
  const tracker = attachRuntimeErrorTracker(page);
  const project = await seedProject(request, 1);
  const screens = [
    { url: '/dashboard', table: '프로젝트 현황 표', name: project.name },
    { url: '/projects', table: '프로젝트 표', name: project.name },
    { url: `/projects/${project.id}?tab=deliverables`, table: '산출물 표', name: longName('산출물0') },
    { url: `/projects/${project.id}?tab=tickets`, table: '이슈/리스크 표', name: project.issue },
  ];
  await openAs(page, 'pm', '/dashboard');
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 812 });
    for (const screen of screens) {
      await page.goto(screen.url);
      await waitForFontsAndIdle(page);
      const table = page.getByRole('region', { name: screen.table, exact: true });
      await expectReadable(table.getByText(screen.name, { exact: true }).first());
      await expectNoOverflow(page);
      if (width === 375) await expectKeyboardScroll(page, screen.table);
    }
  }
  tracker.assertClean();
});

test('E2E 긴 이름의 품목, BOM, ECO, ECN을 375px과 1440px의 목록과 상세에서 모두 읽는다', async ({ page, request }) => {
  const tracker = attachRuntimeErrorTracker(page);
  const users = await fetchDemoUsers(request);
  const created = await request.post('/api/v1/pdm/scopes', {
    headers: { 'X-Demo-User': 'pm' },
    data: { code: uniqueProjectCode('NRW'), name: longName('범위') },
  });
  expect(created.status(), await created.text()).toBe(201);
  const scope = (await created.json()) as { id: string; scopeVersion: number };
  const base = `/pdm/scopes/${scope.id}`;
  const write = writer(request, scope.scopeVersion);
  await write('put', `${base}/members/${users.engineer.id}`, 'pm', { role: 'EDITOR' });
  await write('put', `${base}/members/${users.qa.id}`, 'pm', { role: 'APPROVER' });
  const names = { part: longName('품목'), change: longName('변경'), number: `N${'ABCDEFGHIJ'.repeat(5)}` };
  const part = await write<Part>('post', `${base}/parts`, 'engineer', { number: names.number, name: names.part, unit: 'EA' });
  const child = await write<Part>('post', `${base}/parts`, 'engineer', { number: `C${names.number}`, name: names.part, unit: 'EA' });
  const bom = await write<{ id: string }>('post', `${base}/boms`, 'engineer', {
    rootPartId: part.id,
    rootPartRevisionId: part.revision.revisionId,
  });
  await write('put', `${base}/boms/${bom.id}`, 'engineer', {
    rootPartRevisionId: part.revision.revisionId,
    lines: [
      {
        sortNo: 1,
        childPartId: child.id,
        childPartRevisionId: child.revision.revisionId,
        childBomRevisionId: null,
        quantity: '2',
        unit: 'EA',
        note: null,
      },
    ],
  });
  const eco = await write<Eco>('post', `${base}/ecos`, 'engineer', { number: uniqueProjectCode('ECO'), title: names.change });
  await write('put', `${base}/ecos/${eco.id}`, 'engineer', {
    title: names.change,
    items: [{ entityType: 'PART', entityId: part.id, toRevisionId: part.revision.revisionId }],
  });
  const submitted = await write<Eco>('post', `${base}/ecos/${eco.id}/submit`, 'engineer', { approverIds: [users.qa.id] });
  await write<Approval>('post', `/approvals/${submitted.lastApprovalId}/approve`, 'qa', {});
  const ecns = await request.get(`/api/v1${base}/ecns`, { headers: { 'X-Demo-User': 'pm' } });
  const ecn = ((await ecns.json()) as { items: Ecn[] }).items[0];

  await openAs(page, 'engineer', '/dashboard');
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 812 });
    for (const [url, list, detail, name] of [
      [`/pdm/parts?scope=${scope.id}&part=${part.id}`, '품목 목록', '품목 상세', names.part],
      [`/pdm/bom?scope=${scope.id}&bom=${bom.id}`, 'BOM 목록', 'BOM 상세', names.part],
      [`/pdm/eco?scope=${scope.id}&eco=${eco.id}`, 'ECO 목록', 'ECO 상세', names.change],
      [`/pdm/ecn?scope=${scope.id}&ecn=${ecn.id}`, 'ECN 목록', 'ECN 상세', names.change],
    ] as const) {
      await page.goto(url);
      await waitForFontsAndIdle(page);
      await expectReadable(page.getByRole('region', { name: list, exact: true }).getByText(name).first());
      await expectReadable(page.getByRole('region', { name: detail, exact: true }).getByText(name).first());
      await expectNoOverflow(page);
    }
    const revision = page.getByTestId('pdm-ecn-items').getByRole('cell', { name: /발행됨$/ }).last();
    const lines = await revision.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
    });
    expect(lines, '발행 개정 칸의 줄 수').toBe(1);
    if (width === 375) await expectKeyboardScroll(page, 'ECN 대상 표');
  }
  tracker.assertClean();
});

test('E2E 375px 결재함은 목록을 접고, 키보드로 펼쳐 고른 결재와 링크로 연 결재를 보여 준다', async ({ page, request }) => {
  const tracker = attachRuntimeErrorTracker(page);
  await seedProject(request, 5);
  await page.setViewportSize({ width: 375, height: 812 });
  await openAs(page, 'qa', '/approvals?box=mine');
  // 다른 테스트가 남긴 대기 결재가 있을 수 있어 건수와 순서는 서버에서 읽는다.
  const response = await request.get('/api/v1/approvals?box=mine', { headers: { 'X-Demo-User': 'qa' } });
  const ids = ((await response.json()) as { items: Approval[] }).items.map((a) => a.id);
  const row = (id: string) => page.getByTestId(`approval-item-${id}`);
  const rows = page.locator('[data-testid^="approval-item-"]:visible');
  const toggle = page.getByTestId('approval-list-toggle');

  await expect(rows).toHaveCount(3);
  await expect(page.getByTestId('approval-list-summary')).toHaveText(`전체 ${ids.length}건`);
  await expect(toggle).toHaveText(`목록 더 보기 (${ids.length - 3}건 남음)`);

  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(rows).toHaveCount(ids.length);
  await expect(row(ids[3])).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(rows).toHaveCount(3);
  await expect(row(ids[4])).toBeFocused();
  await expect(row(ids[4])).toBeInViewport();
  await expect(row(ids[4])).toHaveAttribute('aria-current', 'true');

  const last = ids[ids.length - 1];
  await page.goto(`/approvals?box=mine&id=${last}`);
  await expect(page.getByTestId('approve-approval-btn')).toBeVisible();
  await expect(rows).toHaveCount(3);
  await expect(row(last)).toBeVisible();
  await expect(row(last)).toHaveAttribute('aria-current', 'true');
  await expectNoOverflow(page);

  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(rows).toHaveCount(ids.length);
  await expect(toggle).toBeHidden();
  await expect(page.getByTestId('approval-list-summary')).toBeHidden();
  tracker.assertClean();
});
