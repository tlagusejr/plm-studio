import { useSyncExternalStore } from 'react';

export type Theme = 'light' | 'dark';

// index.html의 첫 화면 스크립트도 같은 키와 값을 쓴다.
export const THEME_STORAGE_KEY = 'plm_studio_theme';
export const DEFAULT_THEME: Theme = 'light';

const listeners = new Set<() => void>();

/** 지금 적용된 테마. `<html data-theme>`이 기준이라 포털로 띄운 창도 같은 색을 쓴다. */
function currentTheme(): Theme {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : DEFAULT_THEME;
}

function applyTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
  listeners.forEach((listener) => listener());
}

/** 저장값을 적용한다. 값이 없거나 알 수 없거나 저장소를 읽지 못하면 밝은 테마를 쓴다. */
export function applyStoredTheme(): void {
  let saved: string | null = null;
  try {
    saved = window.localStorage.getItem(THEME_STORAGE_KEY);
  } catch {
    // 저장소를 막은 브라우저에서는 기본 테마로 시작한다.
  }
  applyTheme(saved === 'dark' ? 'dark' : DEFAULT_THEME);
}

/** 저장하지 못해도 이 탭을 새로 고칠 때까지는 고른 테마를 쓴다. */
export function setTheme(theme: Theme): void {
  applyTheme(theme);
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // 화면에는 이미 적용했다.
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 언어 설정처럼 다른 탭에서 바꾼 값은 현재 탭에 반영하지 않는다. */
export function useTheme(): Theme {
  return useSyncExternalStore(subscribe, currentTheme);
}
