/// <reference types="vitest/jsdom" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../../src/App';
import { apiErrorResponse, jsonResponse, stubFetch, type MockHandler } from '../httpMocks';

const NETWORK = {
  ko: '서버와 연결하지 못했거나 연결이 끊겼습니다. 네트워크를 확인한 뒤 다시 시도하세요.',
  en: 'Could not connect to the server, or the connection was lost. Check your network and try again.',
};
const ACCOUNT = { id: 'u-1', login: 'qa', displayName: 'QA', systemRole: 'USER', authMode: 'SESSION' };

// Node 24의 전역 저장소 대신 테스트 창에 속한 Web Storage를 사용한다.
beforeEach(() => {
  vi.stubGlobal('localStorage', jsdom.window.localStorage);
});

afterEach(() => {
  localStorage.removeItem('plm_studio_locale');
  vi.unstubAllGlobals();
  document.documentElement.lang = 'ko';
});

const offline = () => {
  throw new TypeError('Failed to fetch');
};

/** 실로그인 모드로 연다. signedIn이면 바로 화면이, 아니면 로그인 화면이 뜬다. */
function openApp(locale: 'ko' | 'en', signedIn: boolean, handler: MockHandler) {
  localStorage.setItem('plm_studio_locale', locale);
  stubFetch(
    (req) => {
      const handled = handler(req);
      if (handled) return handled;
      if (req.apiPath === '/demo/users') return apiErrorResponse(404, 'NOT_FOUND');
      if (req.apiPath === '/auth/me') return signedIn ? jsonResponse(ACCOUNT) : apiErrorResponse(401, 'UNAUTHENTICATED');
      return undefined;
    },
    { users: false },
  );
  render(
    <MemoryRouter initialEntries={['/projects']}>
      <App />
    </MemoryRouter>,
  );
  return userEvent.setup();
}

async function signIn(user: ReturnType<typeof userEvent.setup>) {
  await user.type(await screen.findByTestId('login-username-input'), ACCOUNT.login);
  await user.type(screen.getByTestId('login-password-input'), crypto.randomUUID());
  await user.click(screen.getByTestId('login-submit-btn'));
  return screen.findByRole('alert');
}

describe('로그인 화면의 연결 실패', () => {
  it('영어에서는 영어로 알리고, 언어를 바꾸면 같은 실패를 한국어 원문 그대로 보인다', async () => {
    const user = openApp('en', false, ({ apiPath }) => (apiPath === '/auth/login' ? offline() : undefined));
    const alert = await signIn(user);
    expect(alert).toHaveTextContent(NETWORK.en);
    expect(alert).not.toHaveTextContent(/[가-힣]|Failed to fetch|INTERNAL_ERROR/);
    expect(within(alert).getByRole('button')).toHaveAccessibleName('Dismiss error');

    await user.click(screen.getByText('KO'));
    expect(screen.getByRole('alert')).toHaveTextContent(NETWORK.ko);
    await user.click(within(screen.getByRole('alert')).getByRole('button', { name: '오류 닫기' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('세션을 확인하다 연결이 끊겨 로그인 화면이 열려도 영어로 알린다', async () => {
    openApp('en', false, ({ apiPath }) => (apiPath === '/auth/me' ? offline() : undefined));
    expect(await screen.findByRole('alert')).toHaveTextContent(NETWORK.en);
  });

  it.each([
    ['en', 'Something went wrong while processing your request. (HTTP 502)'],
    ['ko', '요청 처리 중 오류가 발생했습니다. (HTTP 502)'],
  ] as const)('서버 앞단이 본문 없이 502를 주면 %s로 알린다', async (locale, message) => {
    const user = openApp(locale, false, ({ apiPath }) =>
      apiPath === '/auth/login' ? new Response('', { status: 502 }) : undefined,
    );
    expect(await signIn(user)).toHaveTextContent(message);
  });
});

describe('비밀번호 변경 창', () => {
  it.each([
    ['en', 'Close dialog', 'Dismiss error'],
    ['ko', '모달 닫기', '오류 닫기'],
  ] as const)('닫기 버튼 이름과 연결 실패 안내가 %s다', async (locale, closeName, dismissName) => {
    const user = openApp(locale, true, ({ apiPath }) => (apiPath === '/auth/password' ? offline() : undefined));
    const trigger = await screen.findByTestId('open-change-password-btn');
    await user.click(trigger);
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByRole('button', { name: closeName })).toHaveFocus();

    const next = `a1${crypto.randomUUID()}`;
    for (const [id, value] of [['current-password', 'a1'], ['new-password', next], ['confirm-password', next]]) {
      await user.type(document.getElementById(id) as HTMLElement, value);
    }
    await user.click(dialog.getByTestId('change-password-submit-btn'));
    const alert = await dialog.findByRole('alert');
    expect(alert).toHaveTextContent(NETWORK[locale]);
    await user.click(within(alert).getByRole('button', { name: dismissName }));
    expect(dialog.queryByRole('alert')).not.toBeInTheDocument();

    await user.click(dialog.getByRole('button', { name: closeName }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });
});

it('연결이 끊겨 로그아웃하지 못하면 로그아웃 실패로 알리고 닫기 이름도 영어다', async () => {
  const user = openApp('en', true, ({ apiPath }) => (apiPath === '/auth/logout' ? offline() : undefined));
  await user.click(await screen.findByTestId('logout-btn'));
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('Failed to sign out. Please try again.');
  expect(within(alert).getByRole('button')).toHaveAccessibleName('Dismiss error');
});

describe('영어 화면의 인증 오류 원문', () => {
  it.each(['me', 'login', 'password'] as const)('%s 응답의 한국어 원문과 영어 닫기 버튼을 구분한다', async (path) => {
    const message = '점검 중입니다. <strong>잠시 후 다시 시도하세요.</strong>';
    const user = openApp('en', path === 'password', ({ apiPath }) =>
      apiPath === `/auth/${path}` ? apiErrorResponse(503, 'INTERNAL_ERROR', message) : undefined,
    );
    if (path === 'login') await signIn(user);
    if (path === 'password') {
      await user.click(await screen.findByTestId('open-change-password-btn'));
      const next = `a1${crypto.randomUUID()}`;
      await user.type(screen.getByTestId('current-password-input'), crypto.randomUUID());
      await user.type(screen.getByTestId('new-password-input'), next);
      await user.type(screen.getByTestId('confirm-password-input'), next);
      await user.click(screen.getByTestId('change-password-submit-btn'));
    }
    const alert = within(await screen.findByRole('alert'));
    expect(alert.getByText(message).closest('[lang]')).toHaveAttribute('lang', 'ko');
    expect(alert.getByRole('button', { name: 'Dismiss error' }).closest('[lang]')).toHaveAttribute('lang', 'en');
  });

  it.each([
    ['Service unavailable.', 'Service unavailable.'],
    ['비밀번호를 입력하세요.', 'Please enter your password.'],
  ])('영어 원문과 번역은 영어로 유지하고 별도의 한국어 상세 메시지만 구분한다 (%s)', async (message, shown) => {
    const detail = '인증 요청에 실패했습니다.';
    const user = openApp('en', false, ({ apiPath }) => apiPath === '/auth/login'
      ? apiErrorResponse(500, 'INTERNAL_ERROR', message, [{ code: 'INTERNAL_ERROR', message: detail }])
      : undefined);
    const alert = within(await signIn(user));
    expect(alert.getByText(shown).closest('[lang]')).toHaveAttribute('lang', 'en');
    expect(alert.getByText(detail).closest('[lang]')).toHaveAttribute('lang', 'ko');
  });
});
