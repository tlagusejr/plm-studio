import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import type { Approval, Eco, Part, PdmDocument } from '../src/api/types';
import {
  assertNoPageHorizontalOverflow,
  attachRuntimeErrorTracker,
  fetchDemoUsers,
  switchDemoUser,
  uniqueProjectCode,
  waitForFontsAndIdle,
} from './helpers';

/** 이 테스트만 쓰는 범위와 품목·문서. 쓰기마다 최신 scopeVersion을 읽어 보내므로 다른 곳에서 먼저 바꾼 상황도 이것으로 만든다. */
async function seed(request: APIRequestContext) {
  const users = await fetchDemoUsers(request);
  const created = await request.post('/api/v1/pdm/scopes', {
    headers: { 'X-Demo-User': 'pm' },
    data: { code: uniqueProjectCode('REVC'), name: `개정 충돌 E2E 범위 ${uniqueProjectCode('S')}` },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  const base = `/api/v1/pdm/scopes/${id}`;
  const read = async <T>(suffix: string): Promise<T> => {
    const res = await request.get(`${base}${suffix}`, { headers: { 'X-Demo-User': 'pm' } });
    expect(res.ok(), await res.text()).toBeTruthy();
    return (await res.json()) as T;
  };
  const write = async <T>(
    method: 'post' | 'put',
    suffix: string,
    login: string,
    body: Parameters<APIRequestContext['post']>[1] = {},
  ): Promise<T> => {
    const { scopeVersion } = await read<{ scopeVersion: number }>('');
    const res = await request[method](`${base}${suffix}`, {
      ...body,
      headers: { 'X-Demo-User': login, 'If-Match': `"${scopeVersion}"` },
    });
    expect(res.ok(), `${method} ${suffix}: ${await res.text()}`).toBeTruthy();
    return ((await res.json()) as { result: T }).result;
  };
  for (const [login, role] of [
    ['engineer', 'EDITOR'],
    ['qa', 'APPROVER'],
  ] as const) {
    await write('put', `/members/${users[login].id}`, 'pm', { data: { role } });
  }
  const addPart = (login: string) =>
    write<Part>('post', '/parts', login, { data: { number: `P-${uniqueProjectCode('P')}`, name: '개정 충돌 품목', unit: 'EA' } });
  const part = await addPart('engineer');
  const document = await write<PdmDocument>('post', '/documents', 'engineer', {
    data: { number: `DOC-${uniqueProjectCode('D')}`, title: '개정 충돌 문서' },
  });
  await write('post', `/documents/${document.id}/checkout`, 'engineer');
  await write('post', `/documents/${document.id}/checkin`, 'engineer', {
    multipart: { file: { name: 'spec.txt', mimeType: 'text/plain', buffer: Buffer.from('spec') } },
  });
  /** 품목과 문서의 최신 개정을 ECO 하나로 발행한다. */
  const release = async () => {
    const items = [
      { entityType: 'PART', entityId: part.id, toRevisionId: (await read<{ item: Part }>(`/parts/${part.id}`)).item.latestRevisionId },
      {
        entityType: 'DOCUMENT',
        entityId: document.id,
        toRevisionId: (await read<{ item: PdmDocument }>(`/documents/${document.id}`)).item.latestRevisionId,
      },
    ];
    const eco = await write<Eco>('post', '/ecos', 'engineer', { data: { number: `ECO-${uniqueProjectCode('E')}`, title: '최초 발행' } });
    await write('put', `/ecos/${eco.id}`, 'engineer', { data: { title: '최초 발행', items } });
    const submitted = await write<Eco>('post', `/ecos/${eco.id}/submit`, 'engineer', { data: { approverIds: [users.qa.id] } });
    const path = `/api/v1/approvals/${submitted.lastApprovalId}`;
    const approval = (await (await request.get(path, { headers: { 'X-Demo-User': 'qa' } })).json()) as Approval;
    const approved = await request.post(`${path}/approve`, {
      headers: { 'X-Demo-User': 'qa', 'If-Match': `"${approval.projectVersion}"` },
      data: {},
    });
    expect(approved.ok(), await approved.text()).toBeTruthy();
  };
  return { id, part, document, read, write, addPart, release };
}

/** 키보드로 버튼을 누르고 개정 만들기 응답의 상태를 확인한다. */
async function pressAndExpect(page: Page, testId: string, status: number): Promise<void> {
  const button = page.getByTestId(testId);
  await expect(button).toBeEnabled();
  await button.focus();
  const [response] = await Promise.all([
    page.waitForResponse((res) => res.request().method() === 'POST' && /\/revisions$/.test(new URL(res.url()).pathname)),
    page.keyboard.press('Enter'),
  ]);
  expect(response.status(), await response.text()).toBe(status);
}

for (const width of [1440, 375]) {
  test(`품목과 문서의 개정 창은 버전 충돌 뒤 새로고침 없이 이어 간다 (${width}px)`, async ({ page, request }, testInfo) => {
    const tracker = attachRuntimeErrorTracker(page);
    await page.setViewportSize({ width, height: 900 });
    const data = await seed(request);
    const partUrl = `/pdm/parts?scope=${data.id}&part=${data.part.id}`;
    const capture = async (name: string) => {
      await waitForFontsAndIdle(page);
      await assertNoPageHorizontalOverflow(page);
      await page.screenshot({ path: testInfo.outputPath(`${name}-${width}.png`) });
    };
    /** 창을 열고 메모를 적은 사이 다른 사용자가 범위를 바꾼다. 409 뒤 메모가 남고, 다시 눌러야 만들어진다. */
    const conflictThenCreate = async (kind: 'part' | 'doc', openButton: string) => {
      await page.getByTestId(openButton).click();
      const modal = page.getByTestId(`pdm-${kind}-revision-modal`);
      await modal.getByTestId(`pdm-${kind}-revision-note`).fill('충돌 뒤에도 남을 메모');
      await data.addPart('pm');
      await pressAndExpect(page, `pdm-${kind}-revision-confirm`, 409);
      await expect(modal.getByTestId('stale-version-banner')).toBeVisible();
      await expect(modal.getByTestId(`pdm-${kind}-revision-confirm`)).toBeEnabled();
      await expect(modal.getByTestId(`pdm-${kind}-revision-note`)).toHaveValue('충돌 뒤에도 남을 메모');
      await capture(`${openButton}-conflict`);
      await pressAndExpect(page, `pdm-${kind}-revision-confirm`, 201);
      await expect(modal).toHaveCount(0);
    };

    await page.goto('/dashboard');
    await switchDemoUser(page, 'engineer');
    await page.goto(partUrl);
    await conflictThenCreate('part', 'pdm-part-new-iteration-btn');
    await expect(page.getByTestId('pdm-part-revisions-list')).toContainText('A.2');

    await data.release();
    await page.goto(`/pdm/documents?scope=${data.id}&doc=${data.document.id}`);
    await conflictThenCreate('doc', 'pdm-doc-new-revision-btn');
    await expect(page.getByTestId('pdm-doc-versions-list')).toContainText('B.1');

    // 창을 연 사이 같은 품목의 새 개정이 이미 생겼으면 다시 만들 수 없고, 화면은 그 개정을 보여 준다.
    await page.goto(partUrl);
    await page.getByTestId('pdm-part-new-revision-btn').click();
    await data.write('post', `/parts/${data.part.id}/revisions`, 'engineer', { data: { change: 'NEW_REVISION' } });
    await pressAndExpect(page, 'pdm-part-revision-confirm', 409);
    const modal = page.getByTestId('pdm-part-revision-modal');
    await expect(modal.getByTestId('pdm-part-revision-blocked')).toBeVisible();
    await expect(modal.getByTestId('pdm-part-revision-confirm')).toBeDisabled();
    await expect(modal).toContainText('B.1');
    await capture('pdm-part-new-revision-btn-blocked');
    await page.keyboard.press('Escape');
    await expect(modal).toHaveCount(0);
    await expect(page.getByTestId('pdm-part-new-revision-btn')).toHaveCount(0);
    await expect(page.getByTestId('pdm-part-new-iteration-btn')).toBeEnabled();
    await capture('part-after-blocked');

    const revisions = await data.read<{ items: unknown[] }>(`/parts/${data.part.id}/revisions`);
    expect(revisions.items).toHaveLength(3);
    tracker.assertClean();
  });
}
