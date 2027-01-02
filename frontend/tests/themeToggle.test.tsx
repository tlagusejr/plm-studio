/// <reference types="vitest/jsdom" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LanguageToggle } from '../src/components/LanguageToggle';
import { ThemeToggle } from '../src/components/ThemeToggle';
import { I18nProvider, LOCALE_STORAGE_KEY } from '../src/i18n/I18nContext';
import { applyStoredTheme, THEME_STORAGE_KEY } from '../src/theme/theme';

// Node 24의 전역 저장소 대신 테스트 창에 속한 Web Storage를 사용한다.
beforeEach(() => {
  vi.stubGlobal('localStorage', jsdom.window.localStorage);
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.removeItem(THEME_STORAGE_KEY);
  localStorage.removeItem(LOCALE_STORAGE_KEY);
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.theme;
  document.documentElement.lang = 'ko';
});

const applied = () => document.documentElement.dataset.theme;

function start() {
  applyStoredTheme();
  return render(
    <I18nProvider>
      <ThemeToggle />
      <LanguageToggle />
    </I18nProvider>,
  );
}

describe('화면 테마 설정', () => {
  it('기본은 밝은 테마이고 키보드로 바꾼 값을 저장해 다시 열어도 유지한다', async () => {
    const user = userEvent.setup();
    const first = start();
    const toggle = screen.getByRole('switch', { name: '다크 모드' });
    expect(toggle).not.toBeChecked();
    expect(applied()).toBe('light');
    await user.tab();
    expect(toggle).toHaveFocus();
    await user.keyboard(' ');
    expect(toggle).toBeChecked();
    expect(toggle).toHaveFocus();
    expect(applied()).toBe('dark');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
    first.unmount();
    delete document.documentElement.dataset.theme;

    start();
    expect(applied()).toBe('dark');
    await user.tab();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('switch', { name: '다크 모드' })).not.toBeChecked();
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('light');
  });

  it('언어를 바꾸면 이름만 번역하고 테마는 유지한다', async () => {
    const user = userEvent.setup();
    localStorage.setItem(THEME_STORAGE_KEY, 'dark');
    start();
    await user.click(screen.getByText('EN'));
    expect(screen.getByRole('switch', { name: 'Dark mode' })).toBeChecked();
    expect(applied()).toBe('dark');
  });

  it('알 수 없는 저장값은 밝은 테마로 표시한다', () => {
    localStorage.setItem(THEME_STORAGE_KEY, 'sepia');
    start();
    expect(screen.getByRole('switch')).not.toBeChecked();
    expect(applied()).toBe('light');
  });

  it('저장소를 읽지 못하면 밝은 테마로 시작한다', () => {
    localStorage.setItem(THEME_STORAGE_KEY, 'dark');
    vi.spyOn(Object.getPrototypeOf(localStorage), 'getItem').mockImplementation(() => { throw new Error('Storage disabled'); });
    start();
    expect(applied()).toBe('light');
  });

  it('저장하지 못해도 현재 화면에는 고른 테마를 쓴다', async () => {
    const user = userEvent.setup();
    start();
    vi.spyOn(Object.getPrototypeOf(localStorage), 'setItem').mockImplementation(() => { throw new Error('Storage disabled'); });
    await user.click(screen.getByRole('switch'));
    expect(screen.getByRole('switch')).toBeChecked();
    expect(applied()).toBe('dark');
  });
});
