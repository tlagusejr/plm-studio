import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import type { Approval, BomDetail, DocumentVersion, Ecn, Eco, Part, PdmDocument, PdmRevisionView, PdmScope } from '../src/api/types';
import {
  assertNoPageHorizontalOverflow,
  attachRuntimeErrorTracker,
  fetchDemoUsers,
  switchDemoUser,
  uniqueProjectCode,
  waitForFontsAndIdle,
} from './helpers';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PDM_VISUAL_DIR = path.resolve(__dirname, '..', 'test-results', 'pdm');

type DemoUsers = Record<string, { id: string; login: string; displayName: string }>;

async function createScope(request: APIRequestContext, users: DemoUsers): Promise<{ id: string; code: string; version: number }> {
  const res = await request.post('/api/v1/pdm/scopes', {
    headers: { 'X-Demo-User': 'pm' },
    data: { code: uniqueProjectCode('PDM'), name: `PDM E2E 범위 ${uniqueProjectCode('S')}` },
  });
  expect(res.status(), await res.text()).toBe(201);
  const scope = (await res.json()) as PdmScope;
  let version = scope.scopeVersion;
  for (const [login, role] of [
    ['engineer', 'EDITOR'],
    ['qa', 'APPROVER'],
    ['director', 'APPROVER'],
    ['viewer', 'VIEWER'],
  ] as const) {
    const put = await request.put(`/api/v1/pdm/scopes/${scope.id}/members/${users[login].id}`, {
      headers: { 'X-Demo-User': 'pm', 'If-Match': `"${version}"` },
      data: { role },
    });
    expect(put.ok(), await put.text()).toBeTruthy();
    const body = (await put.json()) as { scopeVersion: number };
    version = body.scopeVersion;
  }
  return { id: scope.id, code: scope.code, version };
}

async function createPartApi(
  request: APIRequestContext,
  scopeId: string,
  version: number,
  login: string,
  number: string,
  name: string,
): Promise<{ part: Part; version: number }> {
  const res = await request.post(`/api/v1/pdm/scopes/${scopeId}/parts`, {
    headers: { 'X-Demo-User': login, 'If-Match': `"${version}"` },
    data: { number, name, unit: 'EA' },
  });
  expect(res.status(), await res.text()).toBe(201);
  const body = (await res.json()) as { scopeVersion: number; result: Part };
  return { part: body.result, version: body.scopeVersion };
}

async function createBomApi(
  request: APIRequestContext,
  scopeId: string,
  version: number,
  login: string,
  rootPart: Part,
): Promise<{ bom: BomDetail; version: number }> {
  const res = await request.post(`/api/v1/pdm/scopes/${scopeId}/boms`, {
    headers: { 'X-Demo-User': login, 'If-Match': `"${version}"` },
    data: { rootPartId: rootPart.id, rootPartRevisionId: rootPart.revision.revisionId, usage: 'EBOM' },
  });
  expect(res.status(), await res.text()).toBe(201);
  const body = (await res.json()) as { scopeVersion: number; result: BomDetail };
  return { bom: body.result, version: body.scopeVersion };
}

async function createDocumentApi(
  request: APIRequestContext,
  scopeId: string,
  version: number,
  login: string,
  number: string,
  title: string,
): Promise<{ document: PdmDocument; version: number }> {
  const res = await request.post(`/api/v1/pdm/scopes/${scopeId}/documents`, {
    headers: { 'X-Demo-User': login, 'If-Match': `"${version}"` },
    data: { number, title },
  });
  expect(res.status(), await res.text()).toBe(201);
  const body = (await res.json()) as { scopeVersion: number; result: PdmDocument };
  return { document: body.result, version: body.scopeVersion };
}

async function loginAt(page: Page, login: string, url: string): Promise<void> {
  await page.goto('/dashboard');
  await switchDemoUser(page, login);
  await page.goto(url);
  await waitForFontsAndIdle(page);
}

async function captureScreen(page: Page, fileName: string, fullPage = true): Promise<void> {
  fs.mkdirSync(PDM_VISUAL_DIR, { recursive: true });
  await waitForFontsAndIdle(page);
  await assertNoPageHorizontalOverflow(page);
  await page.screenshot({ path: path.join(PDM_VISUAL_DIR, fileName), fullPage });
}

function revisionDisplay(label: string, iteration: number): string {
  const suffix = `.${iteration}`;
  return label.endsWith(suffix) ? label : `${label}${suffix}`;
}

async function createPartViaUi(page: Page, number: string, name: string): Promise<string> {
  await expect(page.getByTestId('pdm-open-create-part-btn')).toBeEnabled();
  await page.getByTestId('pdm-open-create-part-btn').click();
  const modal = page.getByTestId('pdm-create-part-modal');
  await expect(modal).toBeVisible();
  await modal.getByTestId('pdm-part-number-input').fill(number);
  await modal.getByTestId('pdm-part-name-input').fill(name);
  await modal.getByTestId('pdm-part-unit-input').fill('EA');
  await modal.getByTestId('pdm-create-part-submit').click();
  await expect(modal).toHaveCount(0);
  await expect(page).toHaveURL(/part=/);
  const partId = new URL(page.url()).searchParams.get('part');
  expect(partId).toBeTruthy();
  await waitForFontsAndIdle(page);
  return partId!;
}

async function createBomViaUi(page: Page, partId: string): Promise<string> {
  await expect(page.getByTestId('pdm-open-create-bom-btn')).toBeEnabled();
  await page.getByTestId('pdm-open-create-bom-btn').click();
  const modal = page.getByTestId('pdm-create-bom-modal');
  await expect(modal).toBeVisible();
  await expect(modal.getByTestId('pdm-bom-create-part')).toBeEnabled();
  await modal.getByTestId('pdm-bom-create-part').selectOption(partId);
  await modal.getByTestId('pdm-bom-create-submit').click();
  await expect(modal).toHaveCount(0);
  await expect(page).toHaveURL(/bom=/);
  const bomId = new URL(page.url()).searchParams.get('bom');
  expect(bomId).toBeTruthy();
  await expect(page.getByTestId('pdm-bom-container')).toBeVisible();
  await expect(page.getByTestId('pdm-bom-revision-select')).toBeVisible();
  await waitForFontsAndIdle(page);
  return bomId!;
}

