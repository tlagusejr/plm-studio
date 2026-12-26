import { expect, test, type Page, type APIRequestContext } from '@playwright/test';
import type { BomDetail, Part, PdmScope } from '../src/api/types';
import { assertNoPageHorizontalOverflow, fetchDemoUsers, uniqueProjectCode } from './helpers';

async function createScope(request: APIRequestContext) {
  const users = await fetchDemoUsers(request);
  const response = await request.post('/api/v1/pdm/scopes', {
    headers: { 'X-Demo-User': 'pm' },
    data: { code: uniqueProjectCode('OWN'), name: 'EBOM 소유권 E2E' },
  });
  expect(response.status(), await response.text()).toBe(201);
  const { id } = (await response.json()) as PdmScope;
  const base = `/api/v1/pdm/scopes/${id}`;
  const read = async <T>(suffix: string): Promise<T> => {
    const res = await request.get(base + suffix, { headers: { 'X-Demo-User': 'pm' } });
    expect(res.ok(), await res.text()).toBeTruthy();
    return res.json();
  };
  const headers = async (login: string) => ({
    'X-Demo-User': login, 'If-Match': `"${(await read<PdmScope>('')).scopeVersion}"`,
  });
  const write = async <T>(method: 'post' | 'put', suffix: string, data: unknown, login = 'engineer'): Promise<T> => {
    const res = await request[method](base + suffix, { headers: await headers(login), data });
    expect(res.ok(), await res.text()).toBeTruthy();
    return ((await res.json()) as { result: T }).result;
  };
  await write('put', `/members/${users.engineer.id}`, { role: 'EDITOR' }, 'pm');
  const part = (name: string, login = 'pm') =>
    write<Part>('post', '/parts', { number: uniqueProjectCode('P'), name, unit: 'EA' }, login);
  const root = await part('소유권 조립품');
  const bolt = await part('볼트');
  const rootPartRevisionId = root.revision.revisionId;
  const empty = await write<BomDetail>('post', '/boms', { rootPartId: root.id, rootPartRevisionId });
  const path = '/boms/' + empty.id;
  const line = { childPartId: bolt.id, childPartRevisionId: bolt.revision.revisionId, sortNo: 10, quantity: '2', unit: 'EA' };
  const bom = await write<BomDetail>('put', path, { rootPartRevisionId, lines: [line] });
  return { users, id, base, headers, read, write, path, bom, line: { ...line, lineKey: bom.lines[0].lineKey } };
}

async function transfer(pm: Page, ownerId: string) {
  await pm.getByTestId('pdm-owner-change-btn').press('Enter');
  await pm.getByTestId('pdm-owner-change-select').selectOption(ownerId);
  const done = pm.waitForResponse(r => r.request().method() === 'PUT' && r.url().includes('/owners/BOM/'));
  await pm.getByTestId('pdm-owner-change-submit').press('Enter');
  expect((await done).status()).toBe(200);
  await expect(pm.getByTestId('pdm-owner-change-modal')).toHaveCount(0);
}

