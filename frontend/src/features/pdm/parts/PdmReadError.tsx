import React, { useState } from 'react';
import { ErrorBanner } from '../../../components/CarbonUI';
import type { ScopedQuery } from '../../../hooks';
import { authMessageLang, translate, type Locale } from '../../../i18n/I18nContext';
import { toDisplayError } from '../common/pdmHelpers';

type Read = Pick<ScopedQuery<unknown>, 'data' | 'error' | 'reload'>;

/** 다시 읽지 못해 화면에 남은 내용이 최신이 아닐 수 있다는 안내. 처음부터 읽지 못했으면 남은 내용이 없어 보이지 않는다. */
export const PdmOutdatedNote: React.FC<{ query: Read; locale?: Locale; saved?: boolean; className?: string }> = ({
  query,
  locale = 'ko',
  saved = false,
  className = '',
}) => {
  const kept = query.data !== null;
  if (!query.error || (!kept && !saved)) return null;
  return (
    <p role="status" lang={locale} data-testid="pdm-read-outdated" className={`text-xs text-carbon-ink ${className}`}>
      {translate(locale, saved ? 'pdmRead.saved' : 'pdmRead.failed')}
      {kept && ` ${translate(locale, 'pdmRead.outdated')}`}
    </p>
  );
};

/**
 * 조회 오류와 다시 시도 단추. 다시 읽는 동안에도 단추의 초점이 남도록 오류가 없을 때도 같은 자리에 그린다.
 * [saved]이면 이 대상에 저장한 뒤의 조회가 실패한 것이므로, 저장까지 실패한 것처럼 말하지 않는다.
 */
export const PdmReadError: React.FC<{ query: Read; locale?: Locale; saved?: boolean }> = ({ query, locale = 'ko', saved }) => (
  <>
    <PdmOutdatedNote query={query} locale={locale} saved={saved} />
    <ErrorBanner
      error={toDisplayError(query.error)}
      onReload={() => void query.reload()}
      onRetry={query.reload}
      retryLabel={translate(locale, 'pdmRead.retry')}
      retryLang={locale}
      messageLang={locale === 'ko' ? undefined : authMessageLang}
    />
  </>
);

/** 대상마다 마지막으로 저장된 버전. 화면의 내용이 그보다 앞선 것인 동안 [savedUnread]다. */
export function useSavedUnread(target: string, loadedVersion: number | undefined) {
  const [saved, setSaved] = useState<{ target: string; version: number } | null>(null);
  const watchSaved = async <R,>(answer: Promise<R>): Promise<R> => {
    const result = await answer;
    const { scopeVersion } = result as { scopeVersion?: unknown };
    if (typeof scopeVersion === 'number') setSaved({ target, version: scopeVersion });
    return result;
  };
  return { savedUnread: saved?.target === target && (loadedVersion ?? 0) < saved.version, watchSaved };
}
