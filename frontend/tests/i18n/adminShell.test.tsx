/// <reference types="vitest/jsdom" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SystemSetting } from '../../src/api/settings';
import { Modal } from '../../src/components/CarbonUI';
import { apiErrorResponse, DEFAULT_DEMO_USERS, jsonResponse, stubFetch, type MockHandler } from '../httpMocks';
import { renderApp } from '../lateWriteHarness';

const LABELS = {
  ko: {
    menu: '주 메뉴', tabs: '관리자 화면', title: '관리자', codes: '공통 코드', settings: '시스템 설정', notice: '공지',
    denied: '관리자만 볼 수 있습니다', retry: '다시 시도',
    network: '서버와 연결하지 못했거나 연결이 끊겼습니다. 네트워크를 확인한 뒤 다시 시도하세요.',
    unsaved: ['저장하지 않은 변경이 있습니다', '지금 이동하면 저장하지 않은 변경을 잃습니다.', '모달 닫기', '계속 편집', '버리고 이동'],
  },
  en: {
    menu: 'Main navigation', tabs: 'Administration tabs', title: 'Administration', codes: 'Common Codes', settings: 'System Settings', notice: 'Notice',
    denied: 'Administrator access required', retry: 'Retry',
    network: 'Could not connect to the server, or the connection was lost. Check your network and try again.',
    unsaved: ['You have unsaved changes', 'If you leave now, your unsaved changes will be lost.', 'Close dialog', 'Keep editing', 'Discard and leave'],
  },
} as const;
const LOCALES = ['ko', 'en'] as const;
const NOTICE = '  정기 점검 Notice\n둘째 줄';
const users = [{ id: 'u-admin', login: 'admin', displayName: '관리자', systemRole: 'ADMIN' as const }, ...DEFAULT_DEMO_USERS];
const banner: SystemSetting = {
  key: 'UI_NOTICE_BANNER', value: NOTICE, valueType: 'STRING', description: '전역 공지 배너', isPublic: true, version: 3,
};

// Node 24의 전역 저장소 대신 테스트 창에 속한 Web Storage를 사용한다.
beforeEach(() => {
  vi.stubGlobal('localStorage', jsdom.window.localStorage);
});

afterEach(() => {
  localStorage.removeItem('plm_studio_locale');
  vi.unstubAllGlobals();
  document.documentElement.lang = 'ko';
});

function open(locale: 'ko' | 'en', path: string, login = 'admin', intercept?: MockHandler) {
  localStorage.setItem('plm_studio_locale', locale);
  stubFetch(
    (req) => {
      const response = intercept?.(req);
      if (response) return response;
      if (req.apiPath === '/demo/users') return jsonResponse({ items: users });
      if (req.apiPath === '/me') return jsonResponse(users.find((u) => u.login === req.demoUser));
      if (req.apiPath === '/settings/public') return jsonResponse({ UI_NOTICE_BANNER: NOTICE });
      if (req.apiPath === '/admin/settings') return jsonResponse({ items: [banner] });
      if (req.apiPath.startsWith('/admin/code-groups')) return jsonResponse({ items: [] });
      return undefined;
    },
    // 기본 대역은 /me를 먼저 답해 실패를 만들 수 없으므로 끄고 위에서 답한다.
    { users: false, emptyProjects: true },
  );
  return { user: userEvent.setup(), ...renderApp(path, login) };
}

/** 보조 기술이 읽을 때 쓰는 언어: 가장 가까운 lang. */
const langOf = (el: Element) => el.closest('[lang]')?.getAttribute('lang');

