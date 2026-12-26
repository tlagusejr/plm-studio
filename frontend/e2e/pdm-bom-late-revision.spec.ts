import { expect, test, type Route } from '@playwright/test';
import type { BomDetail, Part, PdmScope } from '../src/api/types';
import { assertNoPageHorizontalOverflow, fetchDemoUsers, uniqueProjectCode } from './helpers';

for (const locale of ['ko', 'en']) {
  for (const width of [1440, 375]) {
    const toLatest = width === 1440;
    test(`BOM 새 반복 지연 성공 후 ${toLatest ? '최신' : '고정'} 개정을 유지하고 다시 읽는다 (${locale}, ${width}px)`, async ({ page, request }, info) => {
      const users = await fetchDemoUsers(request);
      const pm = { 'X-Demo-User': 'pm' };
      const scope = await request.post('/api/v1/pdm/scopes', {
        headers: pm, data: { code: uniqueProjectCode('LATE'), name: 'BOM 지연 확인' },
      });
      expect(scope.status()).toBe(201);
      const { id } = (await scope.json()) as PdmScope;
      const base = `/api/v1/pdm/scopes/${id}`;
      const version = async () => ((await (await request.get(base, { headers: pm })).json()) as PdmScope).scopeVersion;
      const write = async <T>(path: string, data: object, member = false): Promise<T> => {
        const res = await request.fetch(base + path, {
          method: member ? 'PUT' : 'POST', data,
          headers: { 'X-Demo-User': member ? 'pm' : 'engineer', 'If-Match': `"${await version()}"` },
        });
        expect(res.ok(), await res.text()).toBeTruthy();
        return (await res.json()).result;
      };
      await write(`/members/${users.engineer.id}`, { role: 'EDITOR' }, true);
      await write(`/members/${users.qa.id}`, { role: 'APPROVER' }, true);
      const root = await write<Part>('/parts', { number: uniqueProjectCode('P'), name: '조립품', unit: 'EA' });
      const bom = await write<BomDetail>('/boms', { rootPartId: root.id, rootPartRevisionId: root.revision.revisionId });
      const next = await write<Part>(`/parts/${root.id}/revisions`, { change: 'NEW_ITERATION' });
      const before = await version();
      expect(before).toBe(5);
      const fixed = bom.revision.revisionId;
      const detail = `${base}/boms/${bom.id}`;
      const history = detail + '/revisions';
      await page.setViewportSize({ width, height: width === 375 ? 667 : 900 });
      await page.addInitScript((lang) => {
        sessionStorage.setItem('plm_studio_demo_user', 'engineer');
        localStorage.setItem('plm_studio_locale', lang);
      }, locale);
      await page.goto(`/pdm/bom?scope=${id}&bom=${bom.id}${toLatest ? '&bomRev=' + fixed : ''}`);
      const select = page.getByTestId('pdm-bom-revision-select');
      await expect(select).toHaveValue(toLatest ? fixed : 'latest');
      await page.getByTestId('pdm-bom-new-iteration-btn').press('Enter');
      const modal = page.getByTestId('pdm-bom-revision-modal');
      await expect(modal).toContainText('최신 A.2');
      await expect(modal).toContainText('발행된 루트 개정을 선택하거나 최신 작성 중 개정');
      await assertNoPageHorizontalOverflow(page);
      await page.screenshot({ path: info.outputPath('picker.png') });
      await modal.getByRole('combobox').selectOption(next.revision.revisionId);
      // POST를 서버에 전달하기 전에 멈춰 전환한 화면이 이전 버전을 먼저 읽게 한다.
      let hold!: (route: Route) => void;
      const pending = new Promise<Route>((resolve) => { hold = resolve; });
      await page.route('**' + history, (route) => route.request().method() === 'POST' ? hold(route) : route.continue());
      await modal.getByTestId('pdm-bom-revision-confirm').press('Enter');
      const post = await pending;
      expect(post.request().headers()['if-match']).toBe(`"${before}"`);
      expect(post.request().postDataJSON().rootPartRevisionId).toBe(next.revision.revisionId);
      await page.keyboard.press('Escape');
      await expect(modal).toBeHidden();
      const changed = page.waitForResponse((r) => new URL(r.url()).pathname === detail &&
        new URL(r.url()).searchParams.get('revisionId') === (toLatest ? null : fixed));
      await select.selectOption(toLatest ? 'latest' : fixed);
      expect((await (await changed).json()).scopeVersion).toBe(before);
      await expect(select).toHaveValue(toLatest ? 'latest' : fixed);
      const reads = new Set<string>();
      page.on('response', (res) => {
        if (res.request().method() === 'GET' && res.ok()) reads.add(new URL(res.url()).pathname);
      });
      const created = page.waitForResponse((r) => r.request() === post.request());
      await post.continue();
      const response = await created;
      expect(response.status()).toBe(201);
      const { result, scopeVersion } = await response.json();
      expect(scopeVersion).toBe(before + 1);
      await expect.poll(() => [...reads]).toEqual(expect.arrayContaining([base + '/boms', detail, history]));
      await expect(select.locator(`option[value="${result.revision.revisionId}"]`)).toContainText('A.2');
      await expect(select).toHaveValue(toLatest ? 'latest' : fixed);
      const expectedRoot = toLatest ? next : root;
      await expect(page.getByTestId('pdm-bom-root-part-link')).toHaveAttribute('href', new RegExp(`revision=${expectedRoot.revision.revisionId}$`));
      await expect(modal).toBeHidden();
    });
  }
}