async function openBomAddLine(page: Page): Promise<void> {
  const container = page.getByTestId('pdm-bom-container');
  const emptyAdd = container.getByTestId('bom-empty-add-line');
  if (await emptyAdd.isVisible().catch(() => false)) {
    await emptyAdd.click();
  } else {
    await container.getByTestId('bom-add-line-btn').click();
  }
  await expect(page.getByTestId('pdm-bom-picker-modal')).toBeVisible();
}

async function pickBomPart(
  page: Page,
  partId: string,
  options: { quantity?: string; childBomId?: string } = {},
): Promise<void> {
  const modal = page.getByTestId('pdm-bom-picker-modal');
  await modal.getByTestId('pdm-bom-picker-part').selectOption(partId);
  await expect(modal.getByTestId('pdm-bom-picker-revision')).not.toHaveValue('');
  if (options.childBomId) {
    await modal.getByTestId('pdm-bom-picker-child-bom').selectOption(options.childBomId);
  }
  if (options.quantity) {
    await modal.getByTestId('pdm-bom-picker-quantity').fill(options.quantity);
  }
  await modal.getByTestId('pdm-bom-picker-submit').click();
  await expect(modal).toHaveCount(0);
}

async function saveBomAndWait(page: Page) {
  const container = page.getByTestId('pdm-bom-container');
  const saveButton = container.getByTestId('bom-save-btn');
  const [response] = await Promise.all([
    page.waitForResponse(
      (res) =>
        res.request().method() === 'PUT' &&
        /\/api\/v1\/pdm\/scopes\/[^/]+\/boms\/[^/]+$/.test(new URL(res.url()).pathname),
    ),
    saveButton.click(),
  ]);
  return response;
}

async function listApprovals(request: APIRequestContext, box: 'mine' | 'sent', login: string): Promise<Approval[]> {
  const res = await request.get(`/api/v1/approvals?box=${box}`, { headers: { 'X-Demo-User': login } });
  expect(res.ok(), await res.text()).toBeTruthy();
  return ((await res.json()) as { items: Approval[] }).items;
}

async function findPendingEcoApproval(
  request: APIRequestContext,
  box: 'mine' | 'sent',
  login: string,
  scopeId: string,
  ecoId: string,
): Promise<Approval> {
  const items = await listApprovals(request, box, login);
  const found = items.find(
    (item) =>
      item.projectId === scopeId &&
      item.subjectRef.module === 'PDM' &&
      item.subjectRef.entityType === 'ECO' &&
      item.subjectRef.entityId === ecoId &&
      item.status === 'PENDING',
  );
  expect(found, `pending ECO approval for ${ecoId} in ${box}/${login}`).toBeTruthy();
  return found!;
}

