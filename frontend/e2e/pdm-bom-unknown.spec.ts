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

for (const [mode, fixed, width, lang] of [
  ['memo', false, 1440, 'ko'], ['memo', true, 375, 'en'],
  ['qty', false, 1440, 'en'], ['qty', true, 375, 'ko'],
  ['three', false, 375, 'ko'], ['three', true, 1440, 'en'],
  ['memoOk', true, 375, 'ko'], ['qtyOk', false, 1440, 'en'], ['other', false, 1440, 'ko'],
] as const) {
  test(`EBOM 복원값 비교 (${mode}, ${fixed ? 'fixed' : 'latest'})`, async ({ page, context, request }, info) => {
    const { id, base, path, bom, write, bomAt, read, washer } = await seed(request);
    const target = await write<BomDetail>('post', path + '/revisions', {
      change: 'NEW_ITERATION', rootPartRevisionId: bom.rootPartRevisionId,
    });
    const nut = target.lines[1];
    const sub = await write<BomDetail>('post', '/boms/' + nut.childBomId + '/revisions', {
      change: 'NEW_ITERATION', rootPartRevisionId: nut.childPartRevisionId,
    }, 'pm');
    const url = base + path;
    const open = async (tab: Page) => {
      await tab.setViewportSize({ width, height: 900 });
      await tab.addInitScript(locale => {
        sessionStorage.setItem('plm_studio_demo_user', 'engineer');
        localStorage.setItem('plm_studio_locale', locale);
      }, lang);
      await tab.goto(`/pdm/bom?scope=${id}&bom=${bom.id}` + (fixed ? '&bomRev=' + target.revision.revisionId : ''));
      await select(tab, '볼트');
    };
    const note = (tab: Page) => tab.locator('[name="note"]');
    const other = await context.newPage();
    await open(other);
    await note(other).fill('검증 완료');
    await save(other, url, 200);
    await open(page);
    await expect(note(page)).toHaveValue('검증 완료');
    await quantity(page).fill('10');
    await note(page).fill('임시');
    const puts: unknown[] = [];
    page.on('request', r => {
      if (r.method() === 'PUT') puts.push({ version: r.headers()['if-match'], body: r.postDataJSON() });
    });
    let hold!: (route: Route) => void;
    const pending = new Promise<Route>(resolve => { hold = resolve; });
    await page.route('**' + url, route => hold(route), { times: 1 });
    const button = page.getByTestId('bom-save-btn');
    await button.press('Enter');
    const put = await pending;
    const response = await put.fetch();
    expect(response.status()).toBe(200);
    const memo = mode.startsWith('memo');
    const ok = mode.endsWith('Ok');
    if (memo) await quantity(page).fill('2');
    else {
      if (mode === 'three') await quantity(page).fill('3');
      await note(page).fill('추가 입력');
    }
    await open(other);
    await expect(quantity(other)).toHaveValue('10');
    await expect(note(other)).toHaveValue('임시');
    if (memo) await note(other).fill('검증 완료');
    else await quantity(other).fill(mode === 'other' ? '5' : '2');
    await select(other, '너트');
    await quantity(other).fill('3.5');
    await note(other).fill('너트 비고');
    await other.getByTestId('bom-replace-component-btn').press('Enter');
    await other.getByTestId('pdm-bom-picker-child-bom-revision').selectOption(sub.revision.revisionId);
    await expect(other.getByTestId('pdm-bom-picker-submit')).toBeEnabled();
    await other.getByTestId('pdm-bom-picker-submit').press('Enter');
    await other.getByTestId('bom-add-line-btn').press('Enter');
    await other.getByTestId('pdm-bom-picker-part').selectOption(washer.id);
    await expect(other.getByTestId('pdm-bom-picker-revision')).toHaveValue(washer.revision.revisionId);
    await other.getByTestId('pdm-bom-picker-submit').press('Enter');
    const { scopeVersion } = await (await save(other, url, 200)).json();
    const server = await bomAt(target);
    expect(server.lines).toMatchObject([{ quantity: memo ? '10' : mode === 'other' ? '5' : '2', note: memo ? '검증 완료' : '임시' },
      { quantity: '3.5', note: '너트 비고', childBomRevisionId: sub.revision.revisionId }, { childPartId: washer.id }]);
    if (!fixed) {
      await page.getByTestId('pdm-bom-reload-btn').press('Enter');
      await expect(page.getByTestId('bom-base-version')).toContainText('v' + scopeVersion);
    }
    if (ok) await put.fulfill({ response });
    else if (fixed) await put.fulfill({ status: 504, body: '' });
    else await put.abort('connectionreset');
    const keep = page.getByTestId('bom-conflict-rebase-btn');
    await expect(keep).toBeEnabled();
    await expect(button).toBeDisabled();
    await assertNoPageHorizontalOverflow(page);
    await page.screenshot({ path: info.outputPath('compare.png'), fullPage: true });
    const quantityAfter = memo || mode === 'qtyOk' ? '2' : mode === 'three' ? '3' : '10';
    const noteAfter = memo ? ok ? '검증 완료' : '임시' : '추가 입력';
    const overlaps = page.getByTestId('bom-overlaps');
    if (!ok) {
      for (const [before, after] of [[server.lines[0].quantity, quantityAfter], [server.lines[0].note, noteAfter]]) {
        if (before !== after) await expect.soft(overlaps).toContainText(`“${before}” → ${lang === 'en' ? 'Mine' : '내 값'} “${after}”`, { timeout: 1200 });
      }
    } else await expect(overlaps).toHaveCount(0);
    await keep.press('Enter');
    expect(puts).toHaveLength(1);
    const result = await save(page, url, 200);
    expect(result.request().headers()['if-match']).toBe('"' + scopeVersion + '"');
    const persisted = await bomAt(target);
    await writeFile(info.outputPath('lines.json'), JSON.stringify({ server, puts, persisted }, null, 2));
    expect((await read<{ item: BomDetail }>(path)).item.lines).toEqual(persisted.lines);
    expect(persisted.lines).toEqual([{ ...server.lines[0], quantity: quantityAfter, note: noteAfter }, ...server.lines.slice(1)]);
  });
}

