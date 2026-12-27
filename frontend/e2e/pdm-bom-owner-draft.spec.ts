import { expect, test, type Page, type Route, type APIRequestContext } from '@playwright/test';
import type { Approval, BomDetail, Eco, Part, PdmScope } from '../src/api/types';
import { assertNoPageHorizontalOverflow, fetchDemoUsers, uniqueProjectCode } from './helpers';

async function createScope(request: APIRequestContext, prefix = 'OWN') {
  const users = await fetchDemoUsers(request);
  const response = await request.post('/api/v1/pdm/scopes', {
    headers: { 'X-Demo-User': 'pm' },
    data: { code: uniqueProjectCode(prefix), name: 'EBOM 소유권 E2E' },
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
  return { root, bolt, users, id, base, headers, read, write, path, bom, line: { ...line, lineKey: bom.lines[0].lineKey } };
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

for (const mode of ['ALL', 'MBOM', 'EBOM', 'detail'] as const) {
  test(`필터 권한 제거 시 초안과 이전 범위 주소 폐기 (${mode})`, async ({ page, request }, info) => {
    const { users, id, base, headers, write, bom } = await createScope(request);
    await createScope(request);
    const width = mode === 'ALL' || mode === 'EBOM' ? 375 : 1440;
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(lang => {
      sessionStorage.setItem('plm_studio_demo_user', 'engineer');
      localStorage.setItem('plm_studio_locale', lang);
    }, width === 375 ? 'en' : 'ko');
    await page.goto(`/pdm/bom?scope=${id}&bom=${bom.id}&bomRev=${bom.revision.revisionId}`);
    await page.getByRole('treeitem').first().press('Enter');
    await page.locator('[name="quantity"]').fill('89');
    await page.locator('[name="note"]').fill('권한 확인 메모');
    const filter = page.getByTestId('pdm-bom-usage-filter');
    const reload = page.getByTestId('pdm-bom-reload-btn');
    const copy = page.getByTestId('bom-past-draft');
    const invalid: string[] = [];
    page.on('request', r => {
      const path = new URL(r.url()).pathname;
      if (r.method() === 'PUT' || (path.includes('/boms/' + bom.id) && !path.startsWith(base + '/'))) invalid.push(path);
    });
    await write('put', '/owners/BOM/' + bom.id, { ownerId: users.pm.id }, 'pm');
    if (mode !== 'MBOM') {
      await reload.press('Enter');
      await expect(copy).toHaveValue(/권한 확인 메모/);
      await expect(page.getByTestId('bom-refreshing-banner')).toHaveCount(0);
    }
    if (mode === 'EBOM') {
      const allowed = page.waitForResponse(r => r.url().includes(base + '/boms?usage=MBOM'));
      await filter.selectOption('MBOM');
      expect((await allowed).status()).toBe(200);
      await expect(copy).toHaveValue(/권한 확인 메모/);
    }
    const removed = await request.delete(base + '/members/' + users.engineer.id, { headers: await headers('pm') });
    expect(removed.ok(), await removed.text()).toBeTruthy();
    // 소유자 확인 때 보낸 이력·트리의 늦은 200이 아닌, 멤버 제거 후 새로 보낸 GET을 대조한다.
    const denied = page.waitForRequest(r => {
      const url = new URL(r.url());
      return r.method() === 'GET' && (mode === 'detail'
        ? url.pathname === base + '/boms/' + bom.id && url.searchParams.get('revisionId') === bom.revision.revisionId
        : url.pathname === base + '/boms' && url.searchParams.get('usage') === mode);
    });
    if (mode === 'detail') await reload.press('Enter');
    else await filter.selectOption(mode);
    expect((await (await denied).response())?.status()).toBe(403);
    await expect.soft(page.getByTestId('pdm-bom-container')).toHaveCount(0, { timeout: 3000 });
    await page.screenshot({ path: info.outputPath('denied.png'), fullPage: true });
    await expect(page.getByTestId('pdm-scope-select')).not.toHaveValue(id, { timeout: 3000 });
    const fallback = await page.getByTestId('pdm-scope-select').inputValue();
    await expect(page).toHaveURL(url => url.searchParams.get('scope') === fallback && !url.searchParams.has('bom') && !url.searchParams.has('bomRev'), { timeout: 3000 });
    expect(invalid).toEqual([]);
    await expect(copy).toHaveCount(0);
    await expect(page.getByTestId('bom-save-btn')).toHaveCount(0);
    await expect(page.locator('[name="quantity"]')).toHaveCount(0);
    await assertNoPageHorizontalOverflow(page);
    await write('put', '/members/' + users.engineer.id, { role: 'EDITOR' }, 'pm');
    await page.getByTestId('pdm-scope-refresh-btn').press('Enter');
    await page.getByTestId('pdm-scope-select').selectOption(id);
    await page.getByTestId('pdm-bom-row-' + bom.id).press('Enter');
    await expect(page.getByRole('treeitem').first()).toContainText('2 EA');
    await expect(copy).toHaveCount(0);
    expect(invalid).toEqual([]);
  });
}

for (const mode of ['approve', 'reject', 'withdraw', 'owner', 'review409', 'delay2', 'delay3', 'wait2', 'wait3', 'newer2', 'leave2', 'implicit', 'fixed', 'listOwner'] as const) {
  test(`EBOM 보호 (${mode})`, async ({ page, request }, info) => {
    const implicit = mode === 'implicit' || mode === 'fixed';
    const fixed = ['fixed', 'owner', 'reject', 'delay3', 'wait3', 'listOwner'].includes(mode);
    const ecoMode = ['approve', 'reject', 'withdraw', 'owner', 'review409'].includes(mode);
    const { users, id, base, headers, read, write, path, bom, root, bolt, line } =
      await createScope(request, implicit ? '0000' : 'OWN');
    const next = await write<BomDetail>('post', path + '/revisions', { change: 'NEW_ITERATION', rootPartRevisionId: bom.rootPartRevisionId });
    const changeOwner = (ownerId: string) => write('put', '/owners/BOM/' + bom.id, { ownerId }, 'pm');
    const current = async () => (await read<{ item: BomDetail }>(path)).item;
    let eco: Eco | undefined;
    if (ecoMode) {
      await write('put', '/members/' + users.qa.id, { role: 'APPROVER' }, 'pm');
      eco = await write<Eco>('post', '/ecos', { number: uniqueProjectCode('ECO'), title: '결재 중 초안' });
      await write('put', '/ecos/' + eco.id, {
        title: eco.title, items: [root, bolt, next].map(item => ({
          entityType: item === next ? 'BOM' : 'PART', entityId: item.id, toRevisionId: item.revision.revisionId,
        })),
      });
    }
    const width = fixed ? 375 : 1440;
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(lang => {
      sessionStorage.setItem('plm_studio_demo_user', 'engineer');
      localStorage.setItem('plm_studio_locale', lang);
    }, fixed ? 'en' : 'ko');
    const revisions = page.getByTestId('pdm-bom-revision-select');
    const row = page.getByTestId('pdm-bom-row-' + bom.id);
    if (implicit) {
      await page.goto('/pdm/bom');
      await row.press('Enter');
      if (fixed) await revisions.selectOption(next.revision.revisionId);
    } else {
      await page.goto(`/pdm/bom?scope=${id}&bom=${bom.id}` + (fixed ? '&bomRev=' + next.revision.revisionId : ''));
    }
    await page.getByRole('treeitem').first().press('Enter');
    const qty = page.locator('[name="quantity"]');
    const note = page.locator('[name="note"]');
    const copy = page.getByTestId('bom-past-draft');
    const save = page.getByTestId('bom-save-btn');
    const reload = page.getByTestId('pdm-bom-reload-btn');
    const puts: unknown[] = [];
    const wrongScope: string[] = [];
    page.on('request', r => {
      if (r.method() === 'PUT') puts.push(r.postDataJSON());
      if (r.url().includes(path) && !r.url().includes(base + path)) wrongScope.push(r.url());
    });
    const stay = async () => {
      await revisions.selectOption(bom.revision.revisionId);
      await expect(page.getByTestId('unsaved-stay-btn')).toBeVisible({ timeout: 2500 });
      await page.getByTestId('unsaved-stay-btn').press('Enter');
    };
    const capture = async () => {
      await assertNoPageHorizontalOverflow(page);
      await page.screenshot({ path: info.outputPath('draft.png'), fullPage: true });
    };
    await expect(qty).toHaveValue('2');
    if (['delay2', 'delay3', 'wait2', 'wait3', 'newer2', 'leave2'].includes(mode)) {
      let hold!: (route: Route) => void;
      const pending = new Promise<Route>(resolve => { hold = resolve; });
      await page.route('**' + base + path, r => hold(r), { times: 1 });
      await qty.fill('10');
      await save.press('Enter');
      const put = await pending;
      const response = await put.fetch();
      expect(response.status()).toBe(200);
      expect((await current()).lines[0].quantity).toBe('10');
      const value = mode.endsWith('3') ? '3' : '2';
      await qty.fill(value);
      if (mode === 'newer2') {
        await write('put', path, {
          rootPartRevisionId: next.rootPartRevisionId,
          lines: [{ ...line, lineKey: next.lines[0].lineKey, quantity: '10', note: '다른 창에서 입력' }],
        });
      }
      if (!mode.startsWith('wait')) {
        const get = page.waitForResponse(r => r.request().method() === 'GET' && r.url().includes(base + path + '/tree'));
        await reload.press('Enter');
        await get;
      }
      await capture();
      await expect.soft(qty).toHaveValue(value, { timeout: 1500 });
      if (mode === 'leave2') {
        await revisions.selectOption(bom.revision.revisionId);
        await page.getByTestId('unsaved-leave-btn').press('Enter');
        await expect(revisions).toHaveValue(bom.revision.revisionId);
        await expect(page.getByTestId('bom-readonly-banner')).toBeVisible();
        await page.goBack();
        await expect(revisions).toHaveValue('latest');
        await expect(page.getByRole('treeitem').first()).toContainText('10 EA');
        await put.fulfill({ response });
        await expect(save).toBeDisabled();
        await expect(copy).toHaveCount(0);
        expect(puts).toHaveLength(1);
        return;
      }
      await stay();
      await put.fulfill({ response });
      if (mode === 'newer2') {
        await page.getByTestId('bom-conflict-rebase-btn').press('Enter');
        await expect(note).toHaveValue('다른 창에서 입력');
      }
      await expect(save).toBeEnabled();
      await expect(qty).toHaveValue(value);
      expect(puts).toHaveLength(1);
      expect((await current()).lines[0].quantity).toBe('10');
      return;
    }
    await qty.fill('88');
    await note.fill('보호할 비고');
    if (eco) {
      if (mode === 'owner') {
        await changeOwner(users.pm.id);
        await reload.press('Enter');
        await expect(copy).toHaveValue(/보호할 비고/);
      }
      const submitted = await write<Eco>('post', '/ecos/' + eco.id + '/submit', { approverIds: [users.qa.id] });
      if (mode === 'owner') await changeOwner(users.engineer.id);
      if (mode === 'review409') {
        let hold!: (route: Route) => void;
        const pending = new Promise<Route>(resolve => { hold = resolve; });
        await page.route('**' + base + path, route => hold(route), { times: 1 });
        await save.press('Enter');
        const put = await pending;
        const response = await put.fetch();
        expect(response.status()).toBe(409);
        await revisions.selectOption(bom.revision.revisionId);
        await expect(page.getByTestId('unsaved-stay-btn')).toBeVisible();
        await put.fulfill({ response });
        await expect(page.getByTestId('unsaved-stay-btn')).toHaveCount(0);
        await expect(revisions).toHaveValue('latest');
      } else {
        await reload.press('Enter');
      }
      await expect(save).toHaveCount(0);
      await expect(page.getByTestId('bom-readonly-banner')).toContainText('결재 대기');
      await capture();
      await stay();
      await expect.soft(copy).toHaveValue(/보호할 비고/, { timeout: 2000 });
      const approvalPath = '/api/v1/approvals/' + submitted.lastApprovalId;
      const login = mode === 'withdraw' ? 'engineer' : 'qa';
      const approval = await (await request.get(approvalPath, { headers: { 'X-Demo-User': login } })).json() as Approval;
      const decision = await request.post(approvalPath + '/' + (mode === 'owner' || mode === 'review409' ? 'approve' : mode), {
        headers: { 'X-Demo-User': login, 'If-Match': '"' + approval.projectVersion + '"' }, data: { comment: '확인' },
      });
      expect(decision.ok(), await decision.text()).toBeTruthy();
      await reload.press('Enter');
      if (mode === 'reject' || mode === 'withdraw') {
        await page.getByTestId('bom-conflict-rebase-btn').press('Enter');
        await expect(qty).toHaveValue('88');
        await expect(note).toHaveValue('보호할 비고');
        await stay();
      } else {
        await expect(page.getByTestId('bom-readonly-banner')).toContainText('발행');
        await stay();
        await expect(copy).toHaveValue(/"quantity": "88"/);
        await page.getByTestId('bom-past-discard').press('Enter');
        await page.getByTestId('pdm-bom-discard-confirm').press('Enter');
        await expect(copy).toHaveCount(0);
        await expect(save).toHaveCount(0);
      }
    } else {
      await changeOwner(users.pm.id);
      if (implicit) {
        await reload.press('Enter');
        await expect(copy).toHaveValue(/보호할 비고/);
        const removed = await request.delete(base + '/members/' + users.engineer.id, { headers: await headers('pm') });
        expect(removed.ok(), await removed.text()).toBeTruthy();
        await page.getByTestId('pdm-scope-refresh-btn').press('Enter');
        await expect(page.getByTestId('pdm-scope-select')).not.toHaveValue(id);
        await capture();
        expect(wrongScope).toEqual([]);
        await expect(page).toHaveURL(url => !url.searchParams.has('bom') && !url.searchParams.has('bomRev'));
      } else {
        const filter = page.getByTestId('pdm-bom-usage-filter');
        await filter.selectOption('MBOM');
        await expect(row).toHaveCount(0);
        await expect(save).toBeEnabled();
        await filter.selectOption('ALL');
        await expect(row).toContainText(users.pm.displayName);
        await capture();
        await expect(save).toHaveCount(0, { timeout: 2500 });
        await expect(copy).toHaveValue(/보호할 비고/);
        await stay();
      }
    }
    expect(puts).toHaveLength(mode === 'review409' ? 1 : 0);
  });
}

for (const [mode, fixed, action] of [
  ['admin', false, 'restore'], ['admin', true, 'leave'],
  ['adminPut', false, 'discard'], ['adminPut', true, 'restore'],
  ['adminViewer', false, 'discard'], ['regularViewer', true, 'discard'],
  ['regular', false, 'removed'], ['admin', false, 'user'], ['admin', true, 'scope'],
] as const) {
  test(`EBOM 멤버 자격 변경 (${mode}, ${fixed ? 'fixed' : 'latest'}, ${action})`, async ({ page, context, request }, info) => {
    const { users, id, base, headers, write, path, bom } = await createScope(request);
    const target = await write<BomDetail>('post', path + '/revisions', {
      change: 'NEW_ITERATION', rootPartRevisionId: bom.rootPartRevisionId,
    });
    const login = mode.startsWith('admin') ? 'admin' : 'engineer';
    const member = '/members/' + users[login].id;
    const editor = () => write('put', member, { role: 'EDITOR' }, 'pm');
    const assign = () => write('put', '/owners/BOM/' + bom.id, { ownerId: users[login].id }, 'pm');
    if (login === 'admin') {
      await editor();
      await assign();
    }
    const otherScope = action === 'scope' ? await createScope(request) : null;
    const pm = await context.newPage();
    const lang = mode === 'adminPut' || mode === 'adminViewer' ? 'en' : 'ko';
    const revision = fixed ? target.revision.revisionId : 'latest';
    for (const [tab, account] of [[page, login], [pm, 'pm']] as const) {
      await tab.setViewportSize({ width: fixed ? 375 : 1440, height: 900 });
      await tab.addInitScript(({ account, lang }) => {
        sessionStorage.setItem('plm_studio_demo_user', account);
        localStorage.setItem('plm_studio_locale', lang);
      }, { account, lang });
      await tab.goto(`/pdm/bom?scope=${id}&bom=${bom.id}` + (fixed ? '&bomRev=' + revision : ''));
      await tab.getByRole('treeitem').first().press('Enter');
    }
    const qty = page.locator('[name="quantity"]');
    const note = page.locator('[name="note"]');
    const save = page.getByTestId('bom-save-btn');
    const copy = page.getByTestId('bom-past-draft');
    const revisions = page.getByTestId('pdm-bom-revision-select');
    const reload = page.getByTestId('pdm-bom-reload-btn');
    const stay = page.getByTestId('unsaved-stay-btn');
    const writes: string[] = [];
    page.on('request', r => { if (r.method() === 'PUT') writes.push(new URL(r.url()).pathname); });
    const refreshScope = async () => {
      const response = page.waitForResponse(r => new URL(r.url()).pathname === '/api/v1/pdm/scopes');
      await page.getByTestId('pdm-scope-refresh-btn').press('Enter');
      const scopes = (await (await response).json()).items as PdmScope[];
      return scopes.find(item => item.id === id);
    };
    const server = async () => {
      const res = await request.get(base + path + (fixed ? '?revisionId=' + revision : ''), {
        headers: { 'X-Demo-User': login },
      });
      expect(res.status()).toBe(200);
      return (await res.json()).item as BomDetail;
    };
    await qty.fill('88');
    await note.fill('보호할 초안');
    await transfer(pm, users.pm.id);
    if (mode === 'adminPut') {
      const denied = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().endsWith(base + path));
      await save.press('Enter');
      expect((await denied).status()).toBe(403);
    } else await reload.press('Enter');
    await expect(copy).toHaveValue(/보호할 초안/);
    await revisions.selectOption(bom.revision.revisionId);
    await stay.press('Enter');
    await expect(revisions).toHaveValue(revision);
    const viewer = mode.endsWith('Viewer');
    if (viewer) await write('put', member, { role: 'VIEWER' }, 'pm');
    else {
      const removed = await request.delete(base + member, { headers: await headers('pm') });
      expect(removed.ok(), await removed.text()).toBeTruthy();
    }
    const scope = await refreshScope();
    if (action === 'removed') {
      expect(scope).toBeUndefined();
      await expect(page.getByTestId('pdm-bom-container')).toHaveCount(0);
      await expect(copy).toHaveCount(0);
      expect(writes).toEqual([]);
      return;
    }
    expect(scope?.myRole).toBe(viewer ? 'VIEWER' : null);
    if (!viewer) await expect(page.getByTestId('pdm-scope-summary')).toContainText('ADMIN');
    const detail = page.waitForResponse(r => new URL(r.url()).pathname === base + path && r.request().method() === 'GET');
    await reload.press('Enter');
    expect((await detail).status()).toBe(200);
    await expect(page.getByTestId('bom-refreshing-banner')).toHaveCount(0);
    expect((await server()).lines[0]).toMatchObject({ quantity: '2', note: null });
    await expect(save).toHaveCount(0);
    await expect(qty).toHaveCount(0);
    await assertNoPageHorizontalOverflow(page);
    await page.screenshot({ path: info.outputPath('readonly.png'), fullPage: true });
    await expect.soft(copy).toHaveValue(/보호할 초안/, { timeout: 1500 });
    await revisions.selectOption(bom.revision.revisionId);
    await expect(stay).toBeVisible({ timeout: 2000 });
    await stay.press('Enter');
    await expect(revisions).toHaveValue(revision);
    await copy.focus();
    await expect(copy).toHaveValue(/"quantity": "88"/);
    expect(await copy.evaluate((el: HTMLTextAreaElement) => el.selectionEnd - el.selectionStart)).toBe((await copy.inputValue()).length);
    const expected = mode === 'adminPut' ? [base + path] : [];
    expect(writes).toEqual(expected);
    if (action === 'restore') {
      await editor();
      await assign();
      expect((await refreshScope())?.myRole).toBe('EDITOR');
      await reload.press('Enter');
      await page.getByTestId('bom-conflict-rebase-btn').press('Enter');
      await expect(qty).toBeFocused();
      await expect(qty).toHaveValue('88');
      await expect(note).toHaveValue('보호할 초안');
      expect(writes).toEqual(expected);
      const success = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().endsWith(base + path));
      await save.press('Enter');
      expect((await success).status()).toBe(200);
      expect((await server()).lines[0]).toMatchObject({ quantity: '88', note: '보호할 초안' });
      expected.push(base + path);
    } else if (action === 'discard') {
      await page.getByTestId('bom-past-discard').press('Enter');
      await page.getByTestId('pdm-bom-discard-confirm').press('Enter');
      await expect(revisions).toBeFocused();
      await expect(save).toHaveCount(0);
    } else {
      const picker = action === 'leave' ? revisions : page.getByTestId(otherScope ? 'pdm-scope-select' : 'demo-user-select');
      const next = action === 'leave' ? bom.revision.revisionId : otherScope?.id ?? 'pm';
      await picker.selectOption(next);
      await page.getByTestId('unsaved-leave-btn').press('Enter');
      await expect(picker).toHaveValue(next);
      if (action !== 'leave') await expect(page.getByTestId('pdm-bom-container')).toHaveCount(0);
      else {
        await revisions.selectOption(revision);
        await expect(page.getByRole('treeitem').first()).toContainText('2 EA');
      }
    }
    await expect(copy).toHaveCount(0);
    expect(writes).toEqual(expected);
  });
}
