import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import type { Part, PdmScope } from '../src/api/types';
import { attachRuntimeErrorTracker, fetchDemoUsers, switchDemoUser, uniqueProjectCode, waitForFontsAndIdle } from './helpers';

type Users = Awaited<ReturnType<typeof fetchDemoUsers>>;

/** 데모 범위를 건드리지 않도록 범위를 새로 만든다. 쓰기마다 최신 scopeVersion을 읽어 If-Match로 보낸다. */
async function createScope(request: APIRequestContext, users: Users) {
  const created = await request.post('/api/v1/pdm/scopes', {
    headers: { 'X-Demo-User': 'pm' },
    data: { code: uniqueProjectCode('OWN'), name: `소유자 규칙 E2E 범위 ${uniqueProjectCode('S')}` },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { id } = (await created.json()) as PdmScope;
  const path = `/api/v1/pdm/scopes/${id}`;
  const version = async () => {
    const res = await request.get(path, { headers: { 'X-Demo-User': 'pm' } });
    expect(res.ok(), await res.text()).toBeTruthy();
    return ((await res.json()) as PdmScope).scopeVersion;
  };
  const send = async (method: 'post' | 'put', suffix: string, login: string, data: unknown) =>
    request[method](`${path}${suffix}`, {
      headers: { 'X-Demo-User': login, 'If-Match': `"${await version()}"` },
      data,
    });
  const member = await send('put', `/members/${users.engineer.id}`, 'pm', { role: 'EDITOR' });
  expect(member.ok(), await member.text()).toBeTruthy();
  return { id, send };
}

async function loginAt(page: Page, login: string, url: string): Promise<void> {
  await page.goto('/dashboard');
  await switchDemoUser(page, login);
  await page.goto(url);
  await waitForFontsAndIdle(page);
}

/** pm이 멤버 창에서 규칙을 골라 저장한다. */
async function saveRule(page: Page, url: string, rule: string): Promise<void> {
  await loginAt(page, 'pm', url);
  await page.getByTestId('pdm-open-manage-scope-btn').click();
  const select = page.getByLabel('소유자 변경 권한');
  await expect(select).toBeEnabled();
  await select.selectOption(rule);
  const [response] = await Promise.all([
    page.waitForResponse((res) => res.request().method() === 'PUT' && res.url().endsWith('/owner-change-rule')),
    page.getByTestId('pdm-owner-change-rule-save').click(),
  ]);
  expect(response.status(), await response.text()).toBe(200);
  await expect(select).toHaveValue(rule);
}

test.describe('PDM 소유자 변경 권한 E2E', () => {
  test('E2E-09 관리자만 규칙으로 바꾸면 편집자 소유자의 버튼이 사라지고 되돌리면 다시 넘길 수 있다', async ({ page, request }) => {
    const tracker = attachRuntimeErrorTracker(page);
    const users = await fetchDemoUsers(request);
    const scope = await createScope(request, users);
    const created = await scope.send('post', '/parts', 'engineer', { number: `P-${uniqueProjectCode('P')}`, name: '규칙 대상 품목', unit: 'EA' });
    expect(created.status(), await created.text()).toBe(201);
    const part = ((await created.json()) as { result: Part }).result;
    const url = `/pdm/parts?scope=${scope.id}&part=${part.id}`;

    await saveRule(page, url, 'MANAGER_ONLY');
    await page.getByTestId('pdm-scope-tab-audit').click();
    const audit = page.getByTestId('pdm-audit-list');
    await expect(audit).toContainText('PDM_OWNER_CHANGE_RULE_CHANGED');
    await expect(audit).toContainText('MANAGER_AND_OWNER → MANAGER_ONLY');

    await loginAt(page, 'engineer', url);
    await expect(page.getByTestId('pdm-part-detail')).toContainText('규칙 대상 품목');
    await expect(page.getByTestId('pdm-owner-change-btn')).toHaveCount(0);
    const denied = await scope.send('put', `/owners/PART/${part.id}`, 'engineer', { ownerId: users.pm.id });
    expect(denied.status(), await denied.text()).toBe(403);

    await saveRule(page, url, 'MANAGER_AND_OWNER');

    await loginAt(page, 'engineer', url);
    await page.getByTestId('pdm-owner-change-btn').click();
    const modal = page.getByTestId('pdm-owner-change-modal');
    await modal.getByTestId('pdm-owner-change-select').selectOption(users.pm.id);
    const [changed] = await Promise.all([
      page.waitForResponse((res) => res.request().method() === 'PUT' && res.url().endsWith(`/owners/PART/${part.id}`)),
      modal.getByTestId('pdm-owner-change-submit').click(),
    ]);
    expect(changed.status(), await changed.text()).toBe(200);
    await expect(modal).toHaveCount(0);
    await expect(page.getByTestId('pdm-part-detail')).toContainText(`소유자 ${users.pm.displayName}`);
    tracker.assertClean();
  });
});
