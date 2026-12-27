import { expect, test, type APIRequestContext, type Page, type Route } from '@playwright/test';
import type { CodeItem, ItemInput } from '../src/api/codes';
import { assertNoPageHorizontalOverflow, attachRuntimeErrorTracker, uniqueProjectCode, waitForFontsAndIdle } from './helpers';

const ADMIN = { 'X-Demo-User': 'admin' };
const START: ItemInput = { code: 'RED', nameKo: 'Red ko', nameEn: 'Red', sortOrder: 10, extraJson: null, active: true };
/** 최신 응답을 화면에 반영하는 React 작업의 경계. 0은 첫 작업 전이고, 마지막 값에서는 반영이 끝나 있다. */
const BOUNDARIES = [0, 1, 2, 3, 4, 5];

declare global {
  interface Window {
    reactGate: { close: () => void; waiting: () => number; step: () => void; open: () => void };
  }
}

/** React 스케줄러의 작업을 붙잡아 하나씩 실행한다. 작업 사이에 온 키 입력을 시간에 기대지 않고 만든다. */
function installReactGate() {
  const post = MessagePort.prototype.postMessage;
  const queue: Array<() => void> = [];
  let closed = false;
  MessagePort.prototype.postMessage = function (this: MessagePort, ...args: unknown[]) {
    const send = () => Reflect.apply(post, this, args);
    if (closed) queue.push(send);
    else send();
  } as typeof post;
  window.reactGate = {
    close: () => (closed = true),
    waiting: () => queue.length,
    step: () => queue.shift()?.(),
    open: () => {
      closed = false;
      queue.splice(0).forEach((send) => send());
    },
  };
}

const field = (page: Page, name: string) => page.getByTestId(`code-editor-${name}`);
const latest = (page: Page) => page.getByTestId('code-editor-latest');
const itemsUrl = (group: string) => `/api/v1/admin/code-groups/${group}/items`;

async function createGroup(request: APIRequestContext): Promise<string> {
  const group = uniqueProjectCode('ZSELECT');
  const created = await request.post('/api/v1/admin/code-groups', {
    headers: ADMIN,
    data: { code: group, nameKo: '선택 확인', nameEn: 'Selection check', description: null, active: true },
  });
  expect(created.ok(), await created.text()).toBeTruthy();
  const item = await request.post(itemsUrl(group), { headers: ADMIN, data: START });
  expect(item.ok(), await item.text()).toBeTruthy();
  return group;
}

async function readItem(request: APIRequestContext, group: string): Promise<CodeItem> {
  const res = await request.get(itemsUrl(group), { headers: ADMIN });
  expect(res.ok(), await res.text()).toBeTruthy();
  return ((await res.json()) as { items: CodeItem[] }).items[0];
}

/** 다른 관리자가 먼저 저장한다. */
async function rivalSave(request: APIRequestContext, group: string, over: Partial<ItemInput>): Promise<void> {
  const { id, version, code, nameKo, nameEn, sortOrder, extraJson, active } = await readItem(request, group);
  const res = await request.put(`${itemsUrl(group)}/${id}`, {
    headers: { ...ADMIN, 'If-Match': `"${version}"` },
    data: { code, nameKo, nameEn, sortOrder, extraJson, active, ...over },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
}

interface Put {
  version: string;
  body: ItemInput;
}

async function setUp(page: Page): Promise<Put[]> {
  const puts: Put[] = [];
  page.on('request', (req) => {
    if (req.method() === 'PUT') puts.push({ version: req.headers()['if-match'], body: req.postDataJSON() as ItemInput });
  });
  await page.addInitScript(() => sessionStorage.setItem('plm_studio_demo_user', 'admin'));
  await page.addInitScript(installReactGate);
  return puts;
}

async function openEditor(page: Page, group: string): Promise<void> {
  await page.goto('/admin/codes');
  await page.getByTestId(`code-group-${group}`).click();
  await page.getByTestId('code-item-edit-RED').click();
  await expect(page.getByTestId('code-editor-modal')).toBeVisible();
  await waitForFontsAndIdle(page);
}

/** 충돌을 만들고, 재조회 응답을 붙잡은 채 Tab으로 한국어 이름을 전체 선택한다. */
async function selectNameWhileReloading(page: Page, group: string): Promise<() => Promise<void>> {
  await field(page, 'nameEn').press('Enter');
  await expect(page.getByTestId('code-editor-messages')).toBeFocused();
  let caught!: (route: Route) => void;
  const held = new Promise<Route>((resolve) => (caught = resolve));
  await page.route(`**${itemsUrl(group)}`, (route) => caught(route), { times: 1 });
  await page.getByTestId('stale-reload-btn').press('Enter');
  const route = await held;
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(field(page, 'nameKo')).toBeFocused();
  return () => route.continue();
}

/** 응답을 보내고 화면 반영을 `boundary`번째 작업까지만 진행한다. */
async function advance(page: Page, release: () => Promise<void>, boundary: number): Promise<void> {
  await page.evaluate(() => window.reactGate.close());
  await release();
  await page.waitForFunction(() => window.reactGate.waiting() > 0);
  for (let i = 0; i < boundary; i += 1) {
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          window.reactGate.step();
          // 보낸 메시지와 그 뒤의 후속 작업 예약까지 끝난 다음 프레임에서 돌아온다.
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        }),
    );
  }
}

