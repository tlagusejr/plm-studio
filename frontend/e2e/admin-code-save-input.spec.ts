import { expect, test, type Page, type APIRequestContext } from '@playwright/test';
import type { CodeItem, ItemInput } from '../src/api/codes';
import { uniqueProjectCode, assertNoPageHorizontalOverflow } from './helpers';

const headers = { 'X-Demo-User': 'admin' };
const groups = '/api/v1/admin/code-groups';
const red: ItemInput = { code: 'RED', nameKo: '빨강', nameEn: 'Red', active: true, sortOrder: 10, extraJson: null };
const blue = { ...red, code: 'BLUE', nameKo: '파랑', nameEn: 'Blue', sortOrder: 20 };

async function setup(page: Page, request: APIRequestContext, locale = 'ko') {
  const code = uniqueProjectCode('ZSAVE');
  const group = { code, nameKo: '색상', nameEn: 'Color', description: null, active: true };
  const items = `${groups}/${code}/items`;
  expect((await request.post(groups, { headers, data: group })).ok()).toBeTruthy();
  for (const data of [red, blue]) expect((await request.post(items, { headers, data })).ok()).toBeTruthy();
  const read = async (): Promise<CodeItem[]> => (await (await request.get(items, { headers })).json()).items;
  const before = await read();
  await page.addInitScript((lang) => {
    sessionStorage.setItem('plm_studio_demo_user', 'admin');
    localStorage.setItem('plm_studio_locale', lang);
  }, locale);
  await page.goto('/admin/codes');
  await expect(page.locator('html')).toHaveAttribute('lang', locale);
  await page.getByTestId(`code-group-${code}`).press('Enter');
  await expect(page.getByTestId('code-item-edit-RED')).toBeVisible();
  return { group, items, before, read, url: `${items}/${before[0].id}` };
}

for (const width of [375, 1440]) {
  for (const locale of ['ko', 'en']) {
    for (const status of [200, 409]) {
      for (const delay of [0, 300, 800, 1500]) {
        test(`이름 Enter 뒤 연속 입력은 추가 요청을 보내지 않는다 (${width}px ${locale} ${status} ${delay}ms)`, async ({ page, request }) => {
          await page.setViewportSize({ width, height: 900 });
          const { items, before, read, url } = await setup(page, request, locale);
          const edit = page.getByTestId('code-item-edit-RED');
          await edit.press('Enter');
          const name = page.getByTestId('code-editor-nameKo');
          await name.fill('첫 이름');
          const rival = { ...red, nameKo: '상대 이름' };
          if (status === 409) {
            expect((await request.put(url, { headers: { ...headers, 'If-Match': '"0"' }, data: rival })).ok()).toBeTruthy();
          }
          const calls: string[] = [];
          const bodies: unknown[] = [];
          page.on('request', (req) => {
            const path = new URL(req.url()).pathname;
            if (!path.startsWith(groups)) return;
            calls.push(`${req.method()} ${path}`);
            if (req.method() !== 'GET') bodies.push([req.headers()['if-match'], req.postDataJSON()]);
          });
          if (delay) {
            await page.route(`**${url}`, async (route) => {
              const response = await route.fetch();
              await new Promise((resolve) => setTimeout(resolve, delay));
              await route.fulfill({ response });
            }, { times: 1 });
          }
          const response = page.waitForResponse((res) => res.url().endsWith(url) && res.request().method() === 'PUT');
          await page.keyboard.press('Enter');
          if (!delay) await expect(page.getByTestId(status === 200 ? 'code-notice' : 'stale-version-banner')).toContainText(status === 200 ? '수정' : '최신');
          await page.keyboard.press('Tab');
          await page.keyboard.type('Second Name', { delay: 150 });
          await page.keyboard.press('Tab');
          await page.keyboard.type('30');
          await page.keyboard.press('Enter');
          expect((await response).status()).toBe(status);
          const sent = { ...red, nameKo: '첫 이름' };
          const saved = await read();
          expect.soft(saved).toEqual([{ ...before[0], ...(status === 200 ? sent : rival), version: 1 }, before[1]]);
          expect.soft(bodies).toEqual([['"0"', sent]]);
          expect(calls).toEqual(status === 200 ? [`PUT ${url}`, `GET ${groups}`, `GET ${items}`] : [`PUT ${url}`]);
          await expect(page.getByRole('dialog')).toHaveCount(1);
          const summary = page.getByTestId(status === 200 ? 'code-save-result' : 'code-editor-messages');
          await expect(summary.getByLabel('한국어 이름')).toHaveValue('첫 이름');
          await expect(summary.getByLabel('영어 이름')).toBeFocused();
          await expect(summary.getByLabel('영어 이름')).toHaveValue('Red');
          await assertNoPageHorizontalOverflow(page);
          await page.keyboard.press('Escape');
          await expect(edit).toBeFocused();
        });
      }
    }
  }
}

