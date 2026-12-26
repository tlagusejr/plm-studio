import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import type { AdminUser } from '../src/api/types';
import { assertNoPageHorizontalOverflow, switchDemoUser, uniqueProjectCode } from './helpers';

// 로그인 요청과 비밀번호 입력을 추적 파일이나 실패 화면에 남기지 않는다.
test.use({ trace: 'off', screenshot: 'off', video: 'off' });

const password = () => 'a1' + randomUUID();

async function enterPassword(page: Page, id: string, value: string) {
  const input = page.getByTestId(id);
  await input.focus();
  await expect(input).toHaveAttribute('type', 'password');
  await page.keyboard.insertText(value);
}

async function submitLogin(page: Page, name: string, value: string) {
  await page.goto('/dashboard');
  await page.getByTestId('login-username-input').fill(name);
  await enterPassword(page, 'login-password-input', value);
  await page.keyboard.press('Enter');
}

async function login(page: Page, name: string, value: string) {
  await submitLogin(page, name, value);
  await expect(page.getByTestId('auth-user-name')).toHaveAttribute('title', new RegExp('\\(' + name + '\\)$'));
}

async function firstLogin(page: Page, name: string, value: string) {
  await page.getByTestId('logout-btn').press('Enter');
  await expect(page.getByTestId('login-page')).toBeVisible();
  await login(page, name, value);
  const banner = page.getByTestId('must-change-password-banner');
  await banner.getByRole('button', { name: '지금 변경' }).press('Enter');
  const next = password();
  await enterPassword(page, 'current-password-input', value);
  await enterPassword(page, 'new-password-input', next);
  await enterPassword(page, 'confirm-password-input', next);
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('password-changed-notice')).toBeVisible();
  await page.reload();
  await expect(page.getByTestId('auth-user-name')).toHaveAttribute('title', `합성 사용자 (${name})`);
  await expect(banner).toHaveCount(0);
  await expect(page).toHaveURL(/\/dashboard$/);
}

test('초기 비밀번호 생략·부여와 나중에 처음 설정한 계정의 로그인 안내와 변경 기록', async ({ page, request, browser, baseURL }) => {
  // 기본 게이트는 데모 서버, 별도 실로그인 검증은 격리된 test 서버에만 합성 관리자를 주입한다.
  const bootstrap = process.env.PLM_E2E_ACCOUNT_PASSWORD;
  if (bootstrap) expect(new URL(baseURL!).hostname).toBe('127.0.0.1');
  const mode = await (await request.get('/api/v1/auth/mode')).json();
  expect(mode.demoEnabled).toBe(!bootstrap);
  const omitted = uniqueProjectCode('later').toLowerCase();
  const assigned = uniqueProjectCode('first').toLowerCase();
  const initial = password();
  const reset = password();
  const byId = (id: string) => page.getByTestId(id);
  const notice = byId('admin-user-notice');
  const capture = async (step: string) => {
    await assertNoPageHorizontalOverflow(page);
    if (process.env.PLM_E2E_ACCOUNT_CAPTURE) {
      expect(await page.locator('input[type=password]').evaluateAll((inputs) =>
        inputs.every((input) => !(input as HTMLInputElement).value))).toBe(true);
      await page.screenshot({ path: `../.local/${bootstrap ? 'session' : 'demo'}-${page.viewportSize()?.width}-${step}.png` });
    }
  };

  if (bootstrap) {
    await login(page, 'account-admin', bootstrap);
  } else {
    await page.goto('/dashboard');
    await switchDemoUser(page, 'admin');
  }
  try {
    await page.goto('/admin/users');
    for (const name of [omitted, assigned]) {
      await byId('admin-user-create-btn').press('Enter');
      await expect(notice).toBeEmpty();
      await page.keyboard.press('Tab');
      await expect(byId('admin-create-login')).toBeFocused();
      await page.keyboard.insertText(name);
      await page.keyboard.press('Tab');
      await page.keyboard.insertText('합성 사용자');
      await page.keyboard.press('Tab');
      await page.keyboard.press('Tab');
      const input = byId('admin-create-password');
      await expect(input).toBeFocused();
      await expect(input).toHaveValue('');
      await expect(input).toHaveAccessibleDescription(/비밀번호 초기화.*첫 로그인/);
      await expect(byId('user-create-modal').getByText(/데모 모드/)).toHaveCount(bootstrap ? 0 : 1);
      if (name === assigned) await page.keyboard.insertText(initial);
      else await capture('create');
      await page.keyboard.press('Tab');
      await page.keyboard.press('Tab');
      await expect(byId('admin-create-submit')).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(notice).toContainText(name);
      await expect(notice).toContainText(name === assigned ? /초기 비밀번호로 로그인.*첫 로그인/ : /로그인할 수 없습니다.*비밀번호 초기화/);
      expect((await notice.innerText()).includes('데모 모드')).toBe(!bootstrap);
      await capture(name === assigned ? 'assigned' : 'omitted');
    }
    if (bootstrap) {
      const visitor = await browser.newPage({ baseURL });
      try {
        await submitLogin(visitor, omitted, reset);
        await expect(visitor.getByRole('alert')).toBeVisible();
        await expect(visitor.getByTestId('login-page')).toBeVisible();
      } finally {
        await visitor.close();
      }
    }
    await byId(`admin-user-reset-password-${omitted}`).press('Enter');
    await expect(byId('admin-reset-password-input')).toHaveAccessibleDescription(/다음 로그인/);
    await capture('reset');
    await enterPassword(page, 'admin-reset-password-input', reset);
    await enterPassword(page, 'admin-reset-password-confirm', reset);
    await page.keyboard.press('Enter');
    await expect(notice).toContainText(omitted);
    await expect(notice).toContainText(/초기화했습니다.*다음 로그인/);
    await capture('reset-done');
    await page.getByRole('navigation', { name: '관리자 화면' }).getByRole('link', { name: '변경 기록' }).press('Enter');
    const table = page.getByRole('region', { name: '변경 기록 표' });
    for (const name of [assigned, omitted]) {
      const rows = table.getByRole('row').filter({ hasText: name });
      await expect(rows).toHaveCount(2);
      await expect(rows.filter({ hasText: name === assigned ? '초기 비밀번호 부여' : '관리자 비밀번호 초기화' })).toHaveCount(1);
      await expect(rows.filter({ hasText: '사용자 추가' })).toHaveCount(1);
    }
    if (await table.evaluate((el) => el.scrollWidth > el.clientWidth)) {
      await table.focus();
      for (let i = 0; i < 15; i++) await page.keyboard.press('ArrowRight');
      await expect(table.getByRole('columnheader', { name: '내용' })).toBeInViewport();
    }
    await capture('audit');
    if (bootstrap) {
      await firstLogin(page, assigned, initial);
      await firstLogin(page, omitted, reset);
      await capture('dashboard');
    } else {
      await switchDemoUser(page, omitted);
      await expect(byId('admin-denied')).toBeVisible();
    }
  } finally {
    if (!bootstrap) {
      const headers = { 'X-Demo-User': 'admin' };
      const list = await request.get('/api/v1/admin/users', { headers });
      const users: AdminUser[] = (await list.json()).items;
      for (const user of users.filter((u) => [assigned, omitted].includes(u.login) && u.active)) {
        const res = await request.put(`/api/v1/admin/users/${user.id}/active`, {
          headers: { ...headers, 'If-Match': `"${user.version}"` }, data: { active: false },
        });
        expect(res.ok()).toBe(true);
      }
    }
  }
});

