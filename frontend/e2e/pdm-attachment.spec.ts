import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import type { PdmDocument, PdmScope } from '../src/api/types';
import {
  attachRuntimeErrorTracker,
  fetchDemoUsers,
  switchDemoUser,
  uniqueProjectCode,
  waitForFontsAndIdle,
} from './helpers';

/** 빈 쪽 하나짜리 PDF. label로 본문을 구분한다. */
function pdf(label: string): Buffer {
  return Buffer.from(
    `%PDF-1.4\n% ${label}\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n` +
      '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
  );
}

/** 범위 쓰기를 순서대로 보내며 마지막 scopeVersion을 들고 있는다. */
async function seed(request: APIRequestContext) {
  const users = await fetchDemoUsers(request);
  const created = await request.post('/api/v1/pdm/scopes', {
    headers: { 'X-Demo-User': 'pm' },
    data: { code: uniqueProjectCode('PDF'), name: 'PDF 첨부 E2E' },
  });
  expect(created.status(), await created.text()).toBe(201);
  const scope = (await created.json()) as PdmScope;
  const base = `/api/v1/pdm/scopes/${scope.id}`;
  let version = scope.scopeVersion;
  const headers = (login: string) => ({ 'X-Demo-User': login, 'If-Match': `"${version}"` });
  const accept = async <T>(response: Awaited<ReturnType<APIRequestContext['post']>>): Promise<T> => {
    expect(response.ok(), await response.text()).toBeTruthy();
    const body = (await response.json()) as { scopeVersion: number; result: T };
    version = body.scopeVersion;
    return body.result;
  };
  for (const [login, role] of [
    ['engineer', 'EDITOR'],
    ['viewer', 'VIEWER'],
  ] as const) {
    await accept(await request.put(`${base}/members/${users[login].id}`, { headers: headers('pm'), data: { role } }));
  }
  const checkin = async (documentId: string, name: string, buffer: Buffer) => {
    await accept(await request.post(`${base}/documents/${documentId}/checkout`, { headers: headers('engineer') }));
    return accept<PdmDocument>(
      await request.post(`${base}/documents/${documentId}/checkin`, {
        headers: headers('engineer'),
        multipart: { file: { name, mimeType: 'application/pdf', buffer } },
      }),
    );
  };
  const part = await accept<{ id: string }>(
    await request.post(`${base}/parts`, { headers: headers('engineer'), data: { number: 'P-PDF', name: '첨부 대상', unit: 'EA' } }),
  );
  const document = await accept<PdmDocument>(
    await request.post(`${base}/documents`, { headers: headers('engineer'), data: { number: 'DOC-PDF', title: '조립 도면' } }),
  );
  const first = await checkin(document.id, 'assembly.pdf', pdf('v1'));
  /** 화면에서 쓴 뒤에는 최신 scopeVersion을 다시 읽어야 한다. */
  const sync = async () => {
    const response = await request.get(base, { headers: { 'X-Demo-User': 'pm' } });
    version = ((await response.json()) as PdmScope).scopeVersion;
  };
  return { scope, base, part, document, first, checkin, sync };
}

async function openAttachments(page: Page, login: string, url: string): Promise<void> {
  await page.goto('/dashboard');
  await switchDemoUser(page, login);
  await page.goto(url);
  await page.getByTestId('pdm-part-attachments-open').click();
  await waitForFontsAndIdle(page);
}

async function downloadBytes(page: Page, testId: string): Promise<{ name: string; bytes: Buffer }> {
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId(testId).click()]);
  const chunks: Buffer[] = [];
  for await (const chunk of await download.createReadStream()) chunks.push(chunk as Buffer);
  return { name: download.suggestedFilename(), bytes: Buffer.concat(chunks) };
}