test.describe('PDM Wave 2 Real-API E2E Flows', () => {
  test('E2E-01 다단계 BOM 작성 → 역조회 → 순환 차단 → 개정 diff', async ({ page, request }) => {
    const tracker = attachRuntimeErrorTracker(page);
    const users = await fetchDemoUsers(request);
    const scope = await createScope(request, users);

    await loginAt(page, 'pm', `/pdm/parts?scope=${scope.id}`);
    const rootPartId = await createPartViaUi(page, 'P-ROOT', '상위 조립품');
    const subPartId = await createPartViaUi(page, 'P-SUB', '서브 조립품');
    const leafPartId = await createPartViaUi(page, 'P-LEAF', '리프 부품');

    // SUB BOM: LEAF 2개
    await page.goto(`/pdm/bom?scope=${scope.id}`);
    await waitForFontsAndIdle(page);
    const subBomId = await createBomViaUi(page, subPartId);
    await openBomAddLine(page);
    await pickBomPart(page, leafPartId, { quantity: '2' });
    const subSave = await saveBomAndWait(page);
    expect(subSave.status()).toBe(200);
    await waitForFontsAndIdle(page);
    await expect(page.getByTestId('pdm-bom-container')).toContainText('P-LEAF');

    // ROOT BOM: SUB BOM을 하위로 고정
    await page.goto(`/pdm/bom?scope=${scope.id}`);
    await waitForFontsAndIdle(page);
    const rootBomId = await createBomViaUi(page, rootPartId);
    await openBomAddLine(page);
    await pickBomPart(page, subPartId, { childBomId: subBomId, quantity: '1' });
    const rootSave = await saveBomAndWait(page);
    expect(rootSave.status()).toBe(200);
    await waitForFontsAndIdle(page);
    const rootBomContainer = page.getByTestId('pdm-bom-container');
    await expect(rootBomContainer).toContainText('P-SUB');
    await expect(rootBomContainer).toContainText('P-LEAF');
    await rootBomContainer.locator('[data-testid^="bom-row-"]').first().click();
    await expect(page.getByTestId('bom-detail-pane')).toContainText('P-SUB');
    await captureScreen(page, 'pdm-bom-tree-detail.png');

    // 역조회: LEAF → SUB BOM → ROOT BOM 경로
    await page.goto(`/pdm/parts?scope=${scope.id}&part=${leafPartId}`);
    await waitForFontsAndIdle(page);
    await page.getByTestId('pdm-part-where-used-btn').click();
    const whereUsed = page.getByTestId('pdm-where-used-panel');
    await expect(whereUsed).toBeVisible();
    await expect(whereUsed).toContainText(/P-SUB/);
    await expect(whereUsed).toContainText(/P-ROOT/);
    await expect(whereUsed.locator('a').first()).toBeVisible();

    // 순환 차단: SUB BOM에 ROOT 품목을 추가하면 409 BOM_CYCLE
    await page.goto(`/pdm/bom?scope=${scope.id}&bom=${subBomId}`);
    await waitForFontsAndIdle(page);
    await openBomAddLine(page);
    await pickBomPart(page, rootPartId, { quantity: '1' });
    const cycleResponse = await saveBomAndWait(page);
    expect(cycleResponse.status()).toBe(409);
    const cycleBody = (await cycleResponse.json()) as { code: string };
    expect(cycleBody.code).toBe('BOM_CYCLE');
    await expect(page.getByTestId('bom-save-error-banner')).toBeVisible();
    await expect(page.getByTestId('bom-save-error-banner')).toContainText(/순환|BOM_CYCLE|COMPONENT_CYCLE/);
    await page.reload();
    await waitForFontsAndIdle(page);
    await expect(page.getByTestId('pdm-bom-container')).not.toContainText('P-ROOT');

    // ROOT BOM 새 반복 → 라인 추가 저장 → A.1/A.2 diff
    await page.goto(`/pdm/bom?scope=${scope.id}&bom=${rootBomId}`);
    await waitForFontsAndIdle(page);
    await page.getByTestId('pdm-bom-new-iteration-btn').click();
    const revModal = page.getByTestId('pdm-bom-revision-modal');
    await revModal.getByTestId('pdm-bom-revision-note').fill('직접 자품목 추가');
    const revResponsePromise = page.waitForResponse(
      (res) => res.request().method() === 'POST' && /\/boms\/[^/]+\/revisions$/.test(new URL(res.url()).pathname),
    );
    await revModal.getByTestId('pdm-bom-revision-confirm').click();
    expect((await revResponsePromise).status()).toBe(201);
    await waitForFontsAndIdle(page);
    await openBomAddLine(page);
    await pickBomPart(page, leafPartId, { quantity: '1' });
    const secondSave = await saveBomAndWait(page);
    expect(secondSave.status()).toBe(200);
    await waitForFontsAndIdle(page);

    const revListRes = await request.get(`/api/v1/pdm/scopes/${scope.id}/boms/${rootBomId}/revisions`, {
      headers: { 'X-Demo-User': 'pm' },
    });
    expect(revListRes.ok()).toBeTruthy();
    const revisions = ((await revListRes.json()) as { items: PdmRevisionView[] }).items;
    // API는 revisionLabel 'A'와 iteration 1,2를 분리한다. 두 개정의 소속·라벨·반복 번호·고정 ID를 모두 검증한다.
    expect(revisions).toHaveLength(2);
    const revA1 = revisions.find((rev) => rev.revisionLabel === 'A' && rev.iteration === 1);
    const revA2 = revisions.find((rev) => rev.revisionLabel === 'A' && rev.iteration === 2);
    expect(revA1).toBeTruthy();
    expect(revA2).toBeTruthy();
    expect(revA1!.revisionId).not.toBe(revA2!.revisionId);
    expect(revA1!.sequenceNo).toBe(1);
    expect(revA2!.sequenceNo).toBe(2);
    expect(revisionDisplay(revA1!.revisionLabel, revA1!.iteration)).toBe('A.1');
    expect(revisionDisplay(revA2!.revisionLabel, revA2!.iteration)).toBe('A.2');
    const fixedLines: Record<string, string[]> = {};
    for (const rev of [revA1!, revA2!]) {
      const fixedRes = await request.get(
        `/api/v1/pdm/scopes/${scope.id}/boms/${rootBomId}?revisionId=${rev.revisionId}`,
        { headers: { 'X-Demo-User': 'pm' } },
      );
      expect(fixedRes.ok()).toBeTruthy();
      const fixedBody = (await fixedRes.json()) as { item: BomDetail };
      expect(fixedBody.item.id).toBe(rootBomId);
      expect(fixedBody.item.revision.revisionId).toBe(rev.revisionId);
      expect(fixedBody.item.revision.revisionLabel).toBe('A');
      expect(fixedBody.item.revision.iteration).toBe(rev.iteration);
      fixedLines[String(rev.iteration)] = fixedBody.item.lines.map((line) => line.childPartNumber);
    }
    expect(fixedLines['1']).not.toContain('P-LEAF');
    expect(fixedLines['2']).toContain('P-LEAF');

    const fromSelect = page.getByTestId('pdm-bom-diff-from');
    const toSelect = page.getByTestId('pdm-bom-diff-to');
    await expect(fromSelect.locator(`option[value="${revA1!.revisionId}"]`)).toContainText('A.1');
    await expect(fromSelect.locator(`option[value="${revA2!.revisionId}"]`)).toContainText('A.2');
    await expect(toSelect.locator(`option[value="${revA1!.revisionId}"]`)).toContainText('A.1');
    await expect(toSelect.locator(`option[value="${revA2!.revisionId}"]`)).toContainText('A.2');
    await fromSelect.selectOption(revA1!.revisionId);
    await toSelect.selectOption(revA2!.revisionId);
    const diffPromise = page.waitForResponse(
      (res) => res.request().method() === 'GET' && /\/boms\/[^/]+\/diff/.test(new URL(res.url()).pathname),
    );
    await page.getByTestId('pdm-bom-diff-btn').click();
    const diffResponse = await diffPromise;
    expect(diffResponse.status()).toBe(200);
    const diffBody = (await diffResponse.json()) as {
      item: {
        bomId: string;
        fromRevisionId: string;
        toRevisionId: string;
        entries: Array<{
          lineKey: string;
          kinds: string[];
          before: { childPartNumber: string } | null;
          after: { childPartNumber: string } | null;
        }>;
      };
    };
    expect(diffBody.item.fromRevisionId).toBe(revA1!.revisionId);
    expect(diffBody.item.toRevisionId).toBe(revA2!.revisionId);
    const addedLeaf = diffBody.item.entries.find(
      (entry) => entry.kinds.includes('ADDED') && entry.after?.childPartNumber === 'P-LEAF',
    );
    expect(addedLeaf, 'A.2에서 추가된 P-LEAF diff 항목').toBeTruthy();
    expect(addedLeaf!.before).toBeNull();
    const diffResult = page.getByTestId('pdm-bom-diff-result');
    await expect(diffResult).toContainText('추가');
    await expect(diffResult).toContainText('P-LEAF');
    await captureScreen(page, 'pdm-bom-diff.png');
    tracker.assertClean();
  });

  test('E2E-02 동시 체크아웃 거절 → 취소 → 재체크인 → 과거 버전 확인', async ({ browser, request }) => {
    const users = await fetchDemoUsers(request);
    const scope = await createScope(request, users);
    const { document } = await createDocumentApi(
      request,
      scope.id,
      scope.version,
      'pm',
      `DOC-${uniqueProjectCode('D')}`,
      '체크인 흐름 도면',
    );

    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();
    const trackerA = attachRuntimeErrorTracker(pageA);
    const trackerB = attachRuntimeErrorTracker(pageB);
    const docUrl = `/pdm/documents?scope=${scope.id}&doc=${document.id}`;

    try {
      await loginAt(pageA, 'engineer', docUrl);
      await loginAt(pageB, 'pm', docUrl);

      // A가 먼저 체크아웃
      await pageA.getByTestId('pdm-doc-checkout-btn').click();
      await expect(pageA.getByTestId('pdm-doc-checkout-info')).toContainText(
        users.engineer.displayName,
      );

      // B의 오래된 화면에서 체크아웃 시도 → 최신 범위 버전이 아니므로 409 STALE_VERSION
      const [conflictResponse] = await Promise.all([
        pageB.waitForResponse(
          (res) => res.request().method() === 'POST' && /\/documents\/[^/]+\/checkout$/.test(new URL(res.url()).pathname),
        ),
        pageB.getByTestId('pdm-doc-checkout-btn').click(),
      ]);
      expect(conflictResponse.status()).toBe(409);
      const conflictBody = (await conflictResponse.json()) as {
        code: string;
        message: string;
        traceId: string;
      };
      expect(conflictBody.code).toBe('STALE_VERSION');
      expect(conflictBody.message).toBeTruthy();
      expect(conflictBody.traceId).toBeTruthy();
      const staleBanner = pageB.getByTestId('stale-version-banner');
      await expect(staleBanner).toBeVisible();
      await expect(staleBanner).toContainText('409 STALE_VERSION');
      await expect(staleBanner).toContainText(conflictBody.message);
      await expect(staleBanner).toContainText(conflictBody.traceId);
      await expect(staleBanner).toContainText('최신 데이터를 다시 불러온 뒤');
      await expect(pageB.getByTestId('stale-reload-btn')).toBeVisible();
      // 다른 사용자의 체크아웃 잠금이 화면에 보이고, B에게는 취소·체크인·재체크아웃 권한이 없다.
      await expect(pageB.getByTestId('pdm-doc-checkout-info')).toContainText(users.engineer.displayName);
      await expect(pageB.getByTestId('pdm-doc-other-checkout')).toContainText(users.engineer.displayName);
      await expect(pageB.getByTestId('pdm-doc-other-checkout')).toContainText('체크아웃했습니다');
      await expect(pageB.getByTestId(`pdm-doc-row-${document.id}`)).toContainText(users.engineer.displayName);
      await expect(pageB.getByTestId('pdm-doc-checkout-btn')).toHaveCount(0);
      await expect(pageB.getByTestId('pdm-doc-cancel-checkout-btn')).toHaveCount(0);
      await expect(pageB.getByTestId('pdm-doc-checkin-form')).toHaveCount(0);
      await captureScreen(pageB, 'pdm-document-conflict.png');

      // A가 체크아웃 취소
      await pageA.getByTestId('pdm-doc-cancel-checkout-btn').click();
      await expect(pageA.getByTestId('pdm-doc-checkout-info')).toHaveCount(0);
      await expect(pageA.getByTestId('pdm-doc-checkout-btn')).toBeVisible();

      // B가 최신 상태를 다시 조회한 뒤 최신 버전에서 배타 체크아웃
      await pageB.getByTestId('pdm-doc-refresh-btn').click();
      await expect(pageB.getByTestId('pdm-doc-checkout-btn')).toBeVisible();
      const [checkoutBResponse] = await Promise.all([
        pageB.waitForResponse(
          (res) => res.request().method() === 'POST' && /\/documents\/[^/]+\/checkout$/.test(new URL(res.url()).pathname),
        ),
        pageB.getByTestId('pdm-doc-checkout-btn').click(),
      ]);
      expect(checkoutBResponse.status()).toBe(200);
      const checkoutBBody = (await checkoutBResponse.json()) as {
        result: { checkout: { userId: string } | null };
      };
      expect(checkoutBBody.result.checkout?.userId).toBe(users.pm.id);
      await expect(pageB.getByTestId('pdm-doc-checkout-info')).toContainText(users.pm.displayName);
      // 최신 버전에서도 B가 보유한 동안 A는 배타적으로 막힌다.
      await pageA.getByTestId('pdm-doc-refresh-btn').click();
      await expect(pageA.getByTestId('pdm-doc-checkout-info')).toContainText(users.pm.displayName);
      await expect(pageA.getByTestId('pdm-doc-other-checkout')).toContainText(users.pm.displayName);
      await expect(pageA.getByTestId('pdm-doc-checkout-btn')).toHaveCount(0);
      await expect(pageA.getByTestId('pdm-doc-cancel-checkout-btn')).toHaveCount(0);
      await expect(pageA.getByTestId('pdm-doc-checkin-form')).toHaveCount(0);

      await pageB.getByTestId('pdm-doc-checkin-file').setInputFiles({
        name: 'spec_v1.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('hello-v1'),
      });
      await pageB.getByTestId('pdm-doc-checkin-note').fill('첫 체크인 v1');
      const [checkin1] = await Promise.all([
        pageB.waitForResponse(
          (res) => res.request().method() === 'POST' && /\/documents\/[^/]+\/checkin$/.test(new URL(res.url()).pathname),
        ),
        pageB.getByTestId('pdm-doc-checkin-submit').click(),
      ]);
      expect(checkin1.status()).toBe(200);
      await expect(pageB.getByTestId('pdm-doc-current-file')).toContainText('spec_v1.txt');
      await waitForFontsAndIdle(pageB);

      // 두 번째 체크인 → 새 반복 A.2
      await pageB.getByTestId('pdm-doc-checkout-btn').click();
      await expect(pageB.getByTestId('pdm-doc-checkin-form')).toBeVisible();
      await pageB.getByTestId('pdm-doc-checkin-file').setInputFiles({
        name: 'spec_v2.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('hello-v2'),
      });
      await pageB.getByTestId('pdm-doc-checkin-note').fill('변경 체크인 v2');
      const [checkin2] = await Promise.all([
        pageB.waitForResponse(
          (res) => res.request().method() === 'POST' && /\/documents\/[^/]+\/checkin$/.test(new URL(res.url()).pathname),
        ),
        pageB.getByTestId('pdm-doc-checkin-submit').click(),
      ]);
      expect(checkin2.status()).toBe(200);
      await expect(pageB.getByTestId('pdm-doc-current-file')).toContainText('spec_v2.txt');
      await waitForFontsAndIdle(pageB);

      const versionsRes = await request.get(`/api/v1/pdm/scopes/${scope.id}/documents/${document.id}/revisions`, {
        headers: { 'X-Demo-User': 'pm' },
      });
      expect(versionsRes.ok()).toBeTruthy();
      const versions = ((await versionsRes.json()) as { items: DocumentVersion[] }).items;
      expect(versions).toHaveLength(2);
      const v1 = versions.find((v) => v.revision.revisionLabel === 'A' && v.revision.iteration === 1);
      const v2 = versions.find((v) => v.revision.revisionLabel === 'A' && v.revision.iteration === 2);
      expect(v1).toBeTruthy();
      expect(v2).toBeTruthy();
      expect(v1!.revision.revisionId).not.toBe(v2!.revision.revisionId);
      expect(v1?.file?.fileName).toBe('spec_v1.txt');
      expect(v2?.file?.fileName).toBe('spec_v2.txt');
      expect(v1?.file?.sha256).not.toBe(v2?.file?.sha256);
      await expect(pageB.getByTestId('pdm-doc-versions-list')).toContainText('A.1');
      await expect(pageB.getByTestId('pdm-doc-versions-list')).toContainText('A.2');
      await expect(pageB.getByTestId('pdm-doc-versions-list')).toContainText('spec_v1.txt');
      await expect(pageB.getByTestId('pdm-doc-versions-list')).toContainText('spec_v2.txt');
      await captureScreen(pageB, 'pdm-document-history.png');

      // 과거 버전 A.1 보기 + 다운로드
      await pageB.getByTestId(`pdm-doc-version-view-${v1!.revision.revisionId}`).click();
      await expect(pageB.getByTestId('pdm-doc-current-file')).toContainText('spec_v1.txt');
      await expect(pageB.getByTestId('pdm-doc-current-file')).toContainText(v1!.file!.sha256);
      await expect(pageB.getByTestId('pdm-doc-readonly-reason')).toContainText('최신 개정만 편집할 수 있습니다');

      const downloadPromise = pageB.waitForEvent('download');
      await pageB.getByTestId(`pdm-doc-download-${v1!.revision.revisionId}`).click();
      const download = await downloadPromise;
      expect(download.suggestedFilename()).toBe('spec_v1.txt');
      trackerA.assertClean();
      trackerB.assertClean();
    } finally {
      await ctxA.close();
      await ctxB.close();
    }
  });

  test('E2E-03 ECO 반려·회수·재상신 → 단계 승인 → ECN 단건·발행본 불변', async ({ page, request }) => {
    const tracker = attachRuntimeErrorTracker(page);
    const users = await fetchDemoUsers(request);
    const scope = await createScope(request, users);
    const { part } = await createPartApi(request, scope.id, scope.version, 'engineer', `P-${uniqueProjectCode('P')}`, 'ECO 대상 품목');

    await loginAt(page, 'engineer', `/pdm/eco?scope=${scope.id}`);
    await expect(page.getByTestId('pdm-open-create-eco-btn')).toBeEnabled();
    await page.getByTestId('pdm-open-create-eco-btn').click();
    const createModal = page.getByTestId('pdm-create-eco-modal');
    const ecoNumber = `ECO-${uniqueProjectCode('E')}`;
    const ecoTitle = `ECO 발행 시험 ${ecoNumber}`;
    await createModal.getByTestId('pdm-eco-number-input').fill(ecoNumber);
    await createModal.getByTestId('pdm-eco-title-input').fill(ecoTitle);
    await createModal.getByTestId('pdm-eco-reason-input').fill('E2E 발행 검증');
    await createModal.getByTestId('pdm-create-eco-submit').click();
    await expect(createModal).toHaveCount(0);
    await expect(page).toHaveURL(/eco=/);
    const ecoId = new URL(page.url()).searchParams.get('eco')!;
    await expect(page.getByTestId('pdm-eco-edit-form')).toBeVisible();

    // 품목 최신 개정(A.1)을 고정 대상으로 추가하고 저장
    const partRevisionLabel = revisionDisplay(part.revision.revisionLabel, part.revision.iteration);
    const picker = page.getByTestId('pdm-eco-item-picker');
    const entitySelect = picker.getByTestId('pdm-eco-item-entity');
    await expect(entitySelect.locator(`option[value="${part.id}"]`)).toHaveCount(1);
    await entitySelect.selectOption(part.id);
    const toRevisionSelect = picker.getByTestId('pdm-eco-item-to');
    await expect(toRevisionSelect).not.toHaveValue('');
    const selectedToRevisionId = await toRevisionSelect.inputValue();
    expect(selectedToRevisionId).toBe(part.revision.revisionId);
    await expect(toRevisionSelect.locator(`option[value="${selectedToRevisionId}"]`)).toContainText(
      partRevisionLabel,
    );
    await picker.getByTestId('pdm-eco-item-add-btn').click();
    const expectDraftItem = async () => {
      const list = page.getByTestId('pdm-eco-item-list');
      await expect(list).toContainText(part.number);
      await expect(list).toContainText(part.name);
      await expect(list).toContainText(partRevisionLabel);
      await expect(list).toContainText(part.revision.revisionId);
    };
    await expectDraftItem();
    const savePromise = page.waitForResponse(
      (res) => res.request().method() === 'PUT' && /\/ecos\/[^/]+$/.test(new URL(res.url()).pathname),
    );
    await page.getByTestId('pdm-eco-save-btn').click();
    expect((await savePromise).status()).toBe(200);
    await expect(page.getByTestId('pdm-eco-submit-btn')).toBeEnabled();
    await expectDraftItem();

    const submitEcoToApprovers = async () => {
      await page.getByTestId('pdm-eco-submit-btn').click();
      const modal = page.getByTestId('pdm-eco-submit-modal');
      await expect(modal.getByTestId(`pdm-eco-approver-${users.qa.id}`)).toBeVisible();
      await modal.getByTestId(`pdm-eco-approver-${users.qa.id}`).check();
      await modal.getByTestId(`pdm-eco-approver-${users.director.id}`).check();
      const [res] = await Promise.all([
        page.waitForResponse(
          (resp) => resp.request().method() === 'POST' && /\/ecos\/[^/]+\/submit$/.test(new URL(resp.url()).pathname),
        ),
        modal.getByTestId('pdm-eco-submit-confirm').click(),
      ]);
      expect(res.status()).toBe(200);
      await expect(modal).toHaveCount(0);
      await expect(page.getByTestId('pdm-eco-readonly-reason')).toContainText('결재 중인 ECO는 편집할 수 없습니다');
      const table = page.getByTestId('pdm-eco-items-table');
      await expect(table).toContainText(part.number);
      await expect(table).toContainText(part.name);
      await expect(table).toContainText(partRevisionLabel);
    };
    await submitEcoToApprovers();

    // QA 반려
    const firstApproval = await findPendingEcoApproval(request, 'mine', 'qa', scope.id, ecoId);
    await loginAt(page, 'qa', `/approvals?box=mine&id=${firstApproval.id}`);
    await expect(page.getByTestId('approval-detail-module')).toHaveText('PDM');
    await expect(page.getByTestId('approval-detail')).toContainText(ecoTitle);
    await page.getByTestId('approval-comment-input').fill('하위 참조 근거 보완 필요');
    const rejectPromise = page.waitForResponse((res) => res.request().method() === 'POST' && /\/approvals\/[^/]+\/reject$/.test(new URL(res.url()).pathname));
    await page.getByTestId('reject-approval-btn').click();
    expect((await rejectPromise).status()).toBe(200);
    await expect(page.getByTestId('approval-detail')).toContainText('반려됨');

    // ECO DRAFT 복귀 후 재상신
    await loginAt(page, 'engineer', `/pdm/eco?scope=${scope.id}&eco=${ecoId}`);
    await expect(page.getByTestId('pdm-eco-edit-form')).toBeVisible();
    await expectDraftItem();
    await expect(page.getByTestId('pdm-eco-submit-btn')).toBeEnabled();
    await submitEcoToApprovers();

    // 상신자 회수
    const secondApproval = await findPendingEcoApproval(request, 'sent', 'engineer', scope.id, ecoId);
    await loginAt(page, 'engineer', `/approvals?box=sent&id=${secondApproval.id}`);
    const withdrawPromise = page.waitForResponse(
      (res) => res.request().method() === 'POST' && /\/approvals\/[^/]+\/withdraw$/.test(new URL(res.url()).pathname),
    );
    await page.getByTestId('withdraw-approval-btn').click();
    expect((await withdrawPromise).status()).toBe(200);
    await expect(page.getByTestId('approval-detail')).toContainText('회수됨');

    // 회수 후 다시 상신 → QA 중간 승인 → Director 최종 승인
    await loginAt(page, 'engineer', `/pdm/eco?scope=${scope.id}&eco=${ecoId}`);
    await expect(page.getByTestId('pdm-eco-edit-form')).toBeVisible();
    await expectDraftItem();
    await expect(page.getByTestId('pdm-eco-submit-btn')).toBeEnabled();
    await submitEcoToApprovers();
    const thirdApproval = await findPendingEcoApproval(request, 'mine', 'qa', scope.id, ecoId);
    await loginAt(page, 'qa', `/approvals?box=mine&id=${thirdApproval.id}`);
    await page.getByTestId('approval-comment-input').fill('QA 1단계 승인');
    const qaApprove = page.waitForResponse(
      (res) => res.request().method() === 'POST' && /\/approvals\/[^/]+\/approve$/.test(new URL(res.url()).pathname),
    );
    await page.getByTestId('approve-approval-btn').click();
    expect((await qaApprove).status()).toBe(200);
    await expect(page.getByTestId('approval-detail')).toContainText('결재 대기');

    const ecoAfterIntermediate = (await (
      await request.get(`/api/v1/pdm/scopes/${scope.id}/ecos/${ecoId}`, { headers: { 'X-Demo-User': 'engineer' } })
    ).json()) as { item: Eco };
    expect(ecoAfterIntermediate.item.status).toBe('IN_REVIEW');
    expect(ecoAfterIntermediate.item.ecnId).toBeNull();

    await loginAt(page, 'director', `/approvals?box=mine&id=${thirdApproval.id}`);
    await page.getByTestId('approval-comment-input').fill('최종 승인');
    const finalApprove = page.waitForResponse(
      (res) => res.request().method() === 'POST' && /\/approvals\/[^/]+\/approve$/.test(new URL(res.url()).pathname),
    );
    await page.getByTestId('approve-approval-btn').click();
    expect((await finalApprove).status()).toBe(200);
    await expect(page.getByTestId('approval-detail')).toContainText('승인됨');

    const ecoAfterFinal = (await (
      await request.get(`/api/v1/pdm/scopes/${scope.id}/ecos/${ecoId}`, { headers: { 'X-Demo-User': 'pm' } })
    ).json()) as { item: Eco };
    expect(ecoAfterFinal.item.status).toBe('RELEASED');
    expect(ecoAfterFinal.item.ecnId).toBeTruthy();

    const ecnsRes = await request.get(`/api/v1/pdm/scopes/${scope.id}/ecns`, { headers: { 'X-Demo-User': 'pm' } });
    expect(ecnsRes.ok()).toBeTruthy();
    const ecns = ((await ecnsRes.json()) as { items: Ecn[] }).items.filter((ecn) => ecn.ecoId === ecoId);
    expect(ecns).toHaveLength(1);
    expect(ecns[0].id).toBe(ecoAfterFinal.item.ecnId);
    expect(ecns[0].number).toBe(`ECN-${ecoNumber}`);
    expect(ecns[0].items).toHaveLength(1);
    expect(ecns[0].items[0].number).toBe(part.number);
    expect(ecoAfterFinal.item.items).toHaveLength(1);
    expect(ecoAfterFinal.item.items[0].number).toBe(part.number);
    expect(ecoAfterFinal.item.items[0].name).toBe(part.name);

    // 발행 ECO와 ECN을 실제 화면에서 확인하고 캡처한다.
    await loginAt(page, 'pm', `/pdm/eco?scope=${scope.id}&eco=${ecoId}`);
    await expect(page.getByTestId('pdm-eco-detail')).toContainText('발행 완료');
    await expect(page.getByTestId('pdm-eco-ecn-link')).toBeVisible();
    await captureScreen(page, 'pdm-eco-released.png');
    await page.getByTestId('pdm-eco-ecn-link').click();
    await expect(page).toHaveURL(new RegExp(`ecn=${ecns[0].id}`));
    await expect(page.getByTestId('pdm-ecn-detail')).toContainText(ecns[0].number);
    await expect(page.getByTestId('pdm-ecn-items')).toContainText(part.number);
    await expect(page.getByTestId('pdm-ecn-items')).toContainText(partRevisionLabel);
    await expect(page.getByTestId('pdm-ecn-items')).toContainText('발행됨');
    await captureScreen(page, 'pdm-ecn.png');

    const partDetailRes = await request.get(`/api/v1/pdm/scopes/${scope.id}/parts/${part.id}`, {
      headers: { 'X-Demo-User': 'pm' },
    });
    expect(partDetailRes.ok()).toBeTruthy();
    const partDetail = (await partDetailRes.json()) as { scopeVersion: number; item: Part };
    expect(partDetail.item.revision.state).toBe('RELEASED');

    // 발행본 불변: API PUT 거부 + UI 읽기 전용
    const mutateRes = await request.put(`/api/v1/pdm/scopes/${scope.id}/parts/${part.id}`, {
      headers: { 'X-Demo-User': 'engineer', 'If-Match': `"${partDetail.scopeVersion}"` },
      data: { name: '발행 후 변경 시도', description: null, unit: 'EA' },
    });
    expect(mutateRes.status()).toBe(409);
    const mutateBody = (await mutateRes.json()) as { code: string };
    expect(mutateBody.code).toBe('INVALID_TRANSITION');

    await loginAt(page, 'engineer', `/pdm/parts?scope=${scope.id}&part=${part.id}`);
    await expect(page.getByTestId('pdm-part-readonly-reason')).toContainText('발행된 개정은 편집할 수 없습니다');
    await expect(page.getByTestId('pdm-part-edit-form')).toHaveCount(0);
    tracker.assertClean();
  });

  test('E2E-04 사용자 전환과 충돌 복구', async ({ browser, request }) => {
    const users = await fetchDemoUsers(request);
    const scope = await createScope(request, users);
    const { part } = await createPartApi(request, scope.id, scope.version, 'engineer', `P-${uniqueProjectCode('C')}`, '충돌 시험 품목');
    const partUrl = `/pdm/parts?scope=${scope.id}&part=${part.id}`;

    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();
    const trackerA = attachRuntimeErrorTracker(pageA);
    const trackerB = attachRuntimeErrorTracker(pageB);

    try {
      await loginAt(pageA, 'engineer', partUrl);
      await loginAt(pageB, 'engineer', partUrl);
      await expect(pageA.getByTestId('pdm-part-edit-form')).toBeVisible();
      await expect(pageB.getByTestId('pdm-part-edit-form')).toBeVisible();

      await pageA.getByTestId('pdm-part-edit-name').fill('A가 먼저 저장한 이름');
      const saveAPromise = pageA.waitForResponse(
        (res) => res.request().method() === 'PUT' && /\/parts\/[^/]+$/.test(new URL(res.url()).pathname),
      );
      await pageA.getByTestId('pdm-part-save-btn').click();
      expect((await saveAPromise).status()).toBe(200);
      await expect(pageA.getByTestId('pdm-part-edit-name')).toHaveValue('A가 먼저 저장한 이름');

      await pageB.getByTestId('pdm-part-edit-name').fill('B가 충돌 후 유지할 이름');
      const saveBPromise = pageB.waitForResponse(
        (res) => res.request().method() === 'PUT' && /\/parts\/[^/]+$/.test(new URL(res.url()).pathname),
      );
      await pageB.getByTestId('pdm-part-save-btn').click();
      expect((await saveBPromise).status()).toBe(409);
      await expect(pageB.getByTestId('pdm-conflict-notice')).toBeVisible();
      await expect(pageB.getByTestId('pdm-conflict-notice')).toContainText('409 STALE_VERSION');
      await expect(pageB.getByTestId('pdm-part-edit-name')).toHaveValue('B가 충돌 후 유지할 이름');
      await expect(pageB.getByTestId('pdm-part-dirty-indicator')).toBeVisible();
      await captureScreen(pageB, 'pdm-part-conflict.png');

      // 최신본 재조회 후 사용자가 rebase를 골라야만 다시 저장된다.
      await pageB.getByTestId('pdm-conflict-reload-btn').click();
      await expect(pageB.getByTestId('pdm-part-edit-name')).toHaveValue('B가 충돌 후 유지할 이름');
      await expect(pageB.getByTestId('pdm-conflict-rebase-btn')).toBeEnabled();
      await pageB.getByTestId('pdm-conflict-rebase-btn').click();
      await expect(pageB.getByTestId('pdm-conflict-notice')).toHaveCount(0);
      await expect(pageB.getByTestId('pdm-part-edit-name')).toHaveValue('B가 충돌 후 유지할 이름');

      const saveBPromise2 = pageB.waitForResponse(
        (res) => res.request().method() === 'PUT' && /\/parts\/[^/]+$/.test(new URL(res.url()).pathname),
      );
      await pageB.getByTestId('pdm-part-save-btn').click();
      expect((await saveBPromise2).status()).toBe(200);
      await expect(pageB.getByTestId('pdm-part-dirty-indicator')).toHaveCount(0);

      const afterResolve = (await (
        await request.get(`/api/v1/pdm/scopes/${scope.id}/parts/${part.id}`, { headers: { 'X-Demo-User': 'pm' } })
      ).json()) as { item: Part };
      expect(afterResolve.item.name).toBe('B가 충돌 후 유지할 이름');
      expect(afterResolve.item.revision.state).toBe('IN_WORK');

      // 사용자 전환: 편집 중 초안·선택이 남지 않고 이전 사용자의 데이터가 사라진다.
      await pageA.getByTestId('pdm-part-edit-name').fill('저장하지 않은 초안');
      await pageA.getByTestId('demo-user-select').selectOption('viewer');
      await pageA.getByTestId('unsaved-leave-btn').click();
      await waitForFontsAndIdle(pageA);
      await expect(pageA).not.toHaveURL(/part=/);
      await expect(pageA.getByText('품목을 선택하세요.')).toBeVisible();
      await expect(pageA.getByTestId('pdm-part-readonly-note')).toContainText('VIEWER');
      await expect(pageA.getByTestId('pdm-open-create-part-btn')).toBeDisabled();
      await expect(pageA.getByTestId('pdm-part-edit-form')).toHaveCount(0);

      await pageA.getByTestId(`pdm-part-row-${part.id}`).click();
      await expect(pageA.getByTestId('pdm-part-readonly-reason')).toContainText('편집 역할이 아닙니다');
      await expect(pageA.getByTestId('pdm-part-edit-form')).toHaveCount(0);
      await expect(pageA.getByText('저장하지 않은 초안')).toHaveCount(0);

      trackerA.assertClean();
      trackerB.assertClean();
    } finally {
      await ctxA.close();
      await ctxB.close();
    }
  });

  test('E2E-05 빈 화면·오류·정상·좁은 화면 캡처', async ({ page, request }) => {
    fs.mkdirSync(PDM_VISUAL_DIR, { recursive: true });
    const tracker = attachRuntimeErrorTracker(page);
    const users = await fetchDemoUsers(request);
    const mainScope = await createScope(request, users);
    const emptyScope = await createScope(request, users);

    const rootPart = await createPartApi(request, mainScope.id, mainScope.version, 'pm', `P-${uniqueProjectCode('R')}`, '캡처 루트 품목');
    const childPart = await createPartApi(request, mainScope.id, rootPart.version, 'pm', `P-${uniqueProjectCode('L')}`, '캡처 자품목');
    const createdBom = await createBomApi(request, mainScope.id, childPart.version, 'pm', rootPart.part);
    const bom = createdBom.bom;
    const putRes = await request.put(`/api/v1/pdm/scopes/${mainScope.id}/boms/${bom.id}`, {
      headers: { 'X-Demo-User': 'pm', 'If-Match': `"${createdBom.version}"` },
      data: {
        rootPartRevisionId: rootPart.part.revision.revisionId,
        lines: [
          {
            sortNo: 10,
            childPartId: childPart.part.id,
            childPartRevisionId: childPart.part.revision.revisionId,
            quantity: '2',
            unit: 'EA',
            note: null,
          },
        ],
      },
    });
    expect(putRes.ok(), await putRes.text()).toBeTruthy();

    await page.setViewportSize({ width: 1440, height: 900 });
    await loginAt(page, 'pm', `/pdm/parts?scope=${mainScope.id}&part=${rootPart.part.id}`);
    await expect(page.getByTestId('pdm-part-edit-form')).toBeVisible();
    await assertNoPageHorizontalOverflow(page);
    await waitForFontsAndIdle(page);
    await page.screenshot({ path: path.join(PDM_VISUAL_DIR, 'pdm-normal.png'), fullPage: true });

    await page.goto(`/pdm/parts?scope=${emptyScope.id}`);
    await waitForFontsAndIdle(page);
    await expect(page.getByText('등록된 품목이 없습니다.')).toBeVisible();
    await assertNoPageHorizontalOverflow(page);
    await page.screenshot({ path: path.join(PDM_VISUAL_DIR, 'pdm-empty.png'), fullPage: true });

    await page.goto(`/pdm/parts?scope=${mainScope.id}&part=${rootPart.part.id}&revision=missing-rev`);
    await waitForFontsAndIdle(page);
    await expect(page.getByTestId('pdm-part-fixed-revision-error')).toBeVisible();
    await assertNoPageHorizontalOverflow(page);
    await page.screenshot({ path: path.join(PDM_VISUAL_DIR, 'pdm-error.png'), fullPage: true });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/pdm/bom?scope=${mainScope.id}&bom=${bom.id}`);
    await waitForFontsAndIdle(page);
    await expect(page.getByTestId('pdm-bom-container')).toBeVisible();
    await expect(page.getByTestId('pdm-bom-container')).toContainText(rootPart.part.number);
    await assertNoPageHorizontalOverflow(page);
    await page.screenshot({ path: path.join(PDM_VISUAL_DIR, 'pdm-narrow.png'), fullPage: true });

    tracker.assertClean();
  });
});
