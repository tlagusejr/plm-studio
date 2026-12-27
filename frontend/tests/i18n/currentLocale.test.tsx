import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { I18nProvider, LOCALE_STORAGE_KEY, useCurrentLocale, useI18n } from '../../src/i18n/I18nContext';

afterEach(() => localStorage.removeItem(LOCALE_STORAGE_KEY));

it('공급자 없이 저장한 언어를 읽고 지원하지 않는 값이면 기본 언어를 쓴다', () => {
  localStorage.setItem(LOCALE_STORAGE_KEY, 'en');
  const { result, rerender } = renderHook(useCurrentLocale);
  expect(result.current).toBe('en');
  localStorage.setItem(LOCALE_STORAGE_KEY, 'unknown');
  rerender();
  expect(result.current).toBe('ko');
});

it('다른 탭이 저장한 값보다 현재 공급자가 선택한 언어를 우선한다', () => {
  const { result, rerender } = renderHook(() => [useCurrentLocale(), useI18n().setLocale] as const, { wrapper: I18nProvider });
  act(() => result.current[1]('en'));
  localStorage.setItem(LOCALE_STORAGE_KEY, 'ko');
  rerender();
  expect(result.current[0]).toBe('en');
  act(() => result.current[1]('ko'));
  expect(result.current[0]).toBe('ko');
});
