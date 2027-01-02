import React from 'react';
import { StatusBadge } from '../../../components/CarbonUI';
import { translate, useCurrentLocale } from '../../../i18n/I18nContext';

/**
 * 문서 개정에 체크인한 파일이 없다는 표시. 색만으로 알리지 않고 아이콘과 글자를 함께 쓴다.
 * `false`일 때만 보인다. null이나 값이 없으면 문서가 아니거나 기록 전의 자료라서 없다고 단정하지 않는다.
 */
export const MissingFileNotice: React.FC<{
  fileAttached: boolean | null | undefined;
  /** 값을 주면 설명도 보여 준다. 이 범위가 파일 없는 문서의 상신을 막는지에 따라 문구가 다르다. */
  required?: boolean;
  testId?: string;
}> = ({ fileAttached, required, testId = 'pdm-missing-file' }) => {
  const locale = useCurrentLocale();
  if (fileAttached !== false) return null;
  return (
    <span lang={locale} data-testid={testId} className="inline-flex flex-wrap items-center gap-1.5">
      <StatusBadge tone="warning" label={translate(locale, 'pdmFile.missing')} />
      {required !== undefined && (
        <span className="text-[11px] text-carbon-ink whitespace-normal">
          {translate(locale, required ? 'pdmFile.missingBlocked' : 'pdmFile.missingAllowed')}
        </span>
      )}
    </span>
  );
};