for (const mode of ['403', 'reload', 'list', 'revoked', 'scope', 'user'] as const) {
  test(`EBOM 소유권 변경 후 초안·목록 (${mode})`, async ({ page, context, request }, info) => {
    const { users, id, base, headers, read, write, path, bom, line } = await createScope(request);
    const other = mode === 'scope' ? await createScope(request) : null;
    const pm = await context.newPage();
    const width = mode === 'reload' || mode === 'list' ? 375 : 1440;
    for (const [tab, login] of [[page, 'engineer'], [pm, 'pm']] as const) {
      await tab.setViewportSize({ width, height: 900 });
      await tab.addInitScript(({ login, width }) => {
        sessionStorage.setItem('plm_studio_demo_user', login);
        localStorage.setItem('plm_studio_locale', width === 375 ? 'en' : 'ko');
      }, { login, width });
      await tab.goto(`/pdm/bom?scope=${id}&bom=${bom.id}`);
      await tab.getByRole('treeitem').first().press('Enter');
    }
    const row = page.getByTestId('pdm-bom-row-' + bom.id);
    const qty = page.locator('[name="quantity"]');
    const note = page.locator('[name="note"]');
    const save = page.getByTestId('bom-save-btn');
    const copy = page.getByTestId('bom-past-draft');
    const reload = page.getByTestId('pdm-bom-reload-btn');
    const revisions = page.getByTestId('pdm-bom-revision-select');
    await expect(row).toContainText(users.engineer.displayName);
    if (mode !== 'list') {
      await qty.fill('88');
      await note.fill('미저장 메모');
    }
    await transfer(pm, users.pm.id);
    if (mode === '403') {
      const denied = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().endsWith(base + path));
      await save.press('Enter');
      expect((await denied).status()).toBe(403);
    }
    if (mode === 'revoked') {
      const removal = await request.delete(base + '/members/' + users.engineer.id, { headers: await headers('pm') });
      expect(removal.ok(), await removal.text()).toBeTruthy();
      await reload.press('Enter');
      await expect(row).toHaveCount(0, { timeout: 4000 });
      await expect(copy).toHaveCount(0);
      await expect(qty).toHaveCount(0);
      await expect(page.getByTestId('bom-tree')).toHaveCount(0);
      return;
    }
    if (mode !== '403') await reload.press('Enter');
    if (mode !== 'list') await expect(row).toContainText(users.pm.displayName);
    await expect(save).toHaveCount(0);
    await expect(qty).toHaveCount(0);
    await assertNoPageHorizontalOverflow(page);
    await page.screenshot({ path: info.outputPath('readonly.png'), fullPage: true });
    if (mode === 'list') {
      expect((await read<{ item: BomDetail }>(path)).item.ownerId).toBe(users.pm.id);
      expect((await read<{ items: BomDetail[] }>('/boms')).items[0].ownerId).toBe(users.pm.id);
      await expect(row).toContainText(users.pm.displayName, { timeout: 3000 });
      return;
    }
    await expect(copy).toHaveValue(/미저장 메모/);
    await expect(page.getByTestId('bom-readonly-draft')).toContainText(width === 375 ? 'read-only' : '읽기 전용');
    if (mode === 'user' || other) {
      const picker = page.getByTestId(other ? 'pdm-scope-select' : 'demo-user-select');
      const next = other ? other.id : 'pm';
      await picker.selectOption(next);
      await page.getByTestId('unsaved-stay-btn').press('Enter');
      await expect(copy).toHaveValue(/미저장 메모/);
      await picker.selectOption(next);
      await page.getByTestId('unsaved-leave-btn').press('Enter');
      await expect(picker).toHaveValue(next);
      await expect(copy).toHaveCount(0);
      await expect(page.getByTestId('pdm-bom-container')).toHaveCount(0);
      if (other) {
        await expect(row).toHaveCount(0);
      } else {
        await row.press('Enter');
        await page.getByRole('treeitem').first().press('Enter');
        await expect(qty).toHaveValue('2');
        await expect(note).toHaveValue('');
      }
      return;
    }
    await revisions.selectOption(bom.revision.revisionId);
    await expect(page.getByTestId('unsaved-stay-btn')).toBeVisible({ timeout: 3000 });
    await page.getByTestId('unsaved-stay-btn').press('Enter');
    await expect(revisions).toHaveValue('latest');
    await copy.focus();
    await expect(copy).toHaveValue(/"quantity": "88"/);
    if (mode === 'reload') {
      await page.getByTestId('bom-past-discard').press('Enter');
      await page.getByTestId('pdm-bom-discard-confirm').press('Enter');
      await expect(copy).toHaveCount(0);
      await expect(save).toHaveCount(0);
      await revisions.selectOption(bom.revision.revisionId);
      await expect(revisions).toHaveValue(bom.revision.revisionId);
      return;
    }
    await write('put', path, { rootPartRevisionId: bom.rootPartRevisionId, lines: [{ ...line, unit: 'kg', quantity: '7' }] }, 'pm');
    await write('put', '/owners/BOM/' + bom.id, { ownerId: users.engineer.id }, 'pm');
    await reload.press('Enter');
    await expect(page.getByTestId('bom-overlaps')).toContainText(/“7”.*“88”/);
    await expect(save).toBeDisabled();
    await page.getByTestId('bom-conflict-rebase-btn').press('Enter');
    await expect(qty).toHaveValue('88');
    await expect(note).toHaveValue('미저장 메모');
    const saved = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().endsWith(base + path));
    await save.press('Enter');
    expect((await saved).status()).toBe(200);
    expect((await read<{ item: BomDetail }>(path)).item.lines).toMatchObject([{ quantity: '88', note: '미저장 메모', unit: 'kg' }]);
  });
}
