import React, { useRef } from 'react';
import { useI18n, type Locale } from '../i18n/I18nContext';

const OPTIONS: Array<{ code: Locale; shortLabel: string; labelKey: 'lang.koLabel' | 'lang.enLabel' }> = [
  { code: 'ko', shortLabel: 'KO', labelKey: 'lang.koLabel' },
  { code: 'en', shortLabel: 'EN', labelKey: 'lang.enLabel' },
];

export const LanguageToggle: React.FC<{ tone?: 'light' | 'dark' }> = ({ tone = 'light' }) => {
  const { locale, setLocale, t } = useI18n();
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const handleKeyDown = (index: number, e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const nextIndex = (index + (e.key === 'ArrowRight' ? 1 : -1) + OPTIONS.length) % OPTIONS.length;
      const nextOption = OPTIONS[nextIndex];
      setLocale(nextOption.code);
      buttonRefs.current[nextIndex]?.focus();
    }
  };

  const containerClass =
    tone === 'dark'
      ? 'inline-flex items-center border border-carbon-inverse-line bg-carbon-inverse-surface shrink-0'
      : 'inline-flex items-center border border-carbon-hairline-control bg-carbon-surface-1 shrink-0';

  return (
    <div
      role="group"
      aria-label={t('lang.groupLabel')}
      data-testid="language-toggle"
      className={containerClass}
    >
      {OPTIONS.map((opt, index) => {
        const active = locale === opt.code;
        const activeClass =
          tone === 'dark'
            ? 'bg-carbon-primary text-carbon-on-fill font-semibold'
            : 'bg-carbon-secondary text-carbon-on-fill font-semibold';
        const inactiveClass =
          tone === 'dark'
            ? 'bg-transparent text-carbon-inverse-muted hover:bg-carbon-inverse-hover hover:text-carbon-on-fill'
            : 'bg-transparent text-carbon-ink-muted hover:bg-carbon-surface-2 hover:text-carbon-ink';
        const dividerClass =
          index > 0 ? (tone === 'dark' ? 'border-l border-carbon-inverse-line' : 'border-l border-carbon-hairline-medium') : '';

        return (
          <button
            key={opt.code}
            ref={(el) => {
              buttonRefs.current[index] = el;
            }}
            type="button"
            data-testid={`lang-toggle-${opt.code}`}
            aria-pressed={active}
            aria-label={`${t(opt.labelKey)} (${opt.shortLabel})`}
            title={t(opt.labelKey)}
            onClick={() => setLocale(opt.code)}
            onKeyDown={(e) => handleKeyDown(index, e)}
            className={`h-8 px-1.5 sm:px-2 text-[11px] leading-none tracking-wide transition-colors ${dividerClass} ${
              active ? activeClass : inactiveClass
            }`}
          >
            {opt.shortLabel}
          </button>
        );
      })}
    </div>
  );
};