for (const mode of ['409', 'lost', 'conflict', 'general', 'moved'] as const) {
  test(`EBOM 재조회 초점 (${mode})`, async ({ page, request }) => {
    const { id, base, path, bom, write } = await seed(request);
    const target = await write<BomDetail>('post', path + '/revisions', {
      change: 'NEW_ITERATION', rootPartRevisionId: bom.rootPartRevisionId,
    });
    const lost = mode === 'lost' || mode === 'general';
    await page.setViewportSize({ width: mode === 'lost' || mode === 'conflict' ? 375 : 1440, height: 900 });
    await page.addInitScript(lang => {
      sessionStorage.setItem('plm_studio_demo_user', 'engineer');
      localStorage.setItem('plm_studio_locale', lang);
    }, mode === '409' ? 'ko' : 'en');
    await page.goto(`/pdm/bom?scope=${id}&bom=${bom.id}` + (mode === 'lost' ? '&bomRev=' + target.revision.revisionId : ''));
    await select(page, '볼트');
    await quantity(page).fill('10');
    if (!lost) await write('post', '/parts', { number: uniqueProjectCode('V'), name: '추가', unit: 'EA' });
    let puts = 0;
    let fail = true;
    await page.route('**' + base + path + '*', async route => {
      if (route.request().method() === 'PUT') {
        puts++;
        const response = await route.fetch();
        expect(response.status()).toBe(lost ? 200 : 409);
        if (lost) await route.abort('connectionreset');
        else await route.fulfill({ response });
      } else if (fail && new URL(route.request().url()).pathname === base + path) {
        fail = false;
        await route.fulfill({ status: 503, body: '' });
      } else await route.continue();
    });
    await page.getByTestId('bom-save-btn').press('Enter');
    await expect(page.getByTestId('bom-refresh-retry-btn')).toBeVisible();
    const retry = page.getByTestId(mode === 'general' ? 'pdm-bom-reload-btn' :
      mode === 'conflict' ? 'bom-conflict-reload-btn' : 'bom-refresh-retry-btn');
    const filter = page.getByTestId('pdm-bom-filter-input');
    if (mode === 'moved') {
      let release!: (route: Route) => void;
      const held = new Promise<Route>(resolve => { release = resolve; });
      await page.route('**' + base + path, route => release(route), { times: 1 });
      await retry.press('Enter');
      const get = await held;
      await filter.focus();
      await get.continue();
    } else await retry.press('Enter');
    const keep = page.getByTestId('bom-conflict-rebase-btn');
    await expect(keep).toBeEnabled();
    await expect(mode === 'moved' ? filter : mode === 'general' ? retry : keep).toBeFocused({ timeout: 1500 });
    expect(puts).toBe(1);
  });
}
