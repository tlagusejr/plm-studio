import React from 'react';
import { Trash2 } from 'lucide-react';
import { Button, Modal } from '../../../components/CarbonUI';
import { translate, useCurrentLocale } from '../../../i18n/I18nContext';

interface WbsDeleteConfirmProps {
  /** 지울 작업의 이름. null이면 닫혀 있다. */
  title: string | null;
  /** 하위 작업이나 의존선이 있으면 서버가 거절한다. 막지는 않고 미리 알린다. */
  inUse: boolean;
  unsaved: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export const WbsDeleteConfirm: React.FC<WbsDeleteConfirmProps> = ({ title, inUse, unsaved, onCancel, onConfirm }) => {
  const locale = useCurrentLocale();
  return (
    <Modal
      open={title !== null}
      title={translate(locale, 'wbs.delete.title', { title: title ?? '' })}
      onClose={onCancel}
      testId="delete-task-modal"
      closeLabel={translate(locale, 'wbs.delete.close')}
      lang={locale}
      maxWidthClass="max-w-md [&_h2]:line-clamp-2 [&_h2]:break-all"
    >
      <p className="text-sm text-carbon-ink break-words" data-testid="delete-task-name">
        {translate(locale, 'wbs.delete.message', { title: title ?? '' })}
      </p>
      {inUse && <p className="text-xs text-carbon-ink-muted" data-testid="delete-task-in-use">{translate(locale, 'wbs.delete.inUse')}</p>}
      {unsaved && <p className="text-xs font-semibold text-carbon-ink" data-testid="delete-task-unsaved">{translate(locale, 'wbs.delete.unsaved')}</p>}
      <div className="flex flex-wrap justify-end gap-2 pt-2 border-t border-carbon-hairline">
        <Button variant="tertiary" data-testid="cancel-delete-task-btn" onClick={onCancel}>{translate(locale, 'wbs.delete.cancel')}</Button>
        <Button variant="danger" data-testid="confirm-delete-task-btn" onClick={onConfirm}>
          <Trash2 className="w-4 h-4" aria-hidden="true" />
          {translate(locale, 'wbs.delete.confirm')}
        </Button>
      </div>
    </Modal>
  );
};
