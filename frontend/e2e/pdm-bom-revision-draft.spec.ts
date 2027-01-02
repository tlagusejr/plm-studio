import { expect, test, type Route, type APIRequestContext } from '@playwright/test';
import type { Audit, Approval, BomDetail, Eco, Part, PdmScope } from '../src/api/types';
import { fetchDemoUsers, uniqueProjectCode } from './helpers';

async function createScope(request: APIRequestContext) {
  const users = await fetchDemoUsers(request);
  const response = await request.post('/api/v1/pdm/scopes', {
    headers: { 'X-Demo-User': 'pm' },
    data: { code: uniqueProjectCode('ROOT'), name: '루트 품목 개정 E2E' },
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
  await write('put', `/members/${users.qa.id}`, { role: 'APPROVER' }, 'pm');
  const part = (name: string, login = 'engineer') =>
    write<Part>('post', '/parts', { number: uniqueProjectCode('P'), name, unit: 'EA' }, login);
  const bomAt = async (bom: BomDetail) =>
    (await read<{ item: BomDetail }>(`/boms/${bom.id}?revisionId=${bom.revision.revisionId}`)).item;
  return { id, base, write, part, bomAt, headers, approver: users.qa.id };
}

const item = (entityType: 'PART' | 'BOM', target: Part | BomDetail, from?: Part | BomDetail) => ({
  entityType, entityId: target.id, fromRevisionId: from?.revision.revisionId ?? null, toRevisionId: target.revision.revisionId,
});

for (const mode of ['latest', 'fixed', 'return', 'stale', 'away', 'user'] as const) {
  test(`BOM 개정 중 수량 편집과 서버 루트 보존 (${mode})`, async ({ page, request }, info) => {
    const { id, base, write, part, bomAt, approver } = await createScope(request);
    const other = mode === 'return' || mode === 'away' ? await createScope(request) : null;
    const root = await part('조립품');
    const leaf = await part('볼트');
    const a1 = root.revision.revisionId;
    const empty = await write<BomDetail>('post', '/boms', { rootPartId: root.id, rootPartRevisionId: a1 });
    const path = '/boms/' + empty.id;
    const bom = await write<BomDetail>('put', path, {
      rootPartRevisionId: a1,
      lines: [{ sortNo: 1, childPartId: leaf.id, childPartRevisionId: leaf.revision.revisionId, quantity: '3', unit: 'EA' }],
    });
    const next = await write<Part>('post', '/parts/' + root.id + '/revisions', { change: 'NEW_ITERATION' });
    const a2 = next.revision.revisionId;
    const fixed = bom.revision.revisionId;
    const narrow = mode === 'return' || mode === 'fixed';
    await page.setViewportSize({ width: narrow ? 375 : 1440, height: narrow ? 667 : 900 });
    const language = mode === 'return' || mode === 'stale' ? 'en' : 'ko';
    await page.addInitScript((lang) => {
      sessionStorage.setItem('plm_studio_demo_user', 'engineer');
      localStorage.setItem('plm_studio_locale', lang);
    }, language);
    await page.goto(`/pdm/bom?scope=${id}&bom=${bom.id}` + (mode === 'fixed' || mode === 'stale' ? '' : '&bomRev=' + fixed));
    const select = page.getByTestId('pdm-bom-revision-select');
    const scope = page.getByTestId('pdm-scope-select');
    const row = page.getByTestId('pdm-bom-row-' + bom.id);
    const save = page.getByTestId('bom-save-btn');
    const qty = page.locator('input[name="quantity"]');
    const amount = mode === 'return' ? '26' : '17';
    const edit = async () => {
      await page.getByTestId('bom-tree').getByText('볼트', { exact: true }).first().click();
      await qty.fill(amount);
      await expect(qty).toHaveValue(amount);
      await expect(page.getByTestId('pdm-bom-edit-hint')).toContainText('기준 v7');
    };
    const put = async () => {
      const pending = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().endsWith(base + path));
      await save.click();
      return pending;
    };
    if (mode === 'stale') {
      await edit();
      const { lineKey, sortNo, childPartId, childPartRevisionId, quantity, unit } = bom.lines[0];
      await write('put', path, { rootPartRevisionId: a2, lines: [{ lineKey, sortNo, childPartId, childPartRevisionId, quantity, unit }] });
      expect((await put()).status()).toBe(409);
    } else {
      let hold!: (route: Route) => void;
      const pending = new Promise<Route>(resolve => { hold = resolve; });
      await page.route('**' + base + path + '/revisions', route => route.request().method() === 'POST' ? hold(route) : route.continue());
      await page.getByTestId('pdm-bom-new-iteration-btn').press('Enter');
      await page.getByTestId('pdm-bom-revision-modal').getByRole('combobox').selectOption(a2);
      await page.getByTestId('pdm-bom-revision-confirm').press('Enter');
      const post = await pending;
      expect(post.request().headers()['if-match']).toBe('"7"');
      expect(post.request().postDataJSON().rootPartRevisionId).toBe(a2);
      await page.keyboard.press('Escape');
      if (other) {
        await scope.selectOption(other.id);
        await expect(select).toHaveCount(0);
        if (mode === 'return') {
          await scope.selectOption(id);
          await row.click();
        }
      } else if (mode === 'user') {
        // 사용자 전환은 이전 세션의 fetch를 취소한다. 서버 커밋 후 브라우저로 가는 응답만 보류한다.
        const response = await post.fetch();
        expect(response.status()).toBe(201);
        const cancelled = page.waitForEvent('requestfailed', r => r === post.request());
        await page.getByTestId('demo-user-select').selectOption('pm');
        await cancelled;
        await post.fulfill({ response });
        await expect(select).toHaveCount(0);
        await expect(page.getByTestId('demo-user-select')).toHaveValue('pm');
        await expect(page.getByTestId('bom-conflict-rebase-btn')).toHaveCount(0);
        return;
      } else {
        await select.selectOption(mode === 'fixed' ? fixed : 'latest');
      }
      if (mode !== 'away') await edit();
      const reads: string[] = [];
      page.on('request', r => {
        if (r.method() === 'GET') reads.push(new URL(r.url()).pathname);
      });
      const created = page.waitForResponse(r => r.request() === post.request());
      await post.continue();
      const res = await created;
      expect(res.status()).toBe(201);
      expect(await res.json()).toMatchObject({ scopeVersion: 8, result: { rootPartRevisionId: a2 } });
      if (mode === 'away') {
        await expect(select).toHaveCount(0);
        await expect(page.getByTestId('bom-conflict-rebase-btn')).toHaveCount(0);
        if (other) await expect(scope).toHaveValue(other.id);
        return;
      }
      await expect(row).toContainText('A.2');
      await expect(select.locator('option[value="latest"]')).toHaveText(language === 'en' ? 'Latest (A.2)' : '최신 (A.2)');
      for (const url of [base + '/boms', base + path, base + path + '/revisions']) {
        expect(reads.filter(read => read === url)).toHaveLength(1);
      }
      if (mode === 'fixed') {
        await expect(select).toHaveValue(fixed);
        await expect(save).toHaveCount(0);
        await expect(page.getByTestId('bom-detail-readonly')).toContainText('3');
        const copy = page.getByTestId('bom-past-draft');
        await expect(copy).toHaveValue(/17/);
        await page.screenshot({ path: info.outputPath('past.png'), fullPage: true });
        await select.selectOption('latest');
        await page.getByTestId('unsaved-stay-btn').click();
        await expect(copy).toHaveValue(/17/);
        await page.getByTestId('bom-past-discard').click();
        await page.getByTestId('pdm-bom-discard-confirm').click();
        await expect(copy).toHaveCount(0);
        return;
      }
    }
    await expect(page.getByTestId('pdm-bom-root-part-link')).toHaveAttribute('href', new RegExp('revision=' + a2 + '$'));
    const keep = page.getByTestId('bom-conflict-rebase-btn');
    await expect(keep).toBeEnabled();
    await expect(qty).toHaveValue(amount);
    await expect(page.getByTestId('pdm-bom-edit-hint')).toContainText('기준 v7');
    await keep.click();
    await expect(page.getByTestId('pdm-bom-edit-hint')).toContainText('기준 v8');
    const saved = await put();
    expect(saved.status()).toBe(200);
    expect(saved.request().headers()['if-match']).toBe('"8"');
    expect(saved.request().postDataJSON()).toMatchObject({ rootPartRevisionId: a2, lines: [{ quantity: amount, lineKey: bom.lines[0].lineKey }] });
    const payload = await saved.json();
    expect(payload.scopeVersion).toBe(9);
    const result: BomDetail = payload.result;
    expect(result.rootPartRevisionId).toBe(a2);
    expect(result.lines[0].lineKey).toBe(bom.lines[0].lineKey);
    expect((await bomAt(result)).rootPartRevisionId).toBe(a2);
    expect(Number((await bomAt(result)).lines[0].quantity)).toBe(Number(amount));
    await expect(page.getByTestId('pdm-bom-edit-hint')).toContainText('기준 v9');
    const read = async (url: string) => {
      const res = await request.get(base + url, { headers: { 'X-Demo-User': 'pm' } });
      expect(res.ok()).toBe(true);
      const data = await res.json();
      expect(data.scopeVersion).toBe(9);
      return data;
    };
    const revisionId = result.revision.revisionId;
    expect((await read('/boms')).items).toContainEqual(expect.objectContaining({
      id: bom.id, rootPartRevisionId: a2, revision: expect.objectContaining({ revisionId }),
    }));
    expect((await read(path + '/revisions')).items[0].revisionId).toBe(revisionId);
    expect((await read(path)).item).toMatchObject({ rootPartRevisionId: a2, latestRevisionId: revisionId });
    if (mode === 'stale') return;
    expect(await bomAt(bom)).toMatchObject({ rootPartRevisionId: a1, lines: bom.lines });
    const audit = await request.get(base + '/audit', { headers: { 'X-Demo-User': 'pm' } });
    const entries: Audit[] = (await audit.json()).items;
    expect(entries.some(e => e.action === 'BOM_UPDATED' && e.afterState?.includes('quantity=' + amount) && !e.afterState.includes('rootPartRevision'))).toBe(true);
    const eco = await write<Eco>('post', '/ecos', { number: uniqueProjectCode('ECO'), title: '수량 변경 발행' });
    await write('put', '/ecos/' + eco.id, { title: eco.title, items: [item('PART', next), item('PART', leaf), item('BOM', result)] });
    const submitted = await write<Eco>('post', '/ecos/' + eco.id + '/submit', { approverIds: [approver] });
    const approvalPath = '/api/v1/approvals/' + submitted.lastApprovalId;
    const qa = { 'X-Demo-User': 'qa' };
    const approval: Approval = await (await request.get(approvalPath, { headers: qa })).json();
    expect((await request.post(approvalPath + '/approve', { headers: { ...qa, 'If-Match': `"${approval.projectVersion}"` }, data: {} })).ok()).toBe(true);
    expect(await bomAt(result)).toMatchObject({ rootPartRevisionId: a2, revision: { state: 'RELEASED' } });
  });
}
