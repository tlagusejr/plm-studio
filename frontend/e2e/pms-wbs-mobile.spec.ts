import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import type { Project, TaskWriteResult } from '../src/api/types';
import { assertNoPageHorizontalOverflow, attachRuntimeErrorTracker, fetchDemoUsers, switchDemoUser, uniqueProjectCode } from './helpers';

const title = '제어기 시제품 ' + '내구성검증및시험성적서작성'.repeat(5);

async function createWbs(request: APIRequestContext, endDate = '2027-03-31') {
  const users = await fetchDemoUsers(request);
  const dates = { startDate: '2027-01-01', endDate };
  const headers = { 'X-Demo-User': 'pm' };
  const response = await request.post('/api/v1/projects', {
    headers,
    data: {
      code: uniqueProjectCode('WBS'), name: '구동 모듈 검증', ...dates,
      members: [{ userId: users.engineer.id, role: 'MEMBER' }, { userId: users.viewer.id, role: 'VIEWER' }],
    },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
  const project: Project = await response.json();
  let version = project.projectVersion;
  async function addTask(name: string, sortNo: number, assigneeId: string, parentId?: string, progress = 0) {
    const result = await request.post(`/api/v1/projects/${project.id}/tasks`, {
      headers: { ...headers, 'If-Match': `"${version}"` },
      data: { ...dates, title: name, sortNo, assigneeId, parentId, progress },
    });
    expect(result.ok(), await result.text()).toBeTruthy();
    const written: TaskWriteResult = await result.json();
    version = written.projectVersion;
    return written.result.id;
  }
  const group = await addTask('검증 계획', 10, users.engineer.id);
  const own = await addTask(title, 10, users.engineer.id, group, 100);
  const other = await addTask('결과 검토', 20, users.pm.id, group);
  return { url: `/projects/${project.id}?tab=wbs`, group, own, other };
}

async function checkRow(page: Page, id: string, width: number) {
  const row = page.getByTestId(`wbs-tree-row-${id}`);
  const name = row.getByText(title, { exact: true });
  const progress = row.getByTestId(`wbs-progress-${id}`);
  const edit = row.getByRole('button', { name: `${title} 수정`, exact: true });
  await expect(edit).toBeVisible();
  await assertNoPageHorizontalOverflow(page);
  expect(await page.locator('main').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  const [label, value, button, line, gantt] = await Promise.all(
    [name, progress, edit, row, page.getByTestId(`gantt-row-${id}`)].map(locator => locator.boundingBox()),
  );
  expect(label!.width).toBeGreaterThan(30);
  expect(label!.x + label!.width).toBeLessThanOrEqual(value!.x);
  expect(await progress.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  expect(value!.x + value!.width).toBeLessThanOrEqual(button!.x);
  expect(button!.x + button!.width).toBeLessThanOrEqual(line!.x + line!.width);
  expect(line!.y).toBe(gantt!.y);
  expect(line!.height).toBe(44);
  if (width < 640) {
    expect(button!.width).toBeGreaterThanOrEqual(40);
    expect(button!.height).toBeGreaterThanOrEqual(40);
  }
}

test.use({ hasTouch: true });

test('WBS 담당자와 PM이 휴대폰에서 진척을 저장하고 다시 읽는다. 조회자는 수정할 수 없다', async ({ page, request }) => {
  const tracker = attachRuntimeErrorTracker(page);
  const { url, group, own, other } = await createWbs(request);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(url);
  const edit = page.getByTestId(`wbs-edit-${own}`);
  const modal = page.getByTestId('task-modal');
  const progress = page.getByTestId(`wbs-progress-${own}`);
  for (const [login, value] of [['engineer', '42.75'], ['pm', '100']] as const) {
    await switchDemoUser(page, login);
    await expect(edit).toBeVisible();
    const isPm = login === 'pm';
    for (const id of [group, other]) {
      await expect(page.getByTestId(`wbs-edit-${id}`)).toHaveCount(isPm ? 1 : 0);
    }
    await edit.tap();
    await expect(modal.getByTestId('task-title-input')).toBeEnabled({ enabled: isPm });
    await modal.getByRole('button', { name: '취소' }).tap();

    await page.getByTestId(`wbs-toggle-${group}`).focus();
    // PM은 상위 행의 수정 버튼도 거친다.
    if (isPm) await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await expect(edit).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(modal.getByRole('button', { name: '모달 닫기' })).toBeFocused();
    for (let i = 0; i < 3; i++) await page.keyboard.press('Shift+Tab');
    await expect(modal.getByTestId('task-progress-input')).toBeFocused();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type(value);
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await expect(modal.getByTestId('save-task-btn')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(modal).toBeHidden();
    const saved = `${Number(value).toFixed(2)}%`;
    await expect(progress).toHaveText(saved);
    await expect(page.getByTestId('project-header-progress')).toHaveText(`${(Number(value) / 2).toFixed(2)}%`);
    await expect(edit).toBeFocused();
    await expect(edit).toBeInViewport();
    await page.reload();
    await expect(progress).toHaveText(saved);
  }
  await switchDemoUser(page, 'viewer');
  await expect(progress).toHaveText('100.00%');
  await expect(page.getByTestId('wbs-tree-pane').getByRole('button', { name: /수정$/ })).toHaveCount(0);
  tracker.assertClean();
});

test('WBS 긴 작업명과 진척률, 수정 버튼이 겹치지 않고 키보드로 열고 취소할 수 있다', async ({ page, request }) => {
  const tracker = attachRuntimeErrorTracker(page);
  const { url, own } = await createWbs(request);
  await page.goto(url);
  await switchDemoUser(page, 'pm');
  for (const width of [320, 375, 639, 640, 1440]) {
    await page.setViewportSize({ width, height: 812 });
    await checkRow(page, own, width);
    for (const action of ['add-child', 'delete']) {
      await expect(page.getByTestId(`wbs-${action}-${own}`)).toBeVisible({ visible: width >= 640 });
    }
    const edit = page.getByTestId(`wbs-edit-${own}`);
    await edit.focus();
    await page.keyboard.press('Space');
    await expect(page.getByRole('dialog', { name: `작업 수정 — ${title}` })).toBeVisible();
    await assertNoPageHorizontalOverflow(page);
    await page.keyboard.press('Escape');
    await expect(edit).toBeFocused();
    await expect(edit).toBeInViewport();
  }
  tracker.assertClean();
});

async function position(surface: Locator) {
  return surface.evaluate(el => ({
    left: el.scrollLeft,
    remaining: el.scrollWidth - el.clientWidth - el.scrollLeft,
    overflow: el.scrollWidth - el.clientWidth,
  }));
}

async function checkPageWidth(page: Page) {
  await assertNoPageHorizontalOverflow(page);
  expect(await page.evaluate(() => window.scrollX)).toBe(0);
  const main = page.locator('main');
  expect(await main.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  expect(await main.evaluate(el => el.scrollLeft)).toBe(0);
}

async function offsets(sibling: Locator) {
  return sibling.evaluate(el => [el.scrollLeft, window.scrollX, window.scrollY,
    el.closest('main')!.scrollLeft, el.closest('main')!.scrollTop]);
}

// Make room above and below the surface for its adjacent cue. Never scroll the cue
// into view or adjust any horizontal position to satisfy an intersection check.
async function checkCueViewport(page: Page, surface: Locator, cue: Locator) {
  await checkPageWidth(page);
  await surface.evaluate(el => {
    const rect = el.getBoundingClientRect();
    const margin = window.innerHeight / 6;
    if (rect.top < margin || rect.bottom > window.innerHeight - margin) {
      window.scrollBy({ top: (rect.top + rect.bottom - window.innerHeight) / 2, behavior: 'instant' });
    }
  });
  await expect(surface).toBeInViewport();
  // IntersectionObserver includes clipping by scroll containers and other ancestors.
  await expect(cue).toBeInViewport({ ratio: 0.99 });
  await checkPageWidth(page);
}

async function exposed(tab: Locator) {
  await expect(tab).toBeFocused();
  await expect(tab).toBeVisible();
  await expect.poll(() => tab.evaluate(el => {
    const strip = el.parentElement!;
    const left = strip.getBoundingClientRect().left + strip.clientLeft;
    const rect = el.getBoundingClientRect();
    return rect.left >= left - 1 && rect.right <= left + strip.clientWidth + 1;
  })).toBe(true);
}

async function keyboardFocus(control: Locator) {
  await expect(control).toBeFocused();
  await expect(control).toBeInViewport();
  expect(await control.evaluate(el => {
    const style = getComputedStyle(el);
    return el.matches(':focus-visible') && style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0;
  })).toBe(true);
}

async function pressTimelineKey(page: Page, timeline: Locator, key: string, handled: boolean) {
  await expect(timeline).toBeFocused();
  const result = await timeline.evaluateHandle(el => {
    const events: KeyboardEvent[] = [];
    const listen = (event: Event) => events.push(event as KeyboardEvent);
    el.addEventListener('keydown', listen);
    return { events, stop: () => el.removeEventListener('keydown', listen) };
  });
  try {
    await page.keyboard.press(key);
    const pressed = key === 'Shift+Tab' ? 'Tab' : key;
    expect(await result.evaluate(({ events }, name) =>
      events.find(event => event.key === name)?.defaultPrevented, pressed)).toBe(handled);
  } finally {
    await result.evaluate(record => record.stop());
    await result.dispose();
  }
}

// Seed once per round trip, after resizing and moving focus. Use the browser's
// actual rounded offset for both directions, so a reset between swipes also fails.
async function parkSibling(surface: Locator, sibling: Locator) {
  expect((await position(surface)).overflow).toBeGreaterThan(2);
  const { overflow } = await position(sibling);
  expect(overflow).toBeGreaterThan(4);
  await sibling.evaluate((el, middle) => { el.scrollLeft = middle; }, Math.floor(overflow / 2));
  const parked = await position(sibling);
  expect(parked.left).toBeGreaterThan(1);
  expect(parked.remaining).toBeGreaterThan(1);
  return parked.left;
}

// Chromium touch input exercises native panning, including while a tab still has focus.
async function swipeTo(
  page: Page, surface: Locator, sibling: Locator, end: 'left' | 'remaining', parked?: number,
) {
  await expect(surface).toBeInViewport({ ratio: 0.99 });
  const before = await offsets(sibling);
  if (parked !== undefined) expect(before[0]).toBe(parked);
  expect((await position(surface))[end]).toBeGreaterThan(1);
  const client = await page.context().newCDPSession(page);
  try {
    const box = (await surface.boundingBox())!;
    const y = box.y + 20;
    // A 320px split can leave less than 80px for a drag. Bound retries even without inertia.
    const limit = Math.min(32, Math.max(8, Math.ceil((await position(surface)).overflow / (box.width * 0.35))));
    for (let i = 0; i < limit && (await position(surface))[end] > 1; i++) {
      const start = end === 'remaining' ? 0.9 : 0.1;
      for (let step = 0; step <= 8; step++) {
        const x = box.x + box.width * (start + (0.5 - start) * step / 4);
        await client.send('Input.dispatchTouchEvent', {
          type: step ? 'touchMove' : 'touchStart', touchPoints: [{ x, y }],
        });
      }
      const during = await offsets(sibling);
      await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      expect(during).toEqual(before);
      await surface.evaluate(el => new Promise<void>(resolve => {
        let previous = el.scrollLeft;
        let stable = 0;
        let frames = 0;
        function sample() {
          stable = previous === el.scrollLeft ? stable + 1 : 0;
          previous = el.scrollLeft;
          if (stable >= 4 || ++frames >= 90) resolve();
          else requestAnimationFrame(sample);
        }
        requestAnimationFrame(sample);
      }));
      expect(await offsets(sibling)).toEqual(before);
    }
    await expect.poll(async () => (await position(surface))[end]).toBeLessThanOrEqual(1);
    expect(await offsets(sibling)).toEqual(before);
    await checkPageWidth(page);
  } finally {
    await client.detach();
  }
}

for (const locale of ['ko', 'en'] as const) {
  test(`Project tabs and Gantt scroll independently in ${locale}`, async ({ page, request }) => {
    const tracker = attachRuntimeErrorTracker(page);
    const { url, own, other } = await createWbs(request, '2027-01-31');
    await page.clock.setFixedTime(new Date('2027-01-02T00:00:00Z'));
    await page.addInitScript(lang => localStorage.setItem('plm_studio_locale', lang), locale);
    const resize = (width: number) => page.setViewportSize({ width, height: 812 });
    await resize(320);
    await page.goto(url);
    await switchDemoUser(page, 'pm');
    const strip = page.getByRole('tablist', { name: locale === 'ko' ? '프로젝트 하위 탭' : 'Project tabs' });
    const tabs = strip.getByRole('tab');
    const timeline = page.getByTestId('gantt-scroll-container');
    const tabHint = page.locator('#project-scroll-hint');
    const hint = page.getByTestId('gantt-scroll-hint');
    const filter = page.getByTestId('wbs-tab').getByRole('checkbox');
    const words = locale === 'ko'
      ? { left: '왼쪽', both: '양쪽', right: '오른쪽' }
      : { left: 'left', both: 'either way', right: 'right' };

    async function checkCue(surface: Locator, cue: Locator, expected: keyof typeof words | 'fit') {
      const { left, remaining, overflow } = await position(surface);
      if (expected === 'fit') {
        expect(overflow).toBe(0);
        await expect(cue).toHaveCount(0);
        await expect(surface).not.toHaveAttribute('aria-describedby');
        await expect(surface).not.toHaveAttribute('tabindex', '0');
        return;
      }
      expect(overflow).toBeGreaterThan(1);
      expect(left > 1).toBe(expected !== 'right');
      expect(remaining > 1).toBe(expected !== 'left');
      await expect(cue).toBeVisible();
      await checkCueViewport(page, surface, cue);
      await expect(cue).toHaveAttribute('lang', locale);
      await expect(cue).toContainText(words[expected]);
      await expect(surface).toHaveAttribute('lang', locale);
      await expect(surface).toHaveAccessibleDescription(new RegExp(words[expected]));
    }

    await expect(timeline).toBeVisible();
    await expect(tabs).toHaveCount(5);
    await checkCue(strip, tabHint, 'right');
    await checkCue(timeline, hint, 'right');
    await strip.evaluate(el => { el.scrollLeft = (el.scrollWidth - el.clientWidth) / 2; });
    await checkCue(strip, tabHint, 'both');
    await timeline.evaluate(el => { el.scrollLeft = Math.floor((el.scrollWidth - el.clientWidth) / 2); });
    await checkCue(timeline, hint, 'both');
    const beforeFocus = await offsets(timeline);
    await tabs.first().evaluate(el => el.focus({ preventScroll: true }));
    await exposed(tabs.first());
    expect(await offsets(timeline)).toEqual(beforeFocus);
    await checkCue(strip, tabHint, 'right');

    const back = page.getByTestId('project-detail-page').locator('a[href="/projects"]');
    await back.focus();
    await page.keyboard.press('Tab');
    await keyboardFocus(tabs.first());
    await exposed(tabs.first());
    await checkCue(strip, tabHint, 'right');
    const savedTimeline = await offsets(timeline);
    for (const [step, i] of [1, 2, 3, 4, 3, 2, 1, 0].entries()) {
      await page.keyboard.press(step < 4 ? 'Tab' : 'Shift+Tab');
      await exposed(tabs.nth(i));
      await keyboardFocus(tabs.nth(i));
      expect(await offsets(timeline)).toEqual(savedTimeline);
      if (i === 4) {
        await checkCue(strip, tabHint, 'left');
        await page.keyboard.press('Tab');
        await expect(filter).toBeFocused();
        await page.keyboard.press('Shift+Tab');
        await exposed(tabs.last());
      }
    }
    await checkCue(strip, tabHint, 'right');
    await page.keyboard.press('Shift+Tab');
    await expect(back).toBeFocused();
    await checkPageWidth(page);
    await timeline.evaluate(el => { el.scrollLeft = 0; });
    await checkCue(timeline, hint, 'right');
    await resize(1440);
    await checkCue(strip, tabHint, 'fit');
    await tabs.last().evaluate(el => el.focus({ preventScroll: true }));
    await resize(375);
    await exposed(tabs.last());
    await checkCue(strip, tabHint, 'left');
    await resize(320);
    await exposed(tabs.last());
    await checkCue(strip, tabHint, 'left');
    const parkedTimeline = await parkSibling(strip, timeline);
    await swipeTo(page, strip, timeline, 'left', parkedTimeline);
    await checkCue(strip, tabHint, 'right');
    await swipeTo(page, strip, timeline, 'remaining', parkedTimeline);
    await checkCue(strip, tabHint, 'left');
    await expect(tabs.nth(2)).toHaveAttribute('aria-selected', 'true');

    const lastEdit = page.getByTestId(`wbs-edit-${other}`);
    await lastEdit.focus();
    await timeline.evaluate(el => { el.scrollLeft = 0; });
    await checkCue(timeline, hint, 'right');
    const parkedStrip = await parkSibling(timeline, strip);
    await swipeTo(page, timeline, strip, 'remaining', parkedStrip);
    await checkCue(timeline, hint, 'left');
    await swipeTo(page, timeline, strip, 'left', parkedStrip);
    await checkCue(timeline, hint, 'right');

    await resize(375);
    await lastEdit.focus();
    await page.keyboard.press('Tab');
    await keyboardFocus(timeline);
    await checkCue(timeline, hint, 'right');
    const savedStrip = await offsets(strip);
    for (const [key, direction] of [
      ['ArrowRight', 'both'], ['End', 'left'], ['ArrowLeft', 'both'], ['Home', 'right'],
    ] as const) {
      await pressTimelineKey(page, timeline, key, true);
      expect(await offsets(strip)).toEqual(savedStrip);
      await checkCue(timeline, hint, direction);
      expect(await offsets(strip)).toEqual(savedStrip);
      await checkPageWidth(page);
    }
    await pressTimelineKey(page, timeline, 'Shift+Tab', false);
    await expect(lastEdit).toBeFocused();
    await page.keyboard.press('Tab');
    await keyboardFocus(timeline);
    await pressTimelineKey(page, timeline, 'Tab', false);
    await expect(timeline).not.toBeFocused();

    await resize(639);
    await checkCue(timeline, hint, 'right');
    await swipeTo(page, timeline, strip, 'remaining');
    await checkCue(timeline, hint, 'left');
    await swipeTo(page, timeline, strip, 'left');
    await checkCue(timeline, hint, 'right');
    for (const width of [639, 640, 1440, 2048]) {
      await resize(width);
      await checkPageWidth(page);
      await checkRow(page, own, width);
      const fits = (await position(timeline)).overflow === 0;
      if (width <= 640) expect(fits).toBe(false);
      if (width === 2048) expect(fits).toBe(true);
      await checkCue(timeline, hint, fits ? 'fit' : 'right');
    }
    await resize(320);
    await checkCue(timeline, hint, 'right');
    await filter.check();
    await expect(timeline).toHaveCount(0);
    await expect(hint).toHaveCount(0);
    await filter.uncheck();
    await checkCue(timeline, hint, 'right');
    await checkPageWidth(page);
    tracker.assertClean();
  });
}
