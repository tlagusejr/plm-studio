import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import type { Eco, Part } from '../src/api/types';
import {
  assertNoPageHorizontalOverflow,
  attachRuntimeErrorTracker,
  fetchDemoUsers,
  switchDemoUser,
  uniqueProjectCode,
  waitForFontsAndIdle,
} from './helpers';

/** 이 테스트만 쓰는 범위. 쓰기마다 최신 scopeVersion을 읽어 보내므로 다른 사람이 먼저 바꾼 상황도 이것으로 만든다. */
async function createScope(request: APIRequestContext) {
  const users = await fetchDemoUsers(request);
  const created = await request.post('/api/v1/pdm/scopes', {
    headers: { 'X-Demo-User': 'pm' },
    data: { code: uniqueProjectCode('ECOC'), name: `ECO 충돌 E2E 범위 ${uniqueProjectCode('S')}` },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  const path = `/api/v1/pdm/scopes/${id}`;
  const read = async <T>(suffix: string): Promise<T> => {
    const res = await request.get(`${path}${suffix}`, { headers: { 'X-Demo-User': 'pm' } });
    expect(res.ok(), await res.text()).toBeTruthy();
    return (await res.json()) as T;
  };
  const write = async <T>(method: 'post' | 'put', suffix: string, login: string, data: unknown): Promise<T> => {
    const { scopeVersion } = await read<{ scopeVersion: number }>('');
    const res = await request[method](`${path}${suffix}`, {
      headers: { 'X-Demo-User': login, 'If-Match': `"${scopeVersion}"` },
      data,
    });
    expect(res.ok(), `${method} ${suffix}: ${await res.text()}`).toBeTruthy();
    return ((await res.json()) as { result: T }).result;
  };
  for (const [login, role] of [
    ['engineer', 'EDITOR'],
    ['qa', 'APPROVER'],
  ] as const) {
    await write('put', `/members/${users[login].id}`, 'pm', { role });
  }
  const addPart = (login: string) =>
    write<Part>('post', '/parts', login, { number: `P-${uniqueProjectCode('P')}`, name: '충돌 대상 품목', unit: 'EA' });
  return { id, users, read, write, addPart };
}

async function openEco(page: Page, url: string): Promise<void> {
  await page.goto('/dashboard');
  await switchDemoUser(page, 'engineer');
  await page.goto(url);
  await waitForFontsAndIdle(page);
}

/** 키보드로 버튼을 누르고 그 쓰기 응답의 상태를 확인한다. */
async function pressAndExpect(page: Page, testId: string, path: RegExp, status: number): Promise<void> {
  const button = page.getByTestId(testId);
  await expect(button).toBeEnabled();
  await button.focus();
  const [response] = await Promise.all([
    page.waitForResponse((res) => res.request().method() === 'POST' && path.test(new URL(res.url()).pathname)),
    page.keyboard.press('Enter'),
  ]);
  expect(response.status(), await response.text()).toBe(status);
}

for (const width of [1440, 375]) {
  test(`ECO 만들기와 상신은 버전 충돌 뒤 새로고침 없이 다시 눌러 끝낼 수 있다 (${width}px)`, async ({ page, request }, testInfo) => {
    const tracker = attachRuntimeErrorTracker(page);
    await page.setViewportSize({ width, height: 900 });
    const scope = await createScope(request);
    const part = await scope.addPart('engineer');
    await openEco(page, `/pdm/eco?scope=${scope.id}`);

    // 만들기: 창을 연 사이 다른 사용자가 같은 범위를 바꾼다.
    const number = `ECO-${uniqueProjectCode('C')}`;
    await page.getByTestId('pdm-open-create-eco-btn').click();
    await page.getByTestId('pdm-eco-number-input').fill(number);
    await page.getByTestId('pdm-eco-title-input').fill('충돌 뒤에도 남을 제목');
    await page.getByTestId('pdm-eco-reason-input').fill('충돌 뒤에도 남을 사유');
    await scope.addPart('pm');
    await pressAndExpect(page, 'pdm-create-eco-submit', /\/ecos$/, 409);

    const createModal = page.getByTestId('pdm-create-eco-modal');
    await expect(createModal.getByTestId('stale-version-banner')).toBeVisible();
    await waitForFontsAndIdle(page);
    await expect(page.getByTestId('pdm-eco-number-input')).toHaveValue(number);
    await expect(page.getByTestId('pdm-eco-title-input')).toHaveValue('충돌 뒤에도 남을 제목');
    await expect(page.getByTestId('pdm-eco-reason-input')).toHaveValue('충돌 뒤에도 남을 사유');
    expect((await scope.read<{ items: Eco[] }>('/ecos')).items).toHaveLength(0);
    await assertNoPageHorizontalOverflow(page);
    await page.screenshot({ path: testInfo.outputPath(`create-conflict-${width}.png`) });

    await pressAndExpect(page, 'pdm-create-eco-submit', /\/ecos$/, 201);
    await expect(createModal).toHaveCount(0);
    await expect(page).toHaveURL(/eco=/);
    const ecoId = new URL(page.url()).searchParams.get('eco')!;

    // 상신: 결재자를 고른 사이 다른 사용자가 같은 범위를 바꾼다.
    await scope.write('put', `/ecos/${ecoId}`, 'engineer', {
      title: '충돌 뒤에도 남을 제목',
      reason: '충돌 뒤에도 남을 사유',
      items: [{ entityType: 'PART', entityId: part.id, toRevisionId: part.revision.revisionId }],
    });
    await page.getByTestId('pdm-eco-refresh-btn').click();
    await expect(page.getByTestId('pdm-eco-submit-btn')).toBeEnabled();
    await page.getByTestId('pdm-eco-submit-btn').click();
    const approver = page.getByTestId(`pdm-eco-approver-${scope.users.qa.id}`);
    await approver.check();
    await scope.addPart('pm');
    await pressAndExpect(page, 'pdm-eco-submit-confirm', /\/ecos\/[^/]+\/submit$/, 409);

    const submitModal = page.getByTestId('pdm-eco-submit-modal');
    await expect(submitModal.getByTestId('stale-version-banner')).toBeVisible();
    await waitForFontsAndIdle(page);
    await expect(approver).toBeChecked();
    expect((await scope.read<{ item: Eco }>(`/ecos/${ecoId}`)).item.status).toBe('DRAFT');
    await assertNoPageHorizontalOverflow(page);
    await page.screenshot({ path: testInfo.outputPath(`submit-conflict-${width}.png`) });

    await pressAndExpect(page, 'pdm-eco-submit-confirm', /\/ecos\/[^/]+\/submit$/, 200);
    await expect(submitModal).toHaveCount(0);
    await expect(page.getByTestId('pdm-eco-readonly-reason')).toContainText('결재 중인 ECO');
    expect((await scope.read<{ item: Eco }>(`/ecos/${ecoId}`)).item.status).toBe('IN_REVIEW');
    tracker.assertClean();
  });
}
