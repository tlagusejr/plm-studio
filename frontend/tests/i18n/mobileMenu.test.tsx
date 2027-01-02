/// <reference types="vitest/jsdom" />
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { SessionProvider } from '../../src/context/SessionContext';
import { UnsavedChangesProvider, useUnsavedGuard } from '../../src/context/UnsavedChangesContext';
import { I18nProvider } from '../../src/i18n/I18nContext';
import { AppShell } from '../../src/shell/AppShell';
import { THEME_STORAGE_KEY } from '../../src/theme/theme';
import { stubFetch } from '../httpMocks';

const LABELS = {
  ko: { open: '메뉴 열기', close: '메뉴 닫기', drawer: '모바일 탐색 메뉴', last: 'ECN', projects: '프로젝트' },
  en: { open: 'Open menu', close: 'Close menu', drawer: 'Mobile navigation menu', last: 'ECN', projects: 'Projects' },
} as const;

// Node 24의 전역 저장소 대신 테스트 창에 속한 Web Storage를 사용한다.
beforeEach(() => {
  vi.stubGlobal('localStorage', jsdom.window.localStorage);
});

afterEach(() => {
  localStorage.removeItem('plm_studio_locale');
  localStorage.removeItem(THEME_STORAGE_KEY);
  delete document.documentElement.dataset.theme;
  vi.unstubAllGlobals();
  document.documentElement.lang = 'ko';
});

const Draft: React.FC = () => {
  useUnsavedGuard(true, () => {});
  return <p>초안</p>;
};

async function openMenu(locale: 'ko' | 'en', content: React.ReactNode = <button type="button">본문 버튼</button>) {
  localStorage.setItem('plm_studio_locale', locale);
  stubFetch(() => undefined);
  render(
    <MemoryRouter initialEntries={['/dashboard']}>
      <SessionProvider initialLogin="pm">
        <I18nProvider>
          <UnsavedChangesProvider>
            <AppShell>{content}</AppShell>
          </UnsavedChangesProvider>
        </I18nProvider>
      </SessionProvider>
    </MemoryRouter>,
  );
  const label = LABELS[locale];
  const user = userEvent.setup();
  const trigger = await screen.findByRole('button', { name: label.open });
  act(() => trigger.focus());
  await user.keyboard('{Enter}');
  const drawer = screen.getByRole('dialog', { name: label.drawer });
  return {
    user,
    label,
    trigger,
    drawer,
    close: within(drawer).getByRole('button', { name: label.close }),
    last: within(drawer).getByRole('link', { name: label.last }),
  };
}

const closed = () => expect(screen.queryByTestId('mobile-nav-drawer')).not.toBeInTheDocument();

describe.each(['ko', 'en'] as const)('모바일 메뉴 키보드 조작 (%s)', (locale) => {
  it('열면 닫기 버튼으로 초점이 가고 Tab과 Shift+Tab이 메뉴 안에서만 돌며 뒤 화면은 조작할 수 없다', async () => {
    const { user, trigger, drawer, close, last } = await openMenu(locale);
    expect(close).toHaveFocus();
    expect(trigger).toHaveAttribute('aria-expanded', 'true');

    await user.tab({ shift: true });
    expect(last).toHaveFocus();
    await user.tab();
    expect(close).toHaveFocus();
    // 링크와 닫기 버튼, 다크 모드 스위치
    const count = within(drawer).getAllByRole('link').length + 2;
    for (let i = 0; i < count; i += 1) {
      await user.tab();
      expect(drawer).toContainElement(document.activeElement as HTMLElement);
    }
    expect(close).toHaveFocus();

    expect(drawer.closest('[inert]')).toBeNull();
    for (const hidden of ['mobile-menu-button', 'language-toggle', 'demo-user-select']) {
      expect(screen.getByTestId(hidden).closest('[inert]')).not.toBeNull();
    }
    expect(screen.getByText('본문 버튼').closest('[inert]')).not.toBeNull();
    expect(document.documentElement.lang).toBe(locale);
  });

  it('닫기 버튼 다음의 스위치로 테마를 바꿔도 메뉴와 초점을 유지하고, 가려진 머리글 스위치는 조작할 수 없다', async () => {
    const { user, drawer } = await openMenu(locale);
    const name = locale === 'ko' ? '다크 모드' : 'Dark mode';
    const toggle = within(drawer).getByRole('switch', { name });
    await user.tab();
    expect(toggle).toHaveFocus();
    await user.keyboard(' ');
    expect(toggle).toBeChecked();
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
    expect(toggle).toHaveFocus();
    expect(screen.getByTestId('mobile-nav-drawer')).toBe(drawer);
    const others = screen.getAllByTestId('theme-toggle').filter((el) => el !== toggle);
    expect(others).toHaveLength(1);
    expect(others[0].closest('[inert]')).not.toBeNull();
  });

  it('초점이 메뉴 밖으로 빠져도 Tab을 누르면 메뉴로 돌아온다', async () => {
    const { user, close, last } = await openMenu(locale);
    act(() => close.blur());
    await user.tab();
    expect(close).toHaveFocus();
    act(() => close.blur());
    await user.tab({ shift: true });
    expect(last).toHaveFocus();
  });

  it.each(['Escape', '닫기 버튼', '배경'])('닫기(%s): 메뉴 열기 버튼으로 초점이 돌아오고 뒤 화면을 다시 쓴다', async (how) => {
    const { user, trigger, drawer, close } = await openMenu(locale);
    expect(close).toHaveFocus();
    if (how === 'Escape') await user.keyboard('{Escape}');
    else if (how === '닫기 버튼') await user.keyboard('{Enter}');
    else await user.click(drawer.lastElementChild as HTMLElement);
    closed();
    expect(close).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(document.querySelector('[inert]')).toBeNull();
  });

  it('메뉴에서 화면을 옮기면 메뉴가 닫히고 메뉴 열기 버튼으로 초점이 돌아온다', async () => {
    const { user, label, trigger, drawer } = await openMenu(locale);
    act(() => within(drawer).getByRole('link', { name: label.projects }).focus());
    await user.keyboard('{Enter}');
    await waitFor(closed);
    expect(trigger).toHaveFocus();
    expect(document.querySelector('[inert]')).toBeNull();
  });
});