async function finish(page: Page): Promise<void> {
  await page.evaluate(() => window.reactGate.open());
  await expect(latest(page)).toBeVisible();
}

async function saveAndRead(page: Page, request: APIRequestContext, group: string, puts: Put[]): Promise<CodeItem> {
  const before = puts.length;
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('code-editor-modal')).toHaveCount(0);
  expect(puts).toHaveLength(before + 1);
  const saved = await readItem(request, group);
  // 보낸 값과 저장된 값이 같다.
  expect(saved).toMatchObject({ ...puts[before].body });
  return saved;
}

const MOVES: Array<{ title: string; rival: Partial<ItemInput>; act: (page: Page) => Promise<void>; rest: string; saved: Partial<ItemInput> }> = [
  {
    title: 'Tab으로 영어 이름에 옮기면 이름이 두 칸으로 나뉘지 않는다',
    rival: { sortOrder: 70 },
    act: (page) => page.keyboard.press('Tab'),
    rest: 'EnName',
    saved: { nameEn: 'EnName' },
  },
  {
    title: 'Tab으로 옮겨 첫 글자를 치면 이어 친 글자도 영어 이름에 남는다',
    rival: { nameKo: 'Rival ko', nameEn: 'Rival', sortOrder: 70 },
    act: async (page) => {
      await page.keyboard.press('Tab');
      await page.keyboard.type('E');
    },
    rest: 'nName',
    saved: { nameEn: 'EnName' },
  },
  {
    title: '첫 글자를 치면 그 글자를 지우지 않는다',
    rival: { nameKo: 'Rival ko', sortOrder: 70 },
    act: (page) => page.keyboard.type('M'),
    rest: 'ine',
    saved: { nameKo: 'Mine' },
  },
  {
    title: '선택을 풀고 끝으로 가면 다시 전체 선택하지 않는다',
    rival: { sortOrder: 70 },
    act: (page) => page.keyboard.press('ArrowRight'),
    rest: ' new',
    saved: { nameKo: 'Red ko new' },
  },
  {
    title: '일부만 다시 선택하면 그 부분만 바뀐다',
    rival: { sortOrder: 70 },
    act: async (page) => {
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('Shift+ArrowLeft');
      await page.keyboard.press('Shift+ArrowLeft');
    },
    rest: 'KO',
    saved: { nameKo: 'Red KO' },
  },
  {
    title: '아무것도 하지 않으면 최신 값 전체를 새로 친 값으로 바꾼다',
    rival: { nameKo: 'Rival ko', sortOrder: 70 },
    act: () => Promise.resolve(),
    rest: 'Mine',
    saved: { nameKo: 'Mine' },
  },
];

for (const { title, rival, act, rest, saved } of MOVES) {
  test(`E2E 최신 값을 반영하는 사이 ${title}`, async ({ page, request }) => {
    const puts = await setUp(page);
    for (const boundary of BOUNDARIES) {
      await test.step(`경계 ${boundary}`, async () => {
        const group = await createGroup(request);
        await openEditor(page, group);
        await rivalSave(request, group, rival);
        const release = await selectNameWhileReloading(page, group);
        await advance(page, release, boundary);
        await act(page);
        await finish(page);
        await page.keyboard.type(rest);
        expect(await saveAndRead(page, request, group, puts)).toMatchObject({ ...START, ...rival, ...saved, version: 2 });
      });
    }
  });
}

test('E2E 최신 값을 반영하는 사이 창을 닫으면 저장하지 않고 초점은 수정 버튼에 남는다', async ({ page, request }) => {
  const puts = await setUp(page);
  for (const boundary of BOUNDARIES) {
    await test.step(`경계 ${boundary}`, async () => {
      const group = await createGroup(request);
      await openEditor(page, group);
      await rivalSave(request, group, { sortOrder: 70 });
      const before = puts.length;
      const release = await selectNameWhileReloading(page, group);
      await advance(page, release, boundary);
      await page.keyboard.press('Escape');
      await page.evaluate(() => window.reactGate.open());
      await expect(page.getByTestId('code-editor-modal')).toHaveCount(0);
      await expect(page.getByTestId('code-item-row-RED')).toContainText('70');
      await expect(page.getByTestId('code-item-edit-RED')).toBeFocused();
      expect(puts).toHaveLength(before + 1);
      expect(await readItem(request, group)).toMatchObject({ ...START, sortOrder: 70, version: 1 });
    });
  }
});