describe.each(LOCALES)('관리자 화면의 언어 (%s)', (locale) => {
  const label = LABELS[locale];

  it('두 새 탭의 이름과 이동이 메뉴와 탭에서 같고, 번역한 부분과 한국어 본문의 lang이 맞다', async () => {
    const { user, path } = open(locale, '/admin/codes');
    expect(await screen.findByTestId('admin-codes-page')).toBeInTheDocument();
    const tabs = within(screen.getByRole('navigation', { name: label.tabs }));
    const menu = within(screen.getByRole('navigation', { name: label.menu }));
    for (const nav of [tabs, menu]) {
      expect(nav.getByRole('link', { name: label.codes })).toHaveAttribute('aria-current', 'page');
      expect(nav.getByRole('link', { name: label.codes })).toHaveAttribute('href', '/admin/codes');
      expect(langOf(nav.getByRole('link', { name: label.codes }))).toBe(locale);
    }
    expect(langOf(screen.getByRole('heading', { level: 1, name: label.title }))).toBe(locale);
    expect(langOf(screen.getByRole('heading', { level: 2, name: '공통 코드' }))).toBe('ko');

    await user.click(tabs.getByRole('link', { name: label.settings }));
    const input = await screen.findByLabelText('전역 공지 배너');
    expect(path()).toBe('/admin/settings');
    expect(menu.getByRole('link', { name: label.settings })).toHaveAttribute('aria-current', 'page');
    expect(langOf(input)).toBe('ko');
    expect(langOf(screen.getByRole('note'))).toBe('ko');
    expect(input).toHaveAccessibleDescription(expect.stringContaining('로그인한 모든 사용자가 볼 수 있습니다'));
    expect(input).toHaveAccessibleDescription(expect.stringContaining('저장하면 내 화면 위쪽에 바로 나타나고'));
  });

  it('공지의 라벨만 번역하고 입력한 글은 그대로 두며 화면 언어로 잘못 읽히지 않게 한다', async () => {
    open(locale, '/projects', 'pm');
    const notice = await screen.findByTestId('notice-banner');
    expect(langOf(within(notice).getByText(label.notice))).toBe(locale);
    const message = within(notice).getByText(/정기 점검/);
    expect(message.textContent).toBe(NOTICE);
    expect(langOf(message)).toBe('');
    expect(langOf(screen.getByRole('heading', { level: 1 }))).toBe('ko');
  });

  it('미저장 확인 창을 화면 언어로 보이고 계속 편집하면 초안이 남는다', async () => {
    const { user, path } = open(locale, '/admin/settings');
    const input = await screen.findByLabelText('전역 공지 배너');
    await user.type(input, ' 초안');
    const link = within(screen.getByRole('navigation', { name: label.tabs })).getByRole('link', { name: label.codes });
    await user.click(link);
    const [title, body, close, stay, leave] = label.unsaved;
    const dialog = screen.getByRole('dialog', { name: title });
    expect(within(dialog).getByRole('heading')).toHaveTextContent(title);
    expect(within(dialog).getByText(body)).toBeInTheDocument();
    expect(within(dialog).getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? b.textContent)).toEqual([close, stay, leave]);
    expect(langOf(within(dialog).getByText(body))).toBe(locale);

    await user.click(within(dialog).getByRole('button', { name: stay }));
    expect(link).toHaveFocus();
    expect(input).toHaveValue(`${NOTICE} 초안`);
    expect(path()).toBe('/admin/settings');
    await user.click(link);
    await user.click(screen.getByRole('button', { name: leave }));
    expect(await screen.findByTestId('admin-codes-page')).toBeInTheDocument();
  });

  it('사용자 확인 중 연결이 끊기면 화면 언어로 알리고 다시 시도할 수 있다', async () => {
    let offline = true;
    const { user } = open(locale, '/admin/settings', 'admin', ({ apiPath }) => {
      if (apiPath === '/me' && offline) throw new TypeError('Failed to fetch');
      return undefined;
    });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(label.network);
    expect(langOf(alert)).toBe(locale);
    offline = false;
    await user.click(screen.getByRole('button', { name: label.retry }));
    expect(await screen.findByLabelText('전역 공지 배너')).toBeInTheDocument();
  });

  it('권한 안내는 화면 언어로, 사전에 없는 서버 메시지는 한국어 원문으로 알린다', async () => {
    const { user } = open(locale, '/admin/codes', 'pm', ({ apiPath, demoUser }) =>
      apiPath === '/me' && demoUser === 'qa' ? apiErrorResponse(503, 'INTERNAL_ERROR', '점검 중입니다.') : undefined,
    );
    expect(langOf(await screen.findByText(label.denied))).toBe(locale);
    await user.selectOptions(screen.getByTestId('demo-user-select'), 'qa');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('점검 중입니다.');
    expect(langOf(alert)).toBe('ko');
    expect(langOf(screen.getByRole('button', { name: label.retry }))).toBe(locale);
  });
});

it('번역하지 않은 업무 창은 영어 화면에서도 한국어로 표시한다', () => {
  document.documentElement.lang = 'en';
  render(<Modal open title="업무 창" onClose={() => {}}>본문</Modal>);
  expect(screen.getByRole('dialog', { name: '업무 창' })).toHaveAttribute('lang', 'ko');
  expect(screen.getByRole('button', { name: '모달 닫기' })).toBeInTheDocument();
});

it('영어 관리자 화면에서 한국어 서버 오류에 딸린 영문 상세는 영어로 읽는다', async () => {
  const detail = 'Service temporarily unavailable.';
  open('en', '/admin/codes', 'admin', ({ apiPath }) => apiPath === '/me'
    ? apiErrorResponse(503, 'INTERNAL_ERROR', '점검 중입니다.', [{ code: 'INTERNAL_ERROR', message: detail }])
    : undefined);
  expect(langOf(await screen.findByText('점검 중입니다.'))).toBe('ko');
  expect(langOf(screen.getByText(detail))).toBe('en');
  expect(langOf(screen.getByRole('button', { name: 'Retry' }))).toBe('en');
});
