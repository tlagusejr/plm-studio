import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { ApiError } from '../api/client';
import { enMessages } from './en';
import { koMessages, type MessageKey } from './ko';

export type Locale = 'ko' | 'en';
export type MessageParams = Record<string, string | number>;

export const LOCALE_STORAGE_KEY = 'plm_studio_locale';
export const DEFAULT_LOCALE: Locale = 'ko';

const MESSAGES: Record<Locale, Record<MessageKey, string>> = {
  ko: koMessages,
  en: enMessages,
};

export function isLocale(value: unknown): value is Locale {
  return value === 'ko' || value === 'en';
}

export function formatMessage(template: string, params?: MessageParams): string {
  if (!params) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name: string) => {
    if (Object.prototype.hasOwnProperty.call(params, name)) {
      return String(params[name]);
    }
    return match;
  });
}

export function translate(locale: Locale, key: MessageKey, params?: MessageParams): string {
  const dict = MESSAGES[locale] ?? koMessages;
  const template = dict[key] ?? koMessages[key];
  return formatMessage(template, params);
}

export function readStoredLocale(): Locale {
  try {
    const saved = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    return isLocale(saved) ? saved : DEFAULT_LOCALE;
  } catch {
    return DEFAULT_LOCALE;
  }
}

export interface I18nContextValue {
  locale: Locale;
  setLocale: (next: Locale) => void;
  t: (key: MessageKey, params?: MessageParams) => string;
}

// 인증 API는 서로 다른 사유에 같은 오류 코드를 쓴다. 확인된 문구만 번역하고 나머지는 원문으로 둔다.
const authMessages: MessageKey[] = [
  'login.invalidCredentials', 'login.passwordRequired', 'header.logoutFailed',
  'passwordModal.currentRequired', 'passwordModal.currentIncorrect', 'passwordModal.samePassword',
  'passwordModal.policyInvalid', 'error.network', 'error.requestFailed',
];

// 서버가 언어를 보내지 않으므로 번역 후에도 한글이 남은 문구만 한국어로 표시한다.
export function authMessageLang(message: string) {
  return /\p{Script=Hangul}/u.test(message) ? 'ko' : undefined;
}

export function localizedAuthError(error: ApiError | MessageKey | null, t: I18nContextValue['t']) {
  if (!error) return null;
  if (typeof error === 'string') return t(error);
  const params = { status: error.status };
  const key = authMessages.find((key) => translate('ko', key, params) === error.message);
  if (!key || t(key, params) === error.message) return error;
  const message = t(key, params);
  return new ApiError(error.status, {
    ...error,
    message,
    violations: error.violations.map((v) => v.message === error.message ? { ...v, message } : v),
  });
}

const I18nContext = createContext<I18nContextValue | null>(null);

export const I18nProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [locale, setLocaleState] = useState<Locale>(readStoredLocale);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  const setLocale = useCallback((next: Locale) => {
    const resolved = isLocale(next) ? next : DEFAULT_LOCALE;
    try {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, resolved);
      setLocaleState(resolved);
    } catch {
      setLocaleState(DEFAULT_LOCALE);
    }
  }, []);

  const value = useMemo<I18nContextValue>(() => ({
    locale,
    setLocale,
    t: (key, params) => translate(locale, key, params),
  }), [locale, setLocale]);

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
};

/** 다른 탭의 저장값은 현재 탭의 언어를 바꾸지 않는다. 단독 화면만 저장값을 읽는다. */
export function useCurrentLocale(): Locale {
  return useContext(I18nContext)?.locale ?? readStoredLocale();
}

export function useI18n(): I18nContextValue {
  const context = useContext(I18nContext);
  if (!context) throw new Error('useI18n requires an I18nProvider');
  return context;
}

export type { MessageKey };
