import { useEffect, useState } from 'react';
import type { ApiError, RequestContext } from '../../../api/client';
import type { PdmItemResponse, PdmWriteResponse } from '../../../api/types';
import { useSession } from '../../../context/SessionContext';
import { useUnsavedGuard } from '../../../context/UnsavedChangesContext';
import { useScopedMutation, useVersionedDraft, type ScopedQuery, type VersionedDraft } from '../../../hooks';
import type { BomConflict } from '../contract/bomView';
import { draftConflict } from './pdmDraftState';
import { isStaleVersion, toDisplayError } from './pdmHelpers';

export interface PdmDraftSaveOptions<Item, Value, Payload> {
  scopeId: string;
  /** detailQuery와 같은 대상. */
  targetId: string;
  detailQuery: ScopedQuery<PdmItemResponse<Item>>;
  editable: boolean;
  toValue: (item: Item) => Value;
  /** 보내기 전에 알릴 문제. 없으면 null이다. */
  validate: (value: Value) => string | null;
  toPayload: (value: Value) => Payload;
  send: (payload: Payload, version: number, ctx: RequestContext) => Promise<PdmWriteResponse<Item>>;
  /** 저장에 성공한 뒤 다시 읽는다. 읽을 것과 순서는 화면마다 다르다. */
  reloadAfterSave: () => Promise<void>;
  /** useScopedMutation의 onLateScopeChange. */
  onLateScopeChange: () => void;
}

export interface PdmDraftSave<Value> {
  draft: VersionedDraft<Value>;
  pending: boolean;
  conflict: BomConflict | null;
  /** 버전 충돌을 뺀 저장 오류. 버전 충돌은 conflict로 알린다. */
  saveError: unknown;
  validationError: string | null;
  setValidationError: (message: string | null) => void;
  /** 편집 칸 위에 보일 검사 또는 저장 오류. */
  formError: ApiError | string | null;
  clearErrors: () => void;
  submit: () => Promise<void>;
  rebase: () => void;
  discardOpen: boolean;
  setDiscardOpen: (open: boolean) => void;
  discard: () => void;
}

/**
 * ECO, ECR, 품목, 문서 상세의 초안 편집과 저장.
 *
 * 버전 충돌이면 상세만 다시 읽어 최신본을 알리고, 초안과 기준 버전은 사용자가 고를 때까지 그대로 둔다. 자동으로 다시 저장하지 않는다.
 * BOM은 저장 뒤 새 행의 키를 옮겨야 하고 오류를 행마다 보여 주므로 쓰지 않는다.
 */
export function usePdmDraftSave<Item, Value, Payload>({
  scopeId,
  targetId,
  detailQuery,
  editable,
  toValue,
  validate,
  toPayload,
  send,
  reloadAfterSave,
  onLateScopeChange,
}: PdmDraftSaveOptions<Item, Value, Payload>): PdmDraftSave<Value> {
  const { sessionEpoch } = useSession();
  const [validationError, setValidationError] = useState<string | null>(null);
  const [discardOpen, setDiscardOpen] = useState(false);

  useEffect(() => {
    setValidationError(null);
    setDiscardOpen(false);
  }, [scopeId, targetId, sessionEpoch]);

  const snapshot =
    editable && detailQuery.data ? { value: toValue(detailQuery.data.item), version: detailQuery.data.scopeVersion } : null;
  const draft = useVersionedDraft<Value>({ scopeId, targetId, snapshot });
  const save = useScopedMutation<Payload, PdmWriteResponse<Item>>({ scopeId, targetId, send, onLateScopeChange });

  const stale = isStaleVersion(save.error);
  const saveError = stale ? null : save.error;

  const clearErrors = () => {
    setValidationError(null);
    save.clearError();
  };
  const discard = () => {
    draft.discard();
    clearErrors();
    setDiscardOpen(false);
  };
  useUnsavedGuard(editable && draft.dirty, discard, editable && !save.error);

  const submit = async () => {
    setValidationError(null);
    if (!draft.value) return;
    const error = validate(draft.value);
    if (error) {
      setValidationError(error);
      return;
    }
    const submitted = draft.submission();
    if (!submitted) return;
    const outcome = await save.run(toPayload(submitted.value), submitted.baseVersion);
    if (outcome.kind === 'applied') {
      draft.markSaved(submitted, { value: toValue(outcome.result.result), version: outcome.result.scopeVersion });
      await reloadAfterSave();
    } else if (outcome.kind === 'failed' && isStaleVersion(outcome.error)) {
      await detailQuery.reload();
    }
  };

  return {
    draft,
    pending: save.pending,
    conflict: draftConflict(stale, draft.remote),
    saveError,
    validationError,
    setValidationError,
    formError: validationError ?? toDisplayError(saveError),
    clearErrors,
    submit,
    rebase: () => {
      draft.rebase();
      clearErrors();
    },
    discardOpen,
    setDiscardOpen,
    discard,
  };
}