test('그룹 Enter 저장 중 취소와 중복 제출을 막고 결과를 닫은 뒤 키보드로 상태를 바꾼다', async ({ page, request }) => {
  const { group } = await setup(page, request);
  const url = `${groups}/${group.code}`;
  const edit = page.getByTestId('code-group-edit-btn');
  const toggle = page.getByTestId('code-group-toggle-btn');
  const writes: unknown[] = [];
  page.on('request', (req) => {
    if (req.method() === 'PUT') writes.push(req.postDataJSON());
  });
  await edit.press('Enter');
  await page.keyboard.press('Tab');
  await expect(page.getByTestId('code-editor-nameKo')).toBeFocused();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('First');
  let release!: () => void;
  const hold = new Promise<void>((resolve) => (release = resolve));
  await page.route(`**${url}`, async (route) => {
    await hold;
    await route.continue();
  }, { times: 1 });
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('code-editor-submit')).toBeDisabled();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Tab');
  await page.keyboard.type('Second Name');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('code-editor-nameKo')).toHaveValue('First');
  await expect(page.getByTestId('code-editor-nameEn')).toHaveValue(group.nameEn);
  await expect(page.getByTestId('code-editor-messages').getByLabel('한국어 이름')).toBeFocused();
  release();
  const confirmed = page.getByTestId('code-save-result').getByLabel('한국어 이름');
  await expect(confirmed).toHaveValue('First');
  await expect(confirmed).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(edit).toBeFocused();
  await expect(page.getByTestId('code-group-detail')).toContainText('First');
  await page.keyboard.press('Tab');
  await expect(toggle).toBeFocused();
  await page.keyboard.press('Space');
  await expect(toggle).toHaveText('그룹 재활성화');
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveText('그룹 비활성화');
  expect(writes).toEqual([true, false, true].map((active) => ({ ...group, nameKo: 'First', active })));
});

test('저장 버튼 직접 실행은 목록으로 복귀하며 항목 비활성화와 재활성화가 가능하다', async ({ page, request }) => {
  const { read } = await setup(page, request);
  const edit = page.getByTestId('code-item-edit-RED');
  await edit.press('Enter');
  await page.getByTestId('code-editor-nameKo').fill('직접 저장');
  await page.getByTestId('code-editor-submit').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(edit).toBeFocused();
  await expect(page.getByTestId('code-item-row-RED')).toContainText('직접 저장');
  await page.keyboard.press('Tab');
  const toggle = page.getByTestId('code-item-toggle-RED');
  await expect(toggle).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveText('재활성화');
  await page.keyboard.press('Space');
  await expect(toggle).toHaveText('비활성화');
  expect((await read())[0]).toMatchObject({ ...red, nameKo: '직접 저장', version: 3 });
});

test('중복 코드 오류에서 초안을 고치고 저장 버튼을 키보드로 실행한다', async ({ page, request }) => {
  const { read } = await setup(page, request);
  await page.getByTestId('code-item-edit-RED').press('Enter');
  const code = page.getByTestId('code-editor-code');
  await code.fill('BLUE');
  await page.getByTestId('code-editor-nameKo').press('Enter');
  await expect(page.getByTestId('api-error-banner')).toBeVisible();
  await page.keyboard.press('Tab');
  await page.keyboard.type('Second Name');
  await page.keyboard.press('Tab');
  await page.keyboard.type('30');
  await page.keyboard.press('Enter');
  await expect(code).toHaveValue('BLUE');
  await code.fill('ORANGE');
  await page.getByTestId('code-editor-submit').press('Space');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByTestId('code-item-edit-ORANGE')).toBeFocused();
  expect((await read())[0]).toMatchObject({ ...red, code: 'ORANGE', version: 1 });
});