test('E2E-06 Vault PDF 연결 → 미리보기·다운로드 → 문서 개정 뒤 고정 → 품목 새 반복 복사 → 해제', async ({ page, request }) => {
  const tracker = attachRuntimeErrorTracker(page);
  const data = await seed(request);
  const partUrl = `/pdm/parts?scope=${data.scope.id}&part=${data.part.id}`;

  await openAttachments(page, 'engineer', partUrl);
  await expect(page.getByText('첨부한 PDF가 없습니다.')).toBeVisible();
  await page.getByTestId('pdm-part-attachment-document').selectOption(data.document.id);
  await page.getByTestId('pdm-part-attachment-revision').selectOption(data.first.latestRevisionId);
  await page.getByTestId('pdm-part-attachment-link-btn').click();

  const list = page.getByTestId('pdm-part-attachment-list');
  await expect(list).toContainText('DOC-PDF A.1');
  await expect(list).toContainText('PDF 미발행');
  await expect(list).toContainText(data.first.file!.sha256);

  // 미리보기는 인증 fetch 뒤의 Blob URL만 쓴다.
  const preview = list.locator('[data-testid^="pdm-part-attachment-preview-"]');
  const [response] = await Promise.all([
    page.waitForResponse((res) => /\/attachments\/[^/]+\/content\?disposition=inline$/.test(res.url())),
    preview.click(),
  ]);
  expect(response.status()).toBe(200);
  expect(response.headers()['content-type']).toBe('application/pdf');
  expect(response.headers()['x-content-type-options']).toBe('nosniff');
  expect(response.headers()['cache-control']).toBe('private, no-store');
  await expect(page.getByTestId('pdm-part-attachment-preview-frame')).toHaveAttribute('src', /^blob:/);
  await page.getByRole('button', { name: '모달 닫기' }).click();
  await expect(page.getByTestId('pdm-part-attachment-preview-frame')).toHaveCount(0);

  // 문서가 새 반복을 만들어도 첨부는 A.1 파일 그대로다.
  await data.sync();
  await data.checkin(data.document.id, 'assembly-v2.pdf', pdf('v2'));
  await page.reload();
  await page.getByTestId('pdm-part-attachments-open').click();
  await expect(list).toContainText('DOC-PDF A.1');
  await expect(list).toContainText('assembly.pdf');
  const downloadId = await list.locator('[data-testid^="pdm-part-attachment-download-"]').getAttribute('data-testid');
  const downloaded = await downloadBytes(page, downloadId!);
  expect(downloaded.name).toBe('assembly.pdf');
  expect(downloaded.bytes.equals(pdf('v1'))).toBeTruthy();

  await page.getByTestId('pdm-part-new-iteration-btn').click();
  await page.getByTestId('pdm-part-revision-confirm').click();
  await expect(page.getByTestId('pdm-part-revisions-list')).toContainText('A.2');
  // 열어 둔 첨부 영역은 새 반복의 복사된 연결을 바로 보여 준다.
  await expect(list).toContainText('DOC-PDF A.1');
  await list.locator('[data-testid^="pdm-part-attachment-unlink-"]').click();
  await expect(page.getByText('첨부한 PDF가 없습니다.')).toBeVisible();

  // 해제는 연결만 지운다. 이전 품목 개정의 첨부와 문서 파일은 남고, 조회자는 바꿀 수 없다.
  const content = await request.get(
    `${data.base}/documents/${data.document.id}/revisions/${data.first.latestRevisionId}/content`,
    { headers: { 'X-Demo-User': 'viewer' } },
  );
  expect(content.status()).toBe(200);
  const revisions = await request.get(`${data.base}/parts/${data.part.id}/revisions`, { headers: { 'X-Demo-User': 'viewer' } });
  const oldest = ((await revisions.json()) as { items: { revisionId: string }[] }).items.at(-1)!;
  await openAttachments(page, 'viewer', `${partUrl}&revision=${oldest.revisionId}`);
  await expect(list).toContainText('DOC-PDF A.1');
  await expect(page.getByTestId('pdm-part-attachment-link-form')).toHaveCount(0);
  await expect(list.locator('[data-testid^="pdm-part-attachment-unlink-"]')).toHaveCount(0);
  tracker.assertClean();
});
