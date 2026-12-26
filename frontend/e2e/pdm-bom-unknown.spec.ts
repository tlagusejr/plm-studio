import { writeFile } from 'node:fs/promises';
import { expect, test, type Page, type Route, type APIRequestContext } from '@playwright/test';
import type { BomDetail, Part, PdmScope } from '../src/api/types';
import { assertNoPageHorizontalOverflow, fetchDemoUsers, uniqueProjectCode } from './helpers';

async function createScope(request: APIRequestContext) {
  const users = await fetchDemoUsers(request);
  const response = await request.post('/api/v1/pdm/scopes', {
    headers: { 'X-Demo-User': 'pm' },
    data: { code: uniqueProjectCode('ROOT'), name: 'EBOM 두 창 E2E' },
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
  const bomAt = async (bom: BomDetail) =>
    (await read<{ item: BomDetail }>(`/boms/${bom.id}?revisionId=${bom.revision.revisionId}`)).item;
  return { id, base, write, part, bomAt, read, users, headers };
}

async function seed(request: APIRequestContext) {
  const scope = await createScope(request);
  const root = await scope.part('조립품');
  const bolt = await scope.part('볼트');
  const nut = await scope.part('너트');
  const washer = await scope.part('와셔');
  const create = (part: Part, login: string) => scope.write<BomDetail>('post', '/boms', {
    rootPartId: part.id, rootPartRevisionId: part.revision.revisionId,
  }, login);
  const sub = await create(nut, 'pm');
  const empty = await create(root, 'engineer');
  const path = '/boms/' + empty.id;
  const bom = await scope.write<BomDetail>('put', path, {
    rootPartRevisionId: root.revision.revisionId,
    lines: [bolt, nut].map((part, index) => ({
      sortNo: (index + 1) * 10, childPartId: part.id, childPartRevisionId: part.revision.revisionId,
      childBomRevisionId: index ? sub.revision.revisionId : null, quantity: index ? '7' : '2', unit: 'EA',
    })),
  });
  return { ...scope, path, bom, root, washer };
}

const quantity = (page: Page) => page.locator('input[name="quantity"]');
const select = (page: Page, name: string) => page.getByRole('treeitem').filter({ hasText: name }).first().press('Enter');
async function save(page: Page, url: string, status: number) {
  const response = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().endsWith(url));
  await page.getByTestId('bom-save-btn').press('Enter');
  const result = await response;
  expect(result.status(), await result.text()).toBe(status);
  return result;
}

for (const mode of ['reset', 'gateway', 'memo', 'three', 'offline', 'discard', 'focus', 'owner', 'revoked', 'scope', 'user', 'external'] as const) {
  for (const fixed of [false, true]) {
    test(`EBOM 저장 결과 확인과 키보드 복귀 (${mode}, ${fixed ? 'fixed' : 'latest'})`, async ({ page, context, request }, info) => {
      const { id, base, path, bom, write, bomAt, read, users, headers, washer } = await seed(request);
      const target = await write<BomDetail>('post', path + '/revisions', {
        change: 'NEW_ITERATION', rootPartRevisionId: bom.rootPartRevisionId,
      });
      const url = base + path;
      const open = async (tab: Page) => {
        await tab.setViewportSize({ width: fixed ? 375 : 1440, height: 900 });
        await tab.addInitScript(lang => {
          sessionStorage.setItem('plm_studio_demo_user', 'engineer');
          localStorage.setItem('plm_studio_locale', lang);
        }, fixed ? 'en' : 'ko');
        await tab.goto(`/pdm/bom?scope=${id}&bom=${bom.id}` + (fixed ? '&bomRev=' + target.revision.revisionId : ''));
        await select(tab, '볼트');
      };
      const otherScope = mode === 'scope' ? await createScope(request) : null;
      await open(page);
      const puts: unknown[] = [];
      page.on('request', r => {
        if (r.method() === 'PUT') puts.push({ version: r.headers()['if-match'], body: r.postDataJSON() });
      });
      const capture = async (name: string) => {
        await assertNoPageHorizontalOverflow(page);
        await page.screenshot({ path: info.outputPath(name + '.png'), fullPage: true });
      };
      const button = page.getByTestId('bom-save-btn');
      const keep = page.getByTestId('bom-conflict-rebase-btn');
      const copy = page.getByTestId('bom-past-draft');
      const qty = quantity(page);
      if (mode === 'focus') {
        const other = await context.newPage();
        await open(other);
        for (const tab of [page, other]) {
          await quantity(tab).fill('3');
          await select(tab, '너트');
        }
        await other.getByTestId('bom-remove-line-btn').press('Enter');
        await save(other, url, 200);
        await save(page, url, 409);
        await keep.press('Enter');
        await expect(button).toBeDisabled();
        await capture('accepted');
        await expect(page.getByRole('treeitem').first()).toBeFocused({ timeout: 2000 });
        expect(puts).toHaveLength(1);
        expect((await bomAt(target)).lines).toMatchObject([{ quantity: '3' }]);
        return;
      }

      let hold!: (route: Route) => void;
      const pending = new Promise<Route>(resolve => { hold = resolve; });
      await page.route('**' + url, route => hold(route), { times: 1 });
      await qty.fill('10');
      await button.press('Enter');
      const put = await pending;
      const committed = mode !== 'offline';
      if (committed) expect((await put.fetch()).status()).toBe(200);
      const server = await bomAt(target);
      expect(server.lines[0].quantity).toBe(committed ? '10' : '2');
      const input = mode === 'three' ? '3' : '2';
      await qty.fill(input);
      if (mode === 'memo') await page.locator('[name="note"]').fill('후속 비고');
      const reload = async () => {
        const tree = page.waitForResponse(r => r.url().includes(url + '/tree'));
        await page.getByTestId('pdm-bom-reload-btn').press('Enter');
        await tree;
        await expect(page.getByTestId('bom-refreshing-banner')).toHaveCount(0);
      };
      if (!fixed) await reload();
      if (mode === 'gateway') await put.fulfill({ status: 504, body: '' });
      else await put.abort('connectionreset');
      await expect(button).not.toHaveText(/저장 중/);
      if (fixed) await reload();
      await capture('uncertain');
      await expect(qty).toHaveValue(input, { timeout: 2000 });
      await expect(copy).toHaveValue(new RegExp('"quantity": "' + input + '"'), { timeout: 2000 });
      await expect(button).toBeDisabled();
      await page.getByTestId('pdm-bom-revision-select').selectOption(bom.revision.revisionId);
      await page.getByTestId('unsaved-stay-btn').press('Enter');
      expect(puts).toHaveLength(1);
      if (mode === 'user' || otherScope) {
        const picker = page.getByTestId(otherScope ? 'pdm-scope-select' : 'demo-user-select');
        await picker.selectOption(otherScope?.id ?? 'pm');
        await page.getByTestId('unsaved-leave-btn').press('Enter');
        await expect(picker).toHaveValue(otherScope?.id ?? 'pm');
        await expect(copy).toHaveCount(0);
        await expect(page.getByTestId('pdm-bom-container')).toHaveCount(0);
        expect(puts).toHaveLength(1);
        return;
      }
      if (mode === 'owner' || mode === 'revoked') {
        await write('put', '/owners/BOM/' + bom.id, { ownerId: users.pm.id }, 'pm');
        await reload();
        await expect(button).toHaveCount(0);
        await expect(copy).toHaveValue(/"quantity": "2"/);
        if (mode === 'revoked') {
          const removed = await request.delete(base + '/members/' + users.engineer.id, { headers: await headers('pm') });
          expect(removed.ok(), await removed.text()).toBeTruthy();
          await page.getByTestId('pdm-bom-reload-btn').press('Enter');
          await expect(copy).toHaveCount(0);
          await expect(page.getByTestId('pdm-bom-container')).toHaveCount(0);
          expect(puts).toHaveLength(1);
          return;
        }
        await write('put', '/owners/BOM/' + bom.id, { ownerId: users.engineer.id }, 'pm');
        await reload();
      }
      if (mode === 'external') {
        const nut = server.lines[1];
        const sub = await write<BomDetail>('post', '/boms/' + nut.childBomId + '/revisions', {
          change: 'NEW_ITERATION', rootPartRevisionId: nut.childPartRevisionId,
        }, 'pm');
        const changed = await write<BomDetail>('put', path, {
          rootPartRevisionId: target.rootPartRevisionId,
          lines: [...server.lines.map(({ lineKey, childPartId, childPartRevisionId, sortNo, unit }, i) => ({
            lineKey, childPartId, childPartRevisionId, sortNo, unit, quantity: i ? '3.5' : '10',
            note: '상대 비고', childBomRevisionId: i ? sub.revision.revisionId : null,
          })), { sortNo: 30, unit: 'EA', quantity: '1', childPartId: washer.id, childPartRevisionId: washer.revision.revisionId }],
        });
        await reload();
        await keep.press('Enter');
        await expect(qty).toHaveValue('2');
        await save(page, url, 200);
        expect(puts).toHaveLength(2);
        expect((await bomAt(target)).lines).toEqual([{ ...changed.lines[0], quantity: '2' }, ...changed.lines.slice(1)]);
        return;
      }
      if (mode === 'discard') {
        await page.getByTestId('bom-past-discard').press('Enter');
        await page.getByTestId('pdm-bom-discard-confirm').press('Enter');
        await expect(qty).toHaveValue('10');
      } else {
        await keep.press('Enter');
        await expect(qty).toHaveValue(input);
        if (committed) await save(page, url, 200);
      }
      await expect(copy).toHaveCount(0);
      await expect(button).toBeDisabled();
      expect(puts).toHaveLength(committed && mode !== 'discard' ? 2 : 1);
      const persisted = await bomAt(target);
      await writeFile(info.outputPath('result.json'), JSON.stringify({ server, puts, persisted }, null, 2));
      expect((await read<{ item: BomDetail }>(path)).item.lines).toEqual(persisted.lines);
      expect(persisted.lines).toEqual([{ ...server.lines[0], quantity: mode === 'discard' ? '10' : input,
        ...(mode === 'memo' ? { note: '후속 비고' } : {}) }, server.lines[1]]);
    });
  }
}