for (const locale of ['ko', 'en'] as const) {
  for (const width of [1440, 375]) {
    test(`E2E 충돌이 이어져도 반영 중에 옮긴 칸과 초안을 지켜 저장한다 (${locale} 메뉴, ${width}px)`, async ({ page, request }) => {
      const errors = attachRuntimeErrorTracker(page);
      await page.setViewportSize({ width, height: 900 });
      await page.addInitScript((code) => localStorage.setItem('plm_studio_locale', code), locale);
      const puts = await setUp(page);
      for (const boundary of BOUNDARIES) {
        await test.step(`경계 ${boundary}`, async () => {
          const group = await createGroup(request);
          const first = puts.length;
          await openEditor(page, group);
          await rivalSave(request, group, { sortOrder: 70 });
          await advance(page, await selectNameWhileReloading(page, group), boundary);
          await page.keyboard.press('Tab');
          await finish(page);
          await page.keyboard.type('Draft');

          await rivalSave(request, group, { nameEn: 'Rival', sortOrder: 80 });
          await advance(page, await selectNameWhileReloading(page, group), boundary);
          await page.keyboard.press('Tab');
          await finish(page);
          await expect(latest(page)).toContainText('다른 사용자가 저장한 영어 이름: Rival');
          await expect(field(page, 'nameEn')).toHaveValue('Draft');
          await page.keyboard.type('Final');
          await assertNoPageHorizontalOverflow(page);
          expect(await saveAndRead(page, request, group, puts)).toMatchObject({ ...START, nameEn: 'Final', sortOrder: 80, version: 3 });
          expect(puts.slice(first).map((put) => put.version)).toEqual(['"0"', '"1"', '"2"']);
        });
      }
      errors.assertClean();
    });
  }
}

/** 지정한 DOM이 생긴 커밋에서 멈춰 후속 효과보다 먼저 실제 키를 보낸다. */
async function renderUntil(page: Page, testId: string, trigger: () => Promise<void>) {
  await page.evaluate(() => window.reactGate.close());
  await trigger();
  await page.waitForFunction((id) => {
    if (document.querySelector(`[data-testid="${id}"]`)) return true;
    window.reactGate.step();
    return false;
  }, testId);
}

for (const phase of ['최신 화면 직후', '첫 안내 직후', '실패 후 재시도'] as const) {
  test(`E2E ${phase} 첫 Tab부터 코드와 두 이름의 순서를 유지한다`, async ({ page, request }) => {
    const puts = await setUp(page);
    const group = await createGroup(request);
    await openEditor(page, group);
    await rivalSave(request, group, { sortOrder: 70 });
    const reload = page.getByTestId('stale-reload-btn');
    const messages = page.getByTestId('code-editor-messages');
    const submit = () => field(page, 'nameEn').press('Enter');
    if (phase === '첫 안내 직후') {
      await renderUntil(page, 'stale-reload-btn', submit);
    } else {
      await submit();
      await expect(messages).toBeFocused();
    }

    if (phase === '실패 후 재시도') {
      await page.route(`**${itemsUrl(group)}`, (route) => route.abort(), { times: 1 });
      await reload.click();
      await expect(messages.getByTestId('api-error-banner')).toBeVisible();
      await expect(messages).toBeFocused();
    }
    let capture!: (route: Route) => void;
    const held = new Promise<Route>((resolve) => (capture = resolve));
    await page.route(`**${itemsUrl(group)}`, (route) => capture(route), { times: 1 });
    await reload.click();
    const route = await held;
    const completed = phase === '최신 화면 직후';
    if (completed) {
      await renderUntil(page, 'code-editor-latest', () => route.continue());
    }
    await page.keyboard.press('Tab');
    const firstFocus = await page.evaluate(() => document.activeElement?.getAttribute('data-testid'));
    await page.evaluate(() => window.reactGate.open());
    await page.keyboard.press('Tab');
    await page.keyboard.type('KoName');
    await page.keyboard.press('Tab');
    await page.keyboard.type('EnName');
    if (!completed) await route.continue();
    await expect(latest(page)).toBeVisible();
    expect(firstFocus).toBe('code-editor-code');
    await expect(field(page, 'code')).toHaveValue('RED');
    await expect(field(page, 'nameKo')).toHaveValue('KoName');
    await expect(field(page, 'nameEn')).toHaveValue('EnName');
    expect(puts).toHaveLength(1);
    const expected = { ...START, nameKo: 'KoName', nameEn: 'EnName', sortOrder: 70 };
    expect(await saveAndRead(page, request, group, puts)).toMatchObject({ ...expected, version: 2 });
    expect(puts[1]).toEqual({ version: '"1"', body: expected });
  });
}
