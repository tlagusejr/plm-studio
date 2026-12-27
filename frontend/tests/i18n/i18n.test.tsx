/// <reference types="vitest/jsdom" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../../src/App';
import { LanguageToggle } from '../../src/components/LanguageToggle';
import { I18nProvider, useI18n } from '../../src/i18n/I18nContext';
import { localizedName } from '../../src/i18n/codeLabel';
import { FakeAdminServer } from '../admin/adminHarness';
import { apiErrorResponse, jsonResponse, stubFetch } from '../httpMocks';
import { renderApp } from '../lateWriteHarness';

const storageKey = 'plm_studio_locale';

// Node 24의 전역 저장소 대신 테스트 창에 속한 Web Storage를 사용한다.
beforeEach(() => {
  vi.stubGlobal('localStorage', jsdom.window.localStorage);
});

afterEach(() => {
  localStorage.removeItem(storageKey);
  vi.unstubAllGlobals();
  document.documentElement.lang = 'ko';
});

function Example() {
  const { t } = useI18n();
  return (
    <>
      <LanguageToggle />
      <span>{t('header.demoUserInactive', { login: 'demo$&' })}</span>
    </>
  );
}

function mountExample() {
  return render(<I18nProvider><Example /></I18nProvider>);
}

describe('언어 설정', () => {
  it('기본 한국어에서 키보드로 영어를 선택하면 문구, 문서 언어, 저장값이 바뀌며 다시 열어도 유지된다', async () => {
    const user = userEvent.setup();
    const first = mountExample();
    expect(document.documentElement.lang).toBe('ko');
    expect(screen.getByText('demo$& (비활성)')).toBeInTheDocument();
    await user.tab();
    expect(screen.getByRole('button', { name: '한국어 (KO)', pressed: true })).toHaveFocus();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('button', { name: 'English (EN)', pressed: true })).toHaveFocus();
    expect(document.documentElement.lang).toBe('en');
    expect(localStorage.getItem(storageKey)).toBe('en');
    first.unmount();
    document.documentElement.lang = 'ko';
    mountExample();
    expect(screen.getByText('demo$& (Inactive)')).toBeInTheDocument();
    expect(document.documentElement.lang).toBe('en');
    await user.tab();
    await user.keyboard('{Enter}');
    expect(localStorage.getItem(storageKey)).toBe('ko');
    expect(document.documentElement.lang).toBe('ko');
  });

  it('알 수 없는 저장 언어는 한국어로 표시한다', () => {
    localStorage.setItem(storageKey, 'fr');
    mountExample();
    expect(screen.getByRole('button', { name: '한국어 (KO)', pressed: true })).toBeInTheDocument();
    expect(document.documentElement.lang).toBe('ko');
  });

  it.each(['getItem', 'setItem'] as const)('저장소 %s 예외가 나면 한국어로 표시한다', async (method) => {
    const user = userEvent.setup();
    localStorage.setItem(storageKey, 'en');
    vi.spyOn(Object.getPrototypeOf(localStorage), method).mockImplementation(() => { throw new Error('Storage disabled'); });
    mountExample();
    if (method === 'setItem') {
      await user.click(screen.getByText('KO'));
      await user.click(screen.getByText('EN'));
    }
    expect(screen.getByText('demo$& (비활성)')).toBeInTheDocument();
    expect(document.documentElement.lang).toBe('ko');
  });

  it('공통 코드의 현재 언어 이름을 고르고 비어 있으면 다른 언어 이름을 쓴다', () => {
    const item = { nameKo: '검증', nameEn: 'Verification' };
    expect(localizedName(item, 'ko')).toBe('검증');
    expect(localizedName(item, 'en')).toBe('Verification');
    expect(localizedName({ ...item, nameEn: ' ' }, 'en')).toBe('검증');
    expect(localizedName({ ...item, nameKo: null }, 'ko')).toBe('Verification');
    expect(localizedName({}, 'en')).toBe('');
  });
});

