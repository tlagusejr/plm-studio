import React from 'react';
import { Megaphone } from 'lucide-react';
import { usePublicSettings } from '../context/PublicSettingsContext';

export const NoticeBanner: React.FC = () => {
  const { banner } = usePublicSettings();
  if (!banner) return null;

  return (
    <div role="status" data-testid="notice-banner" className="flex items-start gap-3 border-l-4 border-[#0f62fe] bg-[#edf5ff] p-4 text-sm text-[#161616]">
      <Megaphone className="h-5 w-5 shrink-0 text-[#0f62fe]" aria-hidden="true" />
      <strong className="shrink-0">공지</strong>
      <span className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{banner}</span>
    </div>
  );
};
