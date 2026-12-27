import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import type { NumberingRule } from '../src/api/numbering';
import { assertNoPageHorizontalOverflow, attachRuntimeErrorTracker, fetchDemoUsers, uniqueProjectCode } from './helpers';

const as = (login: string) => ({ 'X-Demo-User': login });

/** 테스트마다 새 범위와 범위별 규칙만 쓴다. 전역 규칙은 다른 테스트의 범위에 영향을 주므로 켜지 않는다. */
async function newScope(request: APIRequestContext) {
  const code = uniqueProjectCode('NUM');
  const created = await request.post('/api/v1/pdm/scopes', { headers: as('pm'), data: { code, name: `채번 ${code}` } });
  expect(created.status(), await created.text()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  const readVersion = async (): Promise<number> => (await (await request.get(`/api/v1/pdm/scopes/${id}`, { headers: as('pm') })).json()).scopeVersion;
  const send = async (method: 'post' | 'put', url: string, login: string, data: unknown) => {
    const res = await request[method](url, { headers: { ...as(login), 'If-Match': `"${await readVersion()}"` }, data });
    expect(res.ok(), `${method} ${url}: ${await res.text()}`).toBeTruthy();
    return res.json();
  };
  const write = async (method: 'post' | 'put', path: string, login: string, data: unknown) =>
    (await send(method, `/api/v1/pdm/scopes/${id}${path}`, login, data)).result;
  /** engineer가 상신하고 qa가 승인한다. */
  const approve = async (path: string, approverId: string) => {
    const { lastApprovalId } = await write('post', `${path}/submit`, 'engineer', { approverIds: [approverId] });
    await send('post', `/api/v1/approvals/${lastApprovalId}/approve`, 'qa', {});
  };
  return { id, code, write, approve, readVersion };
}

async function addRule(request: APIRequestContext, scopeId: string, targetType: string, over: Partial<NumberingRule> = {}): Promise<NumberingRule> {
  const res = await request.post('/api/v1/admin/numbering-rules', {
    headers: as('admin'),
    data: { targetType, scopeId, prefix: targetType, datePattern: 'NONE', seqDigits: 4, separator: '-', ...over },
  });
  expect(res.status(), await res.text()).toBe(201);
  return res.json();
}

async function openAs(page: Page, login: string, path: string, lang = 'ko') {
  await page.addInitScript(([user, locale]) => {
    sessionStorage.setItem('plm_studio_demo_user', user);
    localStorage.setItem('plm_studio_locale', locale);
  }, [login, lang]);
  await page.goto(path);
  await expect(page.locator('html')).toHaveAttribute('lang', lang);
}

for (const width of [1440, 375]) {
  for (const lang of ['ko', 'en'] as const) {
    test(`관리자가 시작값을 정한 규칙을 키보드로 추가·수정·전환한다 (${width}px ${lang})`, async ({ page, request }, info) => {
      const scope = await newScope(request);
      await page.setViewportSize({ width, height: 900 });
      const errors = attachRuntimeErrorTracker(page);
      await openAs(page, 'admin', '/admin/numbering', lang);
      await expect(page.getByTestId('numbering-create-btn')).toBeEnabled();
      await page.getByTestId('numbering-create-btn').press('Enter');
      await page.getByTestId('numbering-target').selectOption('PART');
      await page.getByTestId('numbering-scope').selectOption(scope.id);
      await page.getByTestId('numbering-prefix').fill('P');
      await page.getByTestId('numbering-start').fill('2001');
      await expect(page.getByTestId('numbering-preview')).toHaveText('P-2001');
      await assertNoPageHorizontalOverflow(page);
      await page.screenshot({ path: info.outputPath('editor.png') });
      const [created] = await Promise.all([
        page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/numbering-rules')),
        page.getByTestId('numbering-start').press('Enter'),
      ]);
      expect(created.status()).toBe(201);
      const { id } = (await created.json()) as NumberingRule;
      const row = page.getByTestId(`numbering-row-${id}`);
      await expect(row).toContainText('P-2001');
      await expect(row).toContainText(scope.code);

      // 다른 관리자가 먼저 바꾸면 고친 값만 남기고 최신 상태에서 다시 저장한다.
      await page.getByTestId(`numbering-edit-${id}`).press('Enter');
      await page.getByTestId('numbering-digits').fill('5');
      const rival = await request.put(`/api/v1/admin/numbering-rules/${id}`, {
        headers: { ...as('admin'), 'If-Match': '"0"' },
        data: { prefix: 'Q', datePattern: 'NONE', seqDigits: 4, startValue: 2001, separator: '-' },
      });
      expect(rival.ok()).toBeTruthy();
      await page.getByTestId('numbering-submit').press('Enter');
      await page.getByTestId('numbering-load-latest').press('Enter');
      await expect(page.getByTestId('numbering-latest')).toBeVisible();
      await expect(page.getByTestId('numbering-prefix')).toHaveValue('Q');
      await expect(page.getByTestId('numbering-digits')).toHaveValue('5');
      await assertNoPageHorizontalOverflow(page);
      await page.screenshot({ path: info.outputPath('conflict.png') });
      await page.getByTestId('numbering-submit').press('Enter');
      await expect(row).toContainText('Q-02001');

      await page.getByTestId(`numbering-toggle-${id}`).press('Enter');
      await expect(row).toContainText(lang === 'ko' ? '비활성' : 'Inactive');
      // 활성 행의 '비활성화' 버튼도 위 문구를 포함하므로, 상태 칸과 재활성화 버튼까지 바뀐 뒤 진행한다.
      await expect(row.getByRole('cell', { name: lang === 'ko' ? '비활성' : 'Inactive', exact: true })).toBeVisible();
      await expect(row.getByRole('button', { name: lang === 'ko' ? /재활성화$/ : /^Reactivate\b/ })).toBeEnabled();
      const second = await addRule(request, scope.id, 'PART');
      await page.getByTestId(`numbering-toggle-${id}`).press('Enter');
      await expect(page.getByRole('alert')).toContainText(lang === 'ko' ? '활성 규칙이 이미 있습니다' : 'An active rule already exists');
      await expect(page.getByTestId(`numbering-row-${second.id}`)).toBeVisible();
      await assertNoPageHorizontalOverflow(page);
      await page.screenshot({ path: info.outputPath('duplicate.png') });

      await page.goto('/admin/audit');
      const audit = page.getByTestId('admin-audit-page');
      for (const label of ['채번 규칙 추가', '채번 규칙 수정', '채번 규칙 비활성화']) await expect(audit.getByText(label, { exact: true }).first()).toBeVisible();
      await assertNoPageHorizontalOverflow(page);
      errors.assertClean();
    });
  }

  for (const lang of ['ko', 'en'] as const) {
    test(`편집자가 다섯 입력칸에서 번호를 받아 만든다 (${width}px${lang === 'en' ? ' en' : ''})`, async ({ page, request }, info) => {
      const users = await fetchDemoUsers(request);
      const scope = await newScope(request);
      await scope.write('put', `/members/${users.engineer.id}`, 'pm', { role: 'EDITOR' });
      await scope.write('put', `/members/${users.qa.id}`, 'pm', { role: 'APPROVER' });
      await scope.write('post', '/parts', 'engineer', { number: 'PART-2000', name: '기존 품목', unit: 'EA' });
      await addRule(request, scope.id, 'PART', { startValue: 2001 });
      for (const target of ['DOCUMENT', 'ECR', 'ECO']) await addRule(request, scope.id, target);

      await page.setViewportSize({ width, height: 900 });
      const errors = attachRuntimeErrorTracker(page);
      const issues: string[] = [];
      page.on('request', (r) => {
        if (r.url().includes('/numbering/next/')) issues.push(r.url().split('/').at(-1)!);
      });
      await openAs(page, 'engineer', `/pdm/parts?scope=${scope.id}`, lang);

      const issue = async (id: string, expected: string) => {
        const before = issues.length;
        await expect(page.getByTestId(`${id}-auto-number`)).toHaveText(lang === 'ko' ? '자동 채번' : 'Auto number');
        await page.getByTestId(`${id}-auto-number`).press('Enter');
        await expect(page.getByTestId(`${id}-number-input`)).toHaveValue(expected);
        await expect(page.getByTestId(`${id}-auto-number`)).toBeFocused();
        expect(issues).toHaveLength(before + 1);
        await assertNoPageHorizontalOverflow(page);
        await page.screenshot({ path: info.outputPath(`${id}.png`) });
      };
      const submit = async (id: string, path: RegExp) => {
        const [created] = await Promise.all([
          page.waitForResponse((r) => r.request().method() === 'POST' && path.test(r.url())),
          page.getByTestId(id).press('Enter'),
        ]);
        expect(created.status()).toBe(201);
        return (await created.json()).result;
      };

      // 단위와 이름을 먼저 정해도 번호를 받을 때 그대로 남는다. 단위만 바꿔서는 발급하지 않는다.
      await expect(page.getByTestId('pdm-open-create-part-btn')).toBeEnabled();
      await page.getByTestId('pdm-open-create-part-btn').press('Enter');
      await page.getByTestId('pdm-part-name-input').fill('새 품목');
      await page.getByTestId('pdm-part-unit-input').fill('mm');
      expect(issues).toHaveLength(0);
      const version = await scope.readVersion();
      await issue('pdm-part', 'PART-2001');
      expect(await scope.readVersion()).toBe(version);
      const part = await submit('pdm-create-part-submit', /\/parts$/);
      expect([part.number, part.name, part.unit]).toEqual(['PART-2001', '새 품목', 'mm']);

      await page.goto(`/pdm/documents?scope=${scope.id}`);
      await expect(page.getByTestId('pdm-open-create-doc-btn')).toBeEnabled();
      await page.getByTestId('pdm-open-create-doc-btn').press('Enter');
      await issue('pdm-doc', 'DOCUMENT-0001');
      await page.getByTestId('pdm-doc-title-input').fill('문서');
      expect((await submit('pdm-create-doc-submit', /\/documents$/)).number).toBe('DOCUMENT-0001');

      await page.goto(`/pdm/eco?scope=${scope.id}`);
      await expect(page.getByTestId('pdm-open-create-eco-btn')).toBeEnabled();
      await page.getByTestId('pdm-open-create-eco-btn').press('Enter');
      await issue('pdm-eco', 'ECO-0001');
      // 만들지 않고 닫은 번호는 결번이 된다.
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('pdm-open-create-eco-btn')).toBeEnabled();
      await page.getByTestId('pdm-open-create-eco-btn').press('Enter');
      await issue('pdm-eco', 'ECO-0002');
      await page.getByTestId('pdm-eco-title-input').fill('변경');
      const eco = await submit('pdm-create-eco-submit', /\/ecos$/);
      expect(eco.number).toBe('ECO-0002');

      await page.goto(`/pdm/ecr?scope=${scope.id}`);
      await expect(page.getByTestId('pdm-open-create-ecr-btn')).toBeEnabled();
      await page.getByTestId('pdm-open-create-ecr-btn').press('Enter');
      await issue('pdm-ecr', 'ECR-0001');
      await page.getByTestId('pdm-ecr-title-input').fill('요청');
      await page.getByTestId('pdm-ecr-reason-input').fill('사유');
      const ecr = await submit('pdm-create-ecr-submit', /\/ecrs$/);
      expect(ecr.number).toBe('ECR-0001');

      // 품목 발행과 ECR 승인은 API로 끝내고 화면에서 ECR의 ECO를 만든다.
      const { revisionId } = part.revision;
      await scope.write('put', `/ecos/${eco.id}`, 'engineer', { title: '변경', items: [{ entityType: 'PART', entityId: part.id, toRevisionId: revisionId }] });
      await scope.approve(`/ecos/${eco.id}`, users.qa.id);
      await scope.write('put', `/ecrs/${ecr.id}`, 'engineer', { title: '요청', reason: '사유', items: [{ entityType: 'PART', entityId: part.id, revisionId }] });
      await scope.approve(`/ecrs/${ecr.id}`, users.qa.id);
      await page.goto(`/pdm/ecr?scope=${scope.id}&ecr=${ecr.id}`);
      await expect(page.getByTestId('pdm-ecr-create-eco-btn')).toBeEnabled();
      await page.getByTestId('pdm-ecr-create-eco-btn').press('Enter');
      await issue('pdm-ecr-eco', 'ECO-0003');
      expect((await submit('pdm-ecr-eco-submit', /\/ecrs\/[^/]+\/eco$/)).number).toBe('ECO-0003');
      expect(issues).toEqual(['PART', 'DOCUMENT', 'ECO', 'ECO', 'ECR', 'ECO']);
      errors.assertClean();
    });
  }

  test(`기존 품번과 겹치면 입력과 단위를 유지하고 직접 다시 발급한다 (${width}px)`, async ({ page, request }, info) => {
    const scope = await newScope(request);
    await scope.write('post', '/parts', 'pm', { number: 'PART-0001', name: '기존', unit: 'EA' });
    await addRule(request, scope.id, 'PART');
    await page.setViewportSize({ width, height: 900 });
    await openAs(page, 'pm', `/pdm/parts?scope=${scope.id}`);
    await page.getByTestId('pdm-open-create-part-btn').click();
    const field = (name: string) => page.getByTestId(`pdm-part-${name}-input`);
    await field('name').fill('새 품목');
    await field('unit').fill('mm');
    const issue = page.getByTestId('pdm-part-auto-number');
    const save = () => Promise.all([
      page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/parts')),
      page.getByTestId('pdm-create-part-submit').press('Enter'),
    ]);
    await issue.press('Enter');
    await expect(field('number')).toHaveValue('PART-0001');
    const [duplicate] = await save();
    expect(duplicate.status()).toBe(409);
    const banner = page.getByTestId('pdm-create-part-modal').getByTestId('api-error-banner');
    await expect(banner).toBeVisible();
    await expect(banner).toContainText('DUPLICATE');
    await expect(banner).toContainText('이미 사용 중인 품번입니다.');
    await expect(field('number')).toHaveValue('PART-0001');
    await expect(field('name')).toHaveValue('새 품목');
    await expect(field('unit')).toHaveValue('mm');
    await assertNoPageHorizontalOverflow(page);
    await page.screenshot({ path: info.outputPath('duplicate-part.png') });
    await issue.press('Enter');
    await expect(field('number')).toHaveValue('PART-0002');
    const [created] = await save();
    expect(created.status()).toBe(201);
    expect((await created.json()).result).toMatchObject({ number: 'PART-0002', name: '새 품목', unit: 'mm' });
  });

  test(`영어 화면에서 늦은 번호가 입력을 덮지 않고 규칙이 없으면 직접 입력한다 (${width}px)`, async ({ page, request }, info) => {
    const scope = await newScope(request);
    await addRule(request, scope.id, 'PART');
    await page.setViewportSize({ width, height: 900 });
    const errors = attachRuntimeErrorTracker(page);
    await openAs(page, 'pm', `/pdm/parts?scope=${scope.id}`, 'en');
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    await page.route('**/api/v1/numbering/next/PART', async (route) => {
      const response = await route.fetch();
      await gate;
      await route.fulfill({ response });
    }, { times: 1 });
    await page.getByTestId('pdm-open-create-part-btn').click();
    const button = page.getByTestId('pdm-part-auto-number');
    await expect(button).toHaveText('Auto number');
    await button.press('Enter');
    await button.press('Enter');
    await page.getByTestId('pdm-part-number-input').fill('MINE-1');
    release();
    await expect(page.getByTestId('pdm-part-auto-number-status')).toContainText('Received PART-0001, but kept');
    await expect(page.getByTestId('pdm-part-number-input')).toHaveValue('MINE-1');
    await assertNoPageHorizontalOverflow(page);
    await page.screenshot({ path: info.outputPath('kept.png') });
    await button.press('Enter');
    await expect(page.getByTestId('pdm-part-number-input')).toHaveValue('PART-0002');

    await page.goto(`/pdm/documents?scope=${scope.id}`);
    await page.getByTestId('pdm-open-create-doc-btn').click();
    await page.getByTestId('pdm-doc-number-input').fill('DOC-MINE');
    await page.getByTestId('pdm-doc-auto-number').press('Enter');
    await expect(page.getByTestId('pdm-doc-auto-number-error')).toContainText('Enter the number yourself');
    await expect(page.getByTestId('pdm-doc-number-input')).toHaveValue('DOC-MINE');
    await assertNoPageHorizontalOverflow(page);
    await page.screenshot({ path: info.outputPath('no-rule.png') });
    errors.assertClean();
  });
}

test('비관리자는 규칙 화면을 볼 수 없고 관리자 API도 부르지 않는다', async ({ page }) => {
  const calls: string[] = [];
  page.on('request', (r) => {
    if (r.url().includes('/api/v1/admin/')) calls.push(r.url());
  });
  await openAs(page, 'engineer', '/admin/numbering');
  await expect(page.getByTestId('admin-denied')).toBeVisible();
  await page.waitForLoadState('networkidle');
  expect(calls).toEqual([]);
});