test('작은 창에서 관리자 추가 실패를 반복해도 키보드로 오류를 읽고 입력으로 돌아간다', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 375, height: 640 });
  const bootstrap = process.env.PLM_E2E_ACCOUNT_PASSWORD;
  if (bootstrap) {
    expect(new URL(baseURL!).hostname).toBe('127.0.0.1');
    await login(page, 'account-admin', bootstrap);
  } else {
    await page.goto('/dashboard');
    await switchDemoUser(page, 'admin');
  }
  await page.goto('/admin/users');
  const byId = (id: string) => page.getByTestId(id);
  const press = (key: string) => page.keyboard.press(key);
  const alert = byId('user-create-modal').getByRole('alert');
  for (const duplicate of [false, true]) {
    await byId('admin-user-create-btn').press('Enter');
    await press('Tab');
    await page.keyboard.insertText(bootstrap ? 'account-admin' : 'admin');
    await press('Tab');
    await page.keyboard.insertText('합성 사용자');
    await press('Tab');
    await expect(byId('admin-create-role')).toBeFocused();
    await byId('admin-create-role').selectOption('ADMIN');
    await expect(byId('admin-grant-confirm')).toBeVisible();
    await press('Tab');
    await expect(byId('admin-create-password')).toBeFocused();
    await page.keyboard.insertText(duplicate ? password() : password().slice(0, 4));
    await press('Tab');
    await expect(byId('admin-grant-confirm')).toBeFocused();
    await press('Space');
    await expect(byId('admin-grant-confirm')).toBeChecked();
    for (let attempt = 0; attempt < 2; attempt++) {
      await press('Tab');
      await press('Tab');
      await expect(byId('admin-create-submit')).toBeFocused();
      const response = duplicate && page.waitForResponse((r) =>
        r.request().method() === 'POST' && r.url().endsWith('/api/v1/admin/users'));
      await press('Enter');
      if (response) expect((await response).status()).toBe(409);
      await expect(alert).toHaveCount(1);
      await expect(alert).toContainText(duplicate ? /DUPLICATE/ : /비밀번호/);
      await expect(byId('admin-user-notice')).toBeEmpty();
      await expect(alert).toBeInViewport({ ratio: 1 });
      await expect(alert).toBeFocused();
      await press('Tab');
      if (duplicate) await press('Tab'); // 오류 닫기 버튼 다음이 login이다.
      await expect(byId('admin-create-login')).toBeFocused();
      for (let i = 0; i < 4; i++) await press('Tab');
      await expect(byId('admin-grant-confirm')).toBeFocused();
    }
    await press('Escape');
    await expect(byId('admin-user-create-btn')).toBeFocused();
  }
});
