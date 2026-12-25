import React from 'react';
import { Button, ErrorBanner, Modal } from '../../../components/CarbonUI';
import type { ScopedQuery } from '../../../hooks';
import { PdmDraftConflictNotice } from './PdmDraftConflictNotice';
import type { PdmDraftSave } from './usePdmDraftSave';

/** 편집 칸 위의 충돌 안내와 오류. 충돌이 있으면 충돌만 보여 준다. */
export function PdmDraftAlerts<Value>({
  editor,
  detailQuery,
}: {
  editor: PdmDraftSave<Value>;
  detailQuery: ScopedQuery<unknown>;
}) {
  const { conflict, formError } = editor;
  if (conflict) {
    return (
      <PdmDraftConflictNotice
        kind={conflict.kind}
        remoteVersion={conflict.remoteVersion}
        reloading={detailQuery.status === 'refreshing'}
        onReload={() => void detailQuery.reload()}
        onRebase={editor.rebase}
        onDiscard={() => editor.setDiscardOpen(true)}
      />
    );
  }
  return <ErrorBanner error={formError} onDismiss={editor.clearErrors} />;
}

/** 저장하지 않은 초안을 버릴지 묻는 창. */
export function PdmDiscardDraftModal<Value>({
  editor,
  testIdPrefix,
  children,
}: {
  editor: PdmDraftSave<Value>;
  testIdPrefix: string;
  /** 무엇을 버리는지 알리는 문구. */
  children: React.ReactNode;
}) {
  const close = () => editor.setDiscardOpen(false);
  return (
    <Modal open={editor.discardOpen} title="변경 내용을 버릴까요?" onClose={close} testId={`${testIdPrefix}-discard-modal`}>
      <p className="text-sm text-[#161616]">{children}</p>
      <div className="flex justify-end gap-2">
        <Button variant="tertiary" size="md" onClick={close}>
          취소
        </Button>
        <Button variant="danger" size="md" data-testid={`${testIdPrefix}-discard-confirm`} onClick={editor.discard}>
          버리기
        </Button>
      </div>
    </Modal>
  );
}
