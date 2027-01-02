import React from 'react';
import { Megaphone } from 'lucide-react';
import { usePublicSettings } from '../context/PublicSettingsContext';
import { useI18n } from '../i18n/I18nContext';

export const NoticeBanner: React.FC = () => {
  const { banner } = usePublicSettings();
  const { t } = useI18n();
  if (!banner) return null;

  return (
    <div role="status" data-testid="notice-banner" className="flex items-start gap-3 border-l-4 border-carbon-accent bg-carbon-selected p-4 text-sm text-carbon-ink">
      <Megaphone className="h-5 w-5 shrink-0 text-carbon-accent" aria-hidden="true" />
      <strong className="shrink-0">{t('notice.label')}</strong>
      <span lang="" className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{banner}</span>
    </div>
  );
};