describe('모바일 메뉴와 다른 상태의 겹침', () => {
  it('메뉴 위에 이동 확인 창이 뜨면 Escape는 확인 창만 닫고, 메뉴의 링크로 초점이 돌아온다', async () => {
    const { user, trigger, drawer } = await openMenu('ko', <Draft />);
    const link = within(drawer).getByRole('link', { name: '프로젝트' });
    act(() => link.focus());
    await user.keyboard('{Enter}');
    expect(screen.getByTestId('unsaved-changes-modal')).toBeInTheDocument();

    // 초점이 창 밖으로 빠져도 Escape 한 번에 두 층이 함께 닫히면 안 된다.
    act(() => (document.activeElement as HTMLElement).blur());
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('unsaved-changes-modal')).not.toBeInTheDocument();
    expect(screen.getByTestId('mobile-nav-drawer')).toBe(drawer);
    expect(link).toHaveFocus();

    await user.keyboard('{Escape}');
    closed();
    expect(trigger).toHaveFocus();
    expect(document.querySelector('[inert]')).toBeNull();
  });

  it('확인 창에서 버리고 이동하면 메뉴까지 닫히고 뒤 화면을 다시 쓴다', async () => {
    const { user, trigger, drawer } = await openMenu('ko', <Draft />);
    await user.click(within(drawer).getByRole('link', { name: '프로젝트' }));
    await user.click(screen.getByTestId('unsaved-leave-btn'));
    await waitFor(closed);
    expect(trigger).toHaveFocus();
    expect(document.querySelector('[inert]')).toBeNull();
  });

  it('메뉴를 연 채 넓은 화면이 되면 닫아서 뒤 화면을 막은 상태로 두지 않는다', async () => {
    const media = Object.assign(new EventTarget(), { matches: false });
    vi.stubGlobal('matchMedia', vi.fn(() => media));
    await openMenu('en');
    expect(window.matchMedia).toHaveBeenCalledWith('(min-width: 1024px)');
    act(() => {
      media.matches = true;
      media.dispatchEvent(new Event('change'));
    });
    closed();
    expect(document.querySelector('[inert]')).toBeNull();
  });

  it.each([
    ['ko', 'Escape'],
    ['ko', '계속 편집'],
    ['en', 'Escape'],
    ['en', '계속 편집'],
  ] as const)('확인 창을 연 채 넓은 화면이 되면(%s) %s 뒤 머리글의 PLM Studio 링크로 초점이 간다', async (locale, how) => {
    const media = Object.assign(new EventTarget(), { matches: false });
    vi.stubGlobal('matchMedia', vi.fn(() => media));
    const { user, label, drawer } = await openMenu(locale, <Draft />);
    act(() => within(drawer).getByRole('link', { name: label.projects }).focus());
    await user.keyboard('{Enter}');
    act(() => {
      media.matches = true;
      media.dispatchEvent(new Event('change'));
    });
    closed();
    // 메뉴가 닫혀도 확인 창의 초점은 빼앗지 않는다.
    expect(screen.getByTestId('unsaved-stay-btn')).toHaveFocus();
    await user.keyboard(how === 'Escape' ? '{Escape}' : '{Enter}');
    expect(screen.queryByTestId('unsaved-changes-modal')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'PLM Studio' })).toHaveFocus();
    expect(screen.getByText('초안')).toBeInTheDocument();
    expect(document.querySelector('[inert]')).toBeNull();
  });
});
