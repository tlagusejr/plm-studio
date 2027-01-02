import React, { useEffect, useRef } from 'react';
import { Button, ErrorBanner, Modal } from '../../../components/CarbonUI';
import type { ScopedQuery } from '../../../hooks';
import { authMessageLang } from '../../../i18n/I18nContext';
import { PdmDraftConflictNotice } from './PdmDraftConflictNotice';
import type { PdmDraftSave } from './usePdmDraftSave';

/** 편집 칸 위의 충돌 안내와 오류. 충돌이 있으면 충돌만 보여 준다. */
export function PdmDraftAlerts<Value>({
  editor,
  detailQuery,
  lang,
  dismissLabel,
}: {
  editor: PdmDraftSave<Value>;
  detailQuery: ScopedQuery<unknown>;
  /** 오류 알림을 번역한 화면의 언어. 서버 문구는 한글이 있으면 한국어로 표시한다. */
  lang?: string;
  dismissLabel?: string;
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
  if (!lang || !formError) return <ErrorBanner error={formError} onDismiss={editor.clearErrors} />;
  return (
    <div lang={lang}>
      <ErrorBanner error={formError} onDismiss={editor.clearErrors} dismissLabel={dismissLabel} messageLang={authMessageLang} />
    </div>
  );
}

/** 저장하지 않은 초안을 버릴지 묻는 창. */
export function PdmDiscardDraftModal<Value>({
  editor,
  testIdPrefix,
  focusTargetId,
  children,
}: {
  editor: PdmDraftSave<Value>;
  testIdPrefix: string;
  /** 버리기 확정 뒤 초점을 옮길 입력 요소 id. 없으면 편집 폼의 첫 활성 입력으로 옮긴다. */
  focusTargetId?: string;
  /** 무엇을 버리는지 알리는 문구. */
  children: React.ReactNode;
}) {
  const confirmedRef = useRef(false);
  useEffect(() => {
    if (editor.discardOpen || !confirmedRef.current) return;
    confirmedRef.current = false;
    const active = document.activeElement;
    if (active && active !== document.body && !active.matches(':disabled')) return;
    const form = document.querySelector<HTMLElement>(`[data-testid="${testIdPrefix}-edit-form"]`);
    const target =
      (focusTargetId ? document.getElementById(focusTargetId) : null) ??
      form?.querySelector<HTMLElement>(
        'input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled])',
      ) ??
      form?.querySelector<HTMLElement>('h1, h2, h3, h4');
    if (target) {
      if (!target.matches('input, textarea, select, button, a[href]') && !target.hasAttribute('tabindex')) {
        target.tabIndex = -1;
      }
      target.focus();
    }
  }, [editor.discardOpen, focusTargetId, testIdPrefix]);

  const close = () => editor.setDiscardOpen(false);
  return (
    <Modal open={editor.discardOpen} title="변경 내용을 버릴까요?" onClose={close} testId={`${testIdPrefix}-discard-modal`}>
      <p className="text-sm text-carbon-ink">{children}</p>
      <div className="flex justify-end gap-2">
        <Button variant="tertiary" size="md" onClick={close}>
          취소
        </Button>
        <Button
          variant="danger"
          size="md"
          data-testid={`${testIdPrefix}-discard-confirm`}
          onClick={() => {
            confirmedRef.current = true;
            editor.discard();
          }}
        >
          버리기
        </Button>
      </div>
    </Modal>
  );
}