test('그룹의 충돌 안내에서 두 제출값을 확인한 뒤 명시적으로 최신 값을 불러와 다시 저장한다', async ({ page, request }) => {
  const { group } = await setup(page, request, 'en');
  const url = `${groups}/${group.code}`;
  const calls: string[] = [];
  page.on('request', (req) => {
    if (req.url().endsWith(groups) || req.url().endsWith(url)) calls.push(req.method());
  });
  await page.getByTestId('code-group-edit-btn').press('Enter');
  const name = page.getByTestId('code-editor-nameKo');
  await name.fill('첫 이름');
  const rival = { ...group, nameKo: '다른 이름', nameEn: 'Other' };
  expect((await request.put(url, { headers: { ...headers, 'If-Match': '"0"' }, data: rival })).ok()).toBeTruthy();
  await page.keyboard.press('Enter');
  const messages = page.getByTestId('code-editor-messages');
  await expect(page.getByTestId('stale-version-banner')).toBeVisible();
  await expect(messages).toBeFocused();
  for (const label of ['한국어 이름', '영어 이름']) {
    await page.keyboard.press('Tab');
    const field = messages.getByLabel(label);
    await expect(field).toBeFocused();
    await expect(field).not.toBeEditable();
    await page.keyboard.type('New Name');
    await page.keyboard.press('Enter');
  }
  await page.keyboard.press('Tab');
  await expect(page.getByTestId('stale-reload-btn')).toBeFocused();
  expect(calls).toEqual(['PUT']);
  await page.keyboard.press('Space');
  await expect(page.getByTestId('code-editor-latest')).toContainText('다른 이름');
  await page.keyboard.press('Tab');
  await expect(name).toBeFocused();
  await expect(name).toHaveValue('첫 이름');
  await expect(page.getByTestId('code-editor-nameEn')).toHaveValue('Other');
  await page.keyboard.press('Enter');
  const result = page.getByTestId('code-save-result');
  await expect(result.getByLabel('한국어 이름')).toHaveValue('첫 이름');
  await expect(result.getByLabel('영어 이름')).toHaveValue('Other');
  for (let i = 0; i < 3; i++) await page.keyboard.press('Tab');
  await expect(result.getByRole('button', { name: '목록으로 돌아가기' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('code-group-edit-btn')).toBeFocused();
  await expect(page.getByTestId('code-group-detail')).toContainText('첫 이름');
  expect(calls).toEqual(['PUT', 'GET', 'PUT', 'GET']);
});

// 의도적으로 끊은 응답의 진단만 격리한다. 같은 관리자의 실제 수집 한도는 뒤의 수집 검사에서 사용한다.
async function isolateNetworkReport(page: Page) {
  const endpoint = new URL('/api/v1/client-errors', page.url()).href;
  const reports: { method: string; url: string; kind: string }[] = [];
  await page.route('**/api/v1/client-errors*', async (route) => {
    const req = route.request();
    const report = { method: req.method(), url: req.url(), kind: req.postDataJSON()?.kind };
    reports.push(report);
    if (reports.length !== 1 || report.method !== 'POST' || report.url !== endpoint || report.kind !== 'NETWORK') {
      return route.continue();
    }
    await route.fulfill({ status: 202 });
  });
  return () => expect(reports).toEqual([{ method: 'POST', url: endpoint, kind: 'NETWORK' }]);
}

for (const width of [375, 1440]) {
  for (const locale of ['ko', 'en']) {
    for (const target of ['group', 'item']) {
      for (const create of [false, true]) {
        for (const lost of [true, false]) {
          test(`저장 응답 ${lost ? '유실' : '확인'} — ${target} ${create ? '추가' : '수정'} ${width}px ${locale}`, async ({ page, request }) => {
            await page.setViewportSize({ width, height: 900 });
            const { group, items, url } = await setup(page, request, locale);
            const isGroup = target === 'group';
            const list = isGroup ? groups : items;
            const path = create ? list : isGroup ? `${groups}/${group.code}` : url;
            const code = create ? uniqueProjectCode('ZNEW') : isGroup ? group.code : red.code;
            const nameEn = create ? 'New Name' : isGroup ? group.nameEn : red.nameEn;
            const edit = isGroup ? 'code-group-edit-btn' : 'code-item-edit-RED';
            await page.getByTestId(create ? `code-${target}-create-btn` : edit).press('Enter');
            if (create) {
              await page.getByTestId('code-editor-code').fill(code);
              await page.getByTestId('code-editor-nameEn').fill(nameEn);
            }
            await page.getByTestId('code-editor-nameKo').fill('제출 이름');
            const calls: string[] = [];
            page.on('request', (req) => {
              const pathname = new URL(req.url()).pathname;
              if (pathname.startsWith(groups)) calls.push(`${req.method()} ${pathname}`);
            });
            const checkReport = lost ? await isolateNetworkReport(page) : null;
            let status = 0;
            await page.route(`**${path}`, async (route) => {
              const response = await route.fetch();
              status = response.status();
              if (lost) await route.abort('connectionreset');
              else await route.fulfill({ response });
            }, { times: 1 });
            await page.keyboard.press('Enter');
            const summary = page.getByTestId(lost ? 'code-editor-messages' : 'code-save-result');
            if (lost) await expect(summary.getByRole('alert')).toBeVisible();
            else await expect(summary).toBeVisible();
            await page.keyboard.press('Tab');
            await page.keyboard.type('Second Name');
            await page.keyboard.press('Tab');
            await page.keyboard.type('30');
            await page.keyboard.press('Enter');
            expect(status).toBe(create ? 201 : 200);
            const writes = [`${create ? 'POST' : 'PUT'} ${path}`];
            expect(lost ? calls : calls.filter((call) => !call.startsWith('GET'))).toEqual(writes);
            const stored = await (await request.get(list, { headers })).json();
            expect(stored.items.filter((row: { code: string }) => row.code === code)).toMatchObject([
              { code, nameKo: '제출 이름', nameEn, active: true, version: create ? 0 : 1 },
            ]);
            await expect(summary.getByLabel('한국어 이름')).toHaveValue('제출 이름');
            await expect(summary.getByLabel('영어 이름')).toBeFocused();
            if (lost) {
              await expect(summary).not.toContainText('저장하지 못했습니다');
              await expect(summary.getByRole('alert')).toContainText('저장 결과를 확인할 수 없습니다');
              await expect(summary).toContainText('목록에서 반영 여부를 확인하세요');
              checkReport!();
            } else {
              await expect(summary).toContainText('저장했습니다');
            }
          });
        }
      }
    }
  }
}

test('중복 코드 오류 전후에 내 이름과 상대 비교값을 유지하고 다음 충돌에는 이전 비교를 숨긴다', async ({ page, request }) => {
  const { url } = await setup(page, request);
  const rival = async (version: number, nameKo: string) => {
    const res = await request.put(url, { headers: { ...headers, 'If-Match': `"${version}"` }, data: { ...red, nameKo } });
    expect(res.status()).toBe(200);
  };
  await page.getByTestId('code-item-edit-RED').press('Enter');
  const name = page.getByTestId('code-editor-nameKo');
  const code = page.getByTestId('code-editor-code');
  const messages = page.getByTestId('code-editor-messages');
  const latest = page.getByTestId('code-editor-latest');
  const reload = page.getByTestId('stale-reload-btn');
  await name.fill('내 이름');
  await rival(0, '상대 하나');
  await name.press('Enter');
  await reload.press('Enter');
  await expect(latest).toContainText('상대 하나');
  await code.fill('BLUE');
  await code.press('Enter');
  await expect(messages.getByTestId('api-error-banner')).toBeVisible();
  await expect(messages).toBeFocused();
  await expect(messages).not.toContainText('저장 결과를 확인할 수 없습니다');
  await expect(name).toHaveValue('내 이름');
  await expect(latest).toContainText('상대 하나');
  await messages.getByRole('button', { name: '오류 닫기' }).press('Enter');
  await expect(messages).toBeFocused();
  await expect(latest).toContainText('상대 하나');
  await page.keyboard.press('Tab');
  await expect(code).toBeFocused();
  await code.fill('RED');
  await rival(1, '상대 둘');
  await code.press('Enter');
  await expect(reload).toBeVisible();
  await expect(latest).toHaveCount(0);
  await reload.press('Enter');
  await expect(latest).toContainText('상대 둘');
  await expect(latest).not.toContainText('상대 하나');
  await expect(name).toHaveValue('내 이름');
});

test('저장 버튼으로 보낸 응답이 유실되면 전송값을 유지하고 직접 재시도한 409를 구분한다', async ({ page, request }) => {
  const { url, read } = await setup(page, request);
  const calls: string[] = [];
  page.on('request', (req) => {
    if (new URL(req.url()).pathname.startsWith(groups)) calls.push(req.method());
  });
  await page.getByTestId('code-item-edit-RED').press('Enter');
  const name = page.getByTestId('code-editor-nameKo');
  const submit = page.getByTestId('code-editor-submit');
  const messages = page.getByTestId('code-editor-messages');
  await name.fill('버튼 제출');
  const checkReport = await isolateNetworkReport(page);
  await page.route(`**${url}`, async (route) => {
    await route.fetch();
    await route.abort('connectionreset');
  }, { times: 1 });
  await submit.click();
  await expect(messages).toContainText('저장 결과를 확인할 수 없습니다');
  await expect(messages).not.toContainText('다시 시도하세요');
  await name.fill('새 초안');
  await expect(messages.getByLabel('한국어 이름')).toHaveValue('버튼 제출');
  expect(calls).toEqual(['PUT']);
  await messages.getByRole('button', { name: '오류 닫기' }).press('Enter');
  await expect(name).toBeFocused();
  await submit.press('Space');
  await expect(page.getByTestId('stale-version-banner')).toBeVisible();
  await expect(messages).not.toContainText('저장 결과를 확인할 수 없습니다');
  await expect(name).toHaveValue('새 초안');
  expect(calls).toEqual(['PUT', 'PUT']);
  expect((await read())[0]).toMatchObject({ ...red, nameKo: '버튼 제출', version: 1 });
  checkReport();
});
