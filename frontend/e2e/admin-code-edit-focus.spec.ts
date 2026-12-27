import { expect, test, type APIRequestContext, type Page, type Route } from '@playwright/test';
import type { CodeItem, ItemInput } from '../src/api/codes';
import { assertNoPageHorizontalOverflow, attachRuntimeErrorTracker, uniqueProjectCode, waitForFontsAndIdle } from './helpers';

const ADMIN = { 'X-Demo-User': 'admin' };
const START: ItemInput = { code: 'RED', nameKo: '빨강', nameEn: 'Red', sortOrder: 10, extraJson: null, active: true };

let groupCode: string;
const itemsUrl = () => `/api/v1/admin/code-groups/${groupCode}/items`;

async function readItem(request: APIRequestContext): Promise<CodeItem> {
  const res = await request.get(itemsUrl(), { headers: ADMIN });
  expect(res.ok(), await res.text()).toBeTruthy();
  const { items } = (await res.json()) as { items: CodeItem[] };
  expect(items).toHaveLength(1);
  return items[0];
}

/** 다른 관리자가 먼저 저장한다. */
async function rivalSave(request: APIRequestContext, over: Partial<ItemInput>): Promise<void> {
  const { id, version, code, nameKo, nameEn, sortOrder, extraJson, active } = await readItem(request);
  const res = await request.put(`${itemsUrl()}/${id}`, {
    headers: { ...ADMIN, 'If-Match': `"${version}"` },
    data: { code, nameKo, nameEn, sortOrder, extraJson, active, ...over },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
}

// 그룹마다 코드가 달라 다른 테스트나 앞선 실행의 자료와 섞이지 않는다.
test.beforeEach(async ({ request }) => {
  groupCode = uniqueProjectCode('ZFOCUS');
  const group = await request.post('/api/v1/admin/code-groups', {
    headers: ADMIN,
    data: { code: groupCode, nameKo: '초점 확인', nameEn: 'Focus check', description: null, active: true },
  });
  expect(group.ok(), await group.text()).toBeTruthy();
  const item = await request.post(itemsUrl(), { headers: ADMIN, data: START });
  expect(item.ok(), await item.text()).toBeTruthy();
});

const field = (page: Page, name: string) => page.getByTestId(`code-editor-${name}`);
const messages = (page: Page) => page.getByTestId('code-editor-messages');
const latest = (page: Page) => page.getByTestId('code-editor-latest');
const reload = (page: Page) => page.getByTestId('stale-reload-btn');

/** End 키는 macOS에서 커서를 옮기지 않는다. */
async function caretToEnd(page: Page, name: string): Promise<void> {
  await field(page, name).press('ControlOrMeta+a');
  await page.keyboard.press('ArrowRight');
}

async function openEditor(page: Page): Promise<string[]> {
  const puts: string[] = [];
  page.on('request', (req) => {
    if (req.method() === 'PUT') puts.push(req.headers()['if-match']);
  });
  await page.addInitScript(() => sessionStorage.setItem('plm_studio_demo_user', 'admin'));
  await page.goto('/admin/codes');
  await page.getByTestId(`code-group-${groupCode}`).click();
  await page.getByTestId('code-item-edit-RED').click();
  await expect(page.getByTestId('code-editor-modal')).toBeVisible();
  await waitForFontsAndIdle(page);
  return puts;
}

async function saveIntoConflict(page: Page): Promise<void> {
  await field(page, 'nameEn').press('Enter');
  await expect(page.getByTestId('stale-version-banner')).toBeVisible();
  await expect(messages(page)).toBeFocused();
}

/** 다음 항목 재조회를 붙잡는다. 글자 수로 순서를 정해 시간에 기대지 않는다. */
async function holdItems(page: Page): Promise<{ arrived: Promise<void>; release: (fail?: boolean) => Promise<void> }> {
  let caught!: (route: Route) => void;
  const held = new Promise<Route>((resolve) => (caught = resolve));
  await page.route(`**${itemsUrl()}`, (route) => caught(route), { times: 1 });
  return {
    arrived: held.then(() => undefined),
    release: async (fail = false) => {
      const route = await held;
      await (fail ? route.abort() : route.continue());
    },
  };
}

/** 키보드로 재조회를 시작하고 요청이 나갈 때까지 기다린다. */
async function startReload(page: Page) {
  const hold = await holdItems(page);
  await reload(page).press('Enter');
  await hold.arrived;
  return hold;
}

for (const locale of ['ko', 'en'] as const) {
  for (const width of [1440, 375]) {
    test(`E2E 충돌 뒤 다시 읽는 동안 치던 이름이 끊기지 않고 제 칸에 저장된다 (${locale} 메뉴, ${width}px)`, async ({ page, request }) => {
      const errors = attachRuntimeErrorTracker(page);
      await page.setViewportSize({ width, height: 900 });
      await page.addInitScript((code) => localStorage.setItem('plm_studio_locale', code), locale);
      const puts = await openEditor(page);
      await expect(page.locator('html')).toHaveAttribute('lang', locale);
      await rivalSave(request, { nameKo: '상대 이름', nameEn: 'Rival', sortOrder: 70 });
      await saveIntoConflict(page);

      const hold = await startReload(page);
      await field(page, 'nameKo').click();
      await page.keyboard.press('ControlOrMeta+a');
      await page.keyboard.type('내가 고친 ');
      await hold.release();
      await expect(latest(page)).toContainText('다른 사용자가 저장한 한국어 이름: 상대 이름');
      await expect(field(page, 'nameKo')).toBeFocused();
      // 도구는 한글을 키 입력 없이 넣어 잃은 초점을 되돌리므로, 응답 뒤에는 실제 키 입력이 나는 글자를 친다.
      await page.keyboard.type('Korean name');
      await page.keyboard.press('Tab');
      await expect(field(page, 'nameEn')).toBeFocused();
      await page.keyboard.type('My English Name');
      await assertNoPageHorizontalOverflow(page);
      expect(puts).toHaveLength(1);
      await page.keyboard.press('Enter');

      await expect(page.getByTestId('code-editor-modal')).toHaveCount(0);
      const row = page.getByTestId('code-item-row-RED');
      await expect(row).toContainText('내가 고친 Korean name');
      await expect(row).toContainText('My English Name');
      expect(puts).toEqual(['"0"', '"1"']);
      expect(await readItem(request)).toMatchObject({
        ...START, nameKo: '내가 고친 Korean name', nameEn: 'My English Name', sortOrder: 70, version: 2,
      });
      errors.assertClean();
    });
  }
}

for (const name of ['code', 'nameEn', 'sortOrder'] as const) {
  test(`E2E 다시 읽는 동안 Tab으로 고른 ${name} 칸은 값이 최신으로 바뀌어도 새로 친 값만 남는다`, async ({ page, request }) => {
    const puts = await openEditor(page);
    const rival = { code: 'RIVAL', nameEn: 'Rival', sortOrder: 70 };
    await rivalSave(request, rival);
    await saveIntoConflict(page);
    const hold = await startReload(page);
    const order = ['code', 'nameKo', 'nameEn', 'sortOrder'];
    for (let i = 0; i <= order.indexOf(name); i += 1) await page.keyboard.press('Tab');
    await expect(field(page, name)).toBeFocused();
    await hold.release();
    await expect(field(page, name)).toHaveValue(String(rival[name]));
    await expect(latest(page)).toBeVisible();
    await expect(field(page, name)).toBeFocused();
    const mine = { code: 'MINE', nameEn: 'Mine', sortOrder: 33 }[name];
    await page.keyboard.type(String(mine));
    await expect(field(page, name)).toHaveValue(String(mine));
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('code-editor-modal')).toHaveCount(0);
    expect(puts).toEqual(['"0"', '"1"']);
    expect(await readItem(request)).toMatchObject({ ...START, ...rival, [name]: mine, version: 2 });
  });
}

test('E2E 기다리기만 했거나 창의 빈 곳을 눌렀으면 안내로 초점을 옮기고 Tab은 첫 칸으로 간다', async ({ page, request }) => {
  await openEditor(page);
  await rivalSave(request, { nameKo: '상대 1' });
  await saveIntoConflict(page);
  await (await startReload(page)).release();
  await expect(latest(page)).toBeVisible();
  await expect(messages(page)).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(field(page, 'code')).toBeFocused();

  await rivalSave(request, { nameKo: '상대 2' });
  await saveIntoConflict(page);
  const hold = await startReload(page);
  await page.getByRole('heading', { name: '코드 항목 수정' }).click();
  await expect(reload(page)).not.toBeFocused();
  await hold.release();
  await expect(latest(page)).toBeVisible();
  await expect(messages(page)).toBeFocused();
});

test('E2E 다시 읽기 실패와 두 번째 충돌에서도 치던 칸을 지키고 확인한 버전으로만 저장한다', async ({ page, request }) => {
  const puts = await openEditor(page);
  await rivalSave(request, { nameKo: '상대 1' });
  await saveIntoConflict(page);

  let hold = await startReload(page);
  await field(page, 'nameKo').fill('');
  await page.keyboard.type('초');
  await hold.release(true);
  await expect(messages(page).getByTestId('api-error-banner')).toBeVisible();
  await expect(field(page, 'nameKo')).toBeFocused();
  await page.keyboard.type('안');
  await page.keyboard.press('Enter');
  expect(puts).toHaveLength(1);

  hold = await startReload(page);
  await caretToEnd(page, 'nameKo');
  await page.keyboard.type(' 유');
  await hold.release();
  await expect(latest(page)).toContainText('상대 1');
  await page.keyboard.type('지');
  await expect(field(page, 'nameKo')).toHaveValue('초안 유지');

  await rivalSave(request, { nameKo: '상대 2', nameEn: 'Rival 2' });
  await saveIntoConflict(page);
  expect(puts).toHaveLength(2);
  hold = await startReload(page);
  await caretToEnd(page, 'nameKo');
  await page.keyboard.type(' 끝');
  await hold.release();
  await expect(latest(page)).toContainText('상대 2');
  await page.keyboard.type('.');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('code-editor-modal')).toHaveCount(0);
  expect(puts).toEqual(['"0"', '"1"', '"2"']);
  expect(await readItem(request)).toMatchObject({ ...START, nameKo: '초안 유지 끝.', nameEn: 'Rival 2', version: 3 });
});

test('E2E 다시 읽는 중에 창을 닫고 다른 창을 열면 늦은 응답이 초점과 값을 바꾸지 않는다', async ({ page, request }) => {
  const puts = await openEditor(page);
  await rivalSave(request, { nameKo: '상대 이름' });
  await saveIntoConflict(page);
  const hold = await startReload(page);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('code-item-edit-RED')).toBeFocused();
  await page.getByTestId('code-item-create-btn').press('Enter');
  await field(page, 'nameKo').click();
  await page.keyboard.type('새 ');
  await hold.release();
  await expect(page.getByTestId('code-item-row-RED')).toContainText('상대 이름');
  await expect(field(page, 'nameKo')).toBeFocused();
  await page.keyboard.type('항목');
  await expect(field(page, 'nameKo')).toHaveValue('새 항목');
  await expect(messages(page)).toBeEmpty();
  expect(puts).toHaveLength(1);
});