describe('공통 화면 번역', () => {
  it('주 메뉴와 관리자 탭을 함께 전환하고 사용자 변경 후 권한 안내도 전환한다', async () => {
    const user = userEvent.setup();
    new FakeAdminServer().install();
    renderApp('/admin/users', 'admin');
    await screen.findByRole('navigation', { name: '관리자 화면' });
    await user.click(screen.getByText('EN'));
    const menu = within(screen.getByRole('navigation', { name: 'Main navigation' }));
    const tabs = ['Users', 'Audit Log', 'Operations & Monitoring', 'Cache', 'Common Codes', 'System Settings', 'Permission Matrix', 'Numbering Rules'];
    expect(menu.getAllByRole('link').map((link) => link.textContent)).toEqual([
      'Dashboard', 'Projects', 'Approvals', 'Issues / Risks', 'Parts', 'BOM', 'Documents', 'ECR', 'ECO', 'ECN', ...tabs,
    ]);
    const admin = within(screen.getByRole('navigation', { name: 'Administration tabs' }));
    expect(admin.getAllByRole('link').map((link) => link.textContent)).toEqual(tabs);
    await user.selectOptions(screen.getByLabelText('Switch demo user'), 'pm');
    expect(await screen.findByText('Administrator access required')).toBeInTheDocument();
    await user.click(screen.getByText('KO'));
    expect(screen.getByText('관리자만 볼 수 있습니다')).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: '주 메뉴' })).toHaveTextContent('대시보드');
  });

  it('로그인 입력과 검증 결과를 유지해 번역하고 계정 액션 및 비밀번호 변경 창에 같은 언어를 쓴다', async () => {
    const user = userEvent.setup();
    const account = { id: 'u-1', login: 'qa', displayName: '검증', systemRole: 'USER', authMode: 'SESSION' };
    let firstAttempt = true;
    stubFetch(({ apiPath }) => {
      if (apiPath === '/demo/users') return apiErrorResponse(404, 'NOT_FOUND');
      if (apiPath === '/auth/me') return apiErrorResponse(401, 'UNAUTHENTICATED');
      if (apiPath === '/auth/login' && firstAttempt) {
        firstAttempt = false;
        return apiErrorResponse(401, 'UNAUTHENTICATED', '아이디 또는 비밀번호가 올바르지 않습니다. 여러 번 실패하면 계정이 일시 잠길 수 있습니다.');
      }
      if (apiPath === '/auth/login') return jsonResponse(account);
      if (apiPath === '/auth/logout') return apiErrorResponse(500, 'INTERNAL_ERROR');
    }, { users: false });
    render(<MemoryRouter initialEntries={['/admin/users']}><App /></MemoryRouter>);
    await user.type(await screen.findByLabelText('아이디'), account.login);
    await user.click(screen.getByRole('button', { name: '로그인' }));
    expect(screen.getByRole('alert')).toHaveTextContent('비밀번호를 입력하세요.');
    await user.click(screen.getByText('EN'));
    expect(screen.getByLabelText('Username')).toHaveValue(account.login);
    expect(screen.getByRole('alert')).toHaveTextContent('Please enter your password.');
    await user.type(screen.getByLabelText('Password'), crypto.randomUUID());
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    const failure = await screen.findByTestId('api-error-banner');
    expect(failure).toHaveTextContent('Incorrect username or password.');
    expect(failure).toHaveTextContent('trace-test');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    await user.click(await screen.findByRole('button', { name: 'Change password' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Change password' }));
    expect(dialog.getByLabelText('Current password')).toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));
    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to sign out. Please try again.');
    await user.click(screen.getByText('KO'));
    expect(screen.getByRole('alert')).toHaveTextContent('로그아웃하지 못했습니다. 다시 시도하세요.');
    expect(screen.getByRole('button', { name: '비밀번호 변경' })).toBeInTheDocument();
  });
});

describe('프로젝트 선택기의 미저장 확인 창', () => {
  it.each(['visible', 'hidden', 'moved'])('닫을 때 선택기와 현재 초점을 확인한다 (%s)', async (state) => {
    const user = userEvent.setup();
    stubFetch(({ apiPath }) => {
      if (apiPath === '/projects') return jsonResponse({ items: [{ id: 'p1', code: 'TEST', name: '합성 프로젝트' }] });
      if (apiPath === '/admin/settings') return jsonResponse({ items: [
        { key: 'UPLOAD_POLICY_NOTICE', description: '안내', value: '', valueType: 'STRING', isPublic: true, version: 1 },
      ] });
    }, { users: [{ id: 'admin', login: 'admin', displayName: '관리자', systemRole: 'ADMIN' }] });
    renderApp('/admin/settings', 'admin');
    const input = await screen.findByLabelText('안내');
    await user.type(input, '초안');
    const select = screen.getByTestId('global-project-select');
    await user.selectOptions(select, 'p1');
    expect(await screen.findByTestId('unsaved-stay-btn')).toHaveFocus();
    // jsdom은 반응형 CSS로 숨긴 요소에도 초점을 주므로 브라우저의 복귀 실패를 모사한다.
    if (state !== 'visible') vi.spyOn(select, 'focus').mockImplementation(() => {
      if (state === 'moved') input.focus();
    });
    await user.keyboard('{Escape}');
    const home = screen.getByRole('link', { name: 'PLM Studio' });
    expect(state === 'visible' ? select : state === 'hidden' ? home : input).toHaveFocus();
    expect(input).toHaveValue('초안');
    expect(select).toHaveValue('');
  });
});
