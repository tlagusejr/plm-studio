import React from 'react';
import { Moon, Sun } from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import { setTheme, useTheme } from '../theme/theme';

export const ThemeToggle: React.FC<{ tone?: 'light' | 'dark' }> = ({ tone = 'light' }) => {
  const { t } = useI18n();
  const dark = useTheme() === 'dark';
  const Icon = dark ? Moon : Sun;
  const colorClass =
    tone === 'dark'
      ? `border-carbon-inverse-line ${
          dark
            ? 'bg-carbon-primary text-carbon-on-fill'
            : 'bg-carbon-inverse-surface text-carbon-inverse-muted hover:bg-carbon-inverse-hover hover:text-carbon-on-fill'
        }`
      : `border-carbon-hairline-control ${
          dark
            ? 'bg-carbon-secondary text-carbon-on-fill'
            : 'bg-carbon-surface-1 text-carbon-ink-muted hover:bg-carbon-surface-2 hover:text-carbon-ink'
        }`;

  return (
    <button
      type="button"
      role="switch"
      aria-checked={dark}
      aria-label={t('theme.dark')}
      title={t('theme.dark')}
      data-testid="theme-toggle"
      onClick={() => setTheme(dark ? 'light' : 'dark')}
      className={`h-8 w-7 sm:w-8 shrink-0 inline-flex items-center justify-center border ${colorClass}`}
    >
      <Icon className="w-4 h-4" aria-hidden="true" />
    </button>
  );
};
