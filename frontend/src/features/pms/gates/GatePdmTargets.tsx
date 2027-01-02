import React, { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Plus } from 'lucide-react';
import { ApiError, isAbortError, plmApi, toApiError, type RequestContext } from '../../../api/client';
import { BOM_USAGE_LABELS, STAGE_LABELS } from '../../../api/labels';
import { pdmApi } from '../../../api/pdm';
import type {
  BomUsage,
  Gate,
  GatePdmTarget,
  GatePdmTargetCreate,
  GatePdmTargetList,
  PdmItemsResponse,
  PdmRevisionView,
  PdmScopeList,
  Violation,
} from '../../../api/types';
import { isPdmTargetViolation } from '../../../api/violations';
import { Button, ErrorBanner, Modal, StatusBadge } from '../../../components/CarbonUI';
import { useSession } from '../../../context/SessionContext';
import { useScopedQuery } from '../../../hooks';
import { formatPdmRevisionLabel } from '../../pdm/common/pdmHelpers';
import { PdmReadError } from '../../pdm/common/PdmReadError';
import { useHideDenied } from '../../pdm/common/useHideDenied';

/** 읽을 수 없는 항목이 있다는 사실만 알린다. 유형, ID, 개수는 서버도 주지 않는다. */
export const RESTRICTED_ITEMS_TEXT = '접근 제한된 항목 있음';

export function pdmTargetTypeLabel({ usage }: { usage: BomUsage | null }): string {
  return usage ? `BOM · ${BOM_USAGE_LABELS[usage]}` : '품목';
}

/** 지정한 개정을 연 PDM 화면. */
export function pdmTargetUrl({ ref, scopeId }: Pick<GatePdmTarget, 'ref' | 'scopeId'>): string {
  const [page, entityParam, revisionParam] =
    ref.entityType === 'BOM' ? ['bom', 'bom', 'bomRev'] : ['parts', 'part', 'revision'];
  const params = new URLSearchParams({ scope: scopeId, [entityParam]: ref.entityId });
  if (ref.revisionId) params.set(revisionParam, ref.revisionId);
  return `/pdm/${page}?${params.toString()}`;
}

interface GatePdmTargetsProps {
  projectId: string;
  gate: Gate;
  gatesVersion: number;
  /** 게이트 카드에 보이는 위반. 조건이 맞지 않는 대상을 목록에서 짚어 준다. */
  violations: Violation[];
  canEdit: boolean;
  onRemoteVersionDetected: (version: number) => void;
  onReloadAll: () => Promise<void>;
}

/** 게이트가 기준으로 지정한 PDM 개정. 지정한 대상이 없으면 PM의 추가 버튼 말고는 아무것도 그리지 않는다. */
export const GatePdmTargets: React.FC<GatePdmTargetsProps> = ({
  projectId,
  gate,
  gatesVersion,
  violations,
  canEdit,
  onRemoteVersionDetected,
  onReloadAll,
}) => {
  const { getRequestContext } = useSession();
  const list = useScopedQuery<GatePdmTargetList>({
    scopeId: projectId,
    targetId: `gate-pdm-targets:${gate.id}`,
    load: (ctx) => plmApi.listGatePdmTargets(projectId, gate.id, ctx),
  });
  // 폼을 연 순간의 버전으로 저장한다. 객체가 폼마다 달라, 닫은 폼의 늦은 응답이 새로 연 폼을 닫지 않는다.
  const [form, setForm] = useState<{ baseVersion: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState<ApiError | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const addButtonRef = useRef<HTMLDivElement>(null);
  const restoreFocusRef = useRef(false);
  const mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const { reload } = list;
  const loadedVersionRef = useRef(gatesVersion);
  useEffect(() => {
    if (loadedVersionRef.current === gatesVersion) return;
    loadedVersionRef.current = gatesVersion;
    void reload();
  }, [gatesVersion, reload]);

  const listVersion = list.data?.projectVersion ?? 0;
  useEffect(() => {
    if (listVersion > gatesVersion) onRemoteVersionDetected(listVersion);
  }, [listVersion, gatesVersion, onRemoteVersionDetected]);

  // 저장이 끝나면 누른 버튼이 사라진다. 그사이 다른 곳으로 옮기지 않았으면 키보드 위치를 추가 버튼에 둔다.
  useEffect(() => {
    if (busy || !restoreFocusRef.current) return;
    restoreFocusRef.current = false;
    const active = document.activeElement;
    if (active === document.body || sectionRef.current?.contains(active)) addButtonRef.current?.querySelector('button')?.focus();
  }, [busy]);

  /** 한 번만 보낸다. 409면 다시 보내지 않고 최신 목록을 읽는다. 그 밖의 오류는 부른 곳에 던진다. */
  const write = async (
    send: (ctx: RequestContext) => Promise<unknown>,
    options?: { onAnswered?: () => void; reloadOn404?: boolean },
  ) => {
    setBusy(true);
    setConflict(null);
    setError(null);
    try {
      try {
        await send(getRequestContext());
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          setConflict(err);
          if (mountedRef.current) void reload();
        } else if (options?.reloadOn404 && err instanceof ApiError && err.status === 404) {
          setError(err);
          if (mountedRef.current) void reload();
        } else {
          throw err;
        }
      }
      options?.onAnswered?.();
      restoreFocusRef.current = true;
      // 화면을 떠났어도 같은 프로젝트를 보고 있으면 버전이 올랐으므로 알린다. 다른 프로젝트면 받는 쪽이 무시한다.
      await onReloadAll();
    } finally {
      setBusy(false);
    }
  };

  const add = (input: GatePdmTargetCreate, opened: { baseVersion: number }) =>
    write((ctx) => plmApi.addGatePdmTarget(projectId, gate.id, input, opened.baseVersion, ctx), {
      onAnswered: () => setForm((current) => (current === opened ? null : current)),
    });

  const remove = async (target: GatePdmTarget) => {
    try {
      await write((ctx) => plmApi.deleteGatePdmTarget(projectId, gate.id, target.id, gatesVersion, ctx), {
        reloadOn404: true,
      });
    } catch (err) {
      if (!isAbortError(err)) setError(toApiError(err));
    }
  };

  const shown = useHideDenied(list);
  const items = shown.data?.items ?? [];
  const restricted = shown.data?.hasRestrictedItems ?? false;
  const hasTargets = items.length > 0 || restricted;
  const canAdd = canEdit && list.data !== null;
  const gateLabel = STAGE_LABELS[gate.stage];

  if (!hasTargets && !canAdd && !list.error && !conflict && !error) return null;

  return (
    <section
      ref={sectionRef}
      aria-label={`${gateLabel} PDM 대상`}
      data-testid={`gate-pdm-targets-${gate.stage}`}
      className="border-t border-carbon-hairline pt-3 space-y-2 text-xs"
    >
      {hasTargets && <h4 className="font-semibold text-carbon-ink">PDM 대상</h4>}

      {conflict && (
        <div role="alert" className="border border-carbon-hairline-strong border-l-4 border-l-carbon-error bg-carbon-surface-1 p-2 space-y-1.5">
          <p className="text-carbon-ink">{conflict.message}</p>
          <p className="text-carbon-ink-muted">자동으로 다시 보내지 않았습니다. 최신 목록을 확인한 뒤 다시 시도하세요.</p>
          <Button variant="tertiary" size="sm" onClick={() => setConflict(null)}>
            닫기
          </Button>
        </div>
      )}
      <ErrorBanner error={error} onDismiss={() => setError(null)} />
      <PdmReadError query={shown} failed="PDM 대상을 불러오지 못했습니다." />

      {items.length > 0 && (
        <ul className="space-y-1.5" aria-label={`${gateLabel} PDM 대상 목록`}>
          {items.map((target) => {
            const blocked = violations.some((v) => isPdmTargetViolation(v) && v.entityId === target.ref.entityId);
            return (
              <li key={target.id} className="border border-carbon-hairline bg-carbon-canvas p-2 space-y-1">
                <div className="flex items-start justify-between gap-2">
                  <p className="text-[11px] text-carbon-ink-muted">{pdmTargetTypeLabel(target)}</p>
                  {blocked && <StatusBadge tone="warning" label="확인 필요" />}
                </div>
                <Link to={pdmTargetUrl(target)} className="block text-carbon-accent hover:underline break-all">
                  {target.number} {target.name}
                </Link>
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono-num text-[11px] text-carbon-ink-muted break-all">지정 개정 {target.revisionLabel}</span>
                  {canEdit && (
                    <button
                      type="button"
                      aria-label={`${pdmTargetTypeLabel(target)} ${target.number} 제거`}
                      disabled={busy}
                      onClick={() => void remove(target)}
                      className="shrink-0 px-1.5 py-0.5 text-carbon-error hover:underline disabled:text-carbon-disabled-ink disabled:no-underline"
                    >
                      제거
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {restricted && <p className="text-carbon-ink-muted">{RESTRICTED_ITEMS_TEXT}</p>}

      {canAdd && (
        <div ref={addButtonRef}>
          <Button
            variant="tertiary"
            size="sm"
            data-testid={`add-gate-pdm-target-btn-${gate.stage}`}
            disabled={busy}
            onClick={() => {
              setConflict(null);
              setError(null);
              setForm({ baseVersion: gatesVersion });
            }}
          >
            <Plus className="w-3.5 h-3.5" aria-hidden="true" />
            PDM 대상 추가
          </Button>
        </div>
      )}

      {form && canEdit && (
        <AddTargetModal
          title={`${gateLabel} PDM 대상 추가`}
          assigned={items}
          onClose={() => setForm(null)}
          onSubmit={(input) => add(input, form)}
        />
      )}
    </section>
  );
};

interface Candidate {
  id: string;
  number: string;
  name: string;
  usage: BomUsage | null;
}

const FIELD_CLASS = 'h-9 w-full bg-carbon-surface-1 border-b border-carbon-hairline-control px-2 text-sm';
const LABEL_CLASS = 'block text-xs font-semibold text-carbon-ink mb-1';

/** 멤버인 PDM 범위에서 품목이나 BOM을 고른다. 개정은 고르지 않고 서버가 받는 하나뿐인 값, 최신 발행본으로 정해진다. */
const AddTargetModal: React.FC<{
  title: string;
  assigned: GatePdmTarget[];
  onClose: () => void;
  onSubmit: (input: GatePdmTargetCreate) => Promise<void>;
}> = ({ title, assigned, onClose, onSubmit }) => {
  const [pickedScopeId, setPickedScopeId] = useState('');
  const [entityType, setEntityType] = useState<GatePdmTargetCreate['entityType']>('PART');
  const [entityId, setEntityId] = useState('');
  const [filter, setFilter] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);

  const scopesQuery = useScopedQuery<PdmScopeList>({
    scopeId: null,
    targetId: 'gate-pdm-target-scopes',
    load: (ctx) => pdmApi.listScopes(ctx),
  });
  // ADMIN은 모든 범위를 읽지만 멤버인 범위의 대상만 지정할 수 있다.
  const scopes = (scopesQuery.data?.items ?? []).filter((scope) => scope.myRole !== null);
  const scopeId = pickedScopeId || (scopes.length === 1 ? scopes[0].id : '');

  const candidatesQuery = useScopedQuery<Candidate[]>({
    scopeId,
    targetId: `gate-pdm-target-candidates:${entityType}`,
    enabled: scopeId !== '',
    load: async (ctx) =>
      entityType === 'PART'
        ? (await pdmApi.listParts(scopeId, '', ctx)).items.map(({ id, number, name }) => ({ id, number, name, usage: null }))
        : (await pdmApi.listBoms(scopeId, null, ctx, 'ALL')).items.map((bom) => ({
            id: bom.id,
            number: bom.rootPartNumber,
            name: bom.rootPartName,
            usage: bom.usage,
          })),
  });
  const revisionsQuery = useHideDenied(useScopedQuery<PdmItemsResponse<PdmRevisionView>>({
    scopeId,
    targetId: `gate-pdm-target-revisions:${entityType}:${entityId}`,
    enabled: scopeId !== '' && entityId !== '',
    load: (ctx) =>
      entityType === 'PART'
        ? pdmApi.listPartRevisions(scopeId, entityId, ctx)
        : pdmApi.listBomRevisions(scopeId, entityId, ctx),
  }));
  const released = (revisionsQuery.data?.items ?? [])
    .filter((revision) => revision.state === 'RELEASED')
    .reduce<PdmRevisionView | null>((latest, revision) => (latest && latest.sequenceNo > revision.sequenceNo ? latest : revision), null);

  const needle = filter.trim().toLowerCase();
  const candidates = (candidatesQuery.data ?? []).filter(
    ({ id, number, name }) => id === entityId || `${number} ${name}`.toLowerCase().includes(needle),
  );
  const isAssigned = (id: string) => assigned.some(({ ref }) => ref.entityType === entityType && ref.entityId === id);
  const noun = entityType === 'PART' ? '품목' : 'BOM';

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!released || sending) return;
    setSending(true);
    setError(null);
    try {
      await onSubmit({ entityType, entityId, revisionId: released.revisionId });
    } catch (err) {
      if (isAbortError(err)) return;
      setError(toApiError(err));
      // 고른 사이에 새 발행본이 나왔을 수 있다.
      void revisionsQuery.reload();
    } finally {
      setSending(false);
    }
  };

  return (
    <Modal
      open
      title={title}
      subtitle="발행된 품목이나 BOM을 지정하면 최신 발행 개정이 게이트 통과 때 함께 고정됩니다."
      onClose={onClose}
      testId="add-gate-pdm-target-modal"
    >
      <form onSubmit={submit} className="space-y-4">
        <ErrorBanner error={error} onDismiss={() => setError(null)} />
        <PdmReadError query={scopesQuery} failed="PDM 범위를 불러오지 못했습니다." />
        <PdmReadError query={candidatesQuery} failed={`${noun} 목록을 불러오지 못했습니다.`} />
        <PdmReadError query={revisionsQuery} failed="개정을 불러오지 못했습니다." />

        <div>
          <label htmlFor="gate-pdm-target-scope" className={LABEL_CLASS}>
            PDM 범위
          </label>
          <select
            id="gate-pdm-target-scope"
            value={scopeId}
            disabled={scopesQuery.status === 'loading'}
            onChange={(e) => {
              setPickedScopeId(e.target.value);
              setEntityId('');
            }}
            className={FIELD_CLASS}
          >
            {scopeId === '' && (
              <option value="">
                {scopesQuery.status === 'loading'
                  ? '불러오는 중...'
                  : scopesQuery.data === null
                    ? '불러오지 못함'
                    : scopes.length === 0
                      ? '멤버인 PDM 범위 없음'
                      : '범위 선택'}
              </option>
            )}
            {scopes.map((scope) => (
              <option key={scope.id} value={scope.id}>
                {scope.code} — {scope.name}
              </option>
            ))}
          </select>
        </div>

        <fieldset>
          <legend className={LABEL_CLASS}>유형</legend>
          <div className="flex gap-5 text-sm">
            {(['PART', 'BOM'] as const).map((type) => (
              <label key={type} className="inline-flex items-center gap-2">
                <input
                  type="radio"
                  name="gate-pdm-target-type"
                  checked={entityType === type}
                  onChange={() => {
                    setEntityType(type);
                    setEntityId('');
                  }}
                />
                {type === 'PART' ? '품목' : 'BOM'}
              </label>
            ))}
          </div>
        </fieldset>

        <div>
          <label htmlFor="gate-pdm-target-filter" className={LABEL_CLASS}>
            품번·이름으로 좁히기
          </label>
          <input
            id="gate-pdm-target-filter"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            // Enter가 아직 고르던 대상을 그대로 지정하지 않게 한다.
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.preventDefault();
            }}
            className={FIELD_CLASS}
            autoComplete="off"
          />
        </div>

        <div>
          <label htmlFor="gate-pdm-target-entity" className={LABEL_CLASS}>
            {noun}
          </label>
          <select
            id="gate-pdm-target-entity"
            value={entityId}
            disabled={candidatesQuery.data === null}
            onChange={(e) => setEntityId(e.target.value)}
            className={FIELD_CLASS}
          >
            <option value="">
              {scopeId === ''
                ? '범위를 먼저 선택하세요'
                : candidatesQuery.status === 'loading'
                  ? '불러오는 중...'
                  : candidatesQuery.data === null
                    ? '불러오지 못함'
                    : candidates.length === 0
                      ? `${noun} 없음`
                      : `${noun} 선택`}
            </option>
            {candidates.map(({ id, number, name, usage }) => (
              <option key={id} value={id} disabled={isAssigned(id)}>
                {number} {name}
                {usage && ` · ${BOM_USAGE_LABELS[usage]}`}
                {isAssigned(id) && ' (지정됨)'}
              </option>
            ))}
          </select>
          <p className="text-xs text-carbon-ink-muted mt-1.5" role="status">
            {entityId !== '' &&
              (revisionsQuery.status === 'loading'
                ? '개정을 확인하는 중입니다...'
                : released
                  ? `지정할 개정: ${formatPdmRevisionLabel(released.revisionLabel, released.iteration)} (최신 발행본)`
                  : revisionsQuery.data && '발행된 개정이 없어 지정할 수 없습니다.')}
          </p>
        </div>

        <div className="flex justify-end gap-2 pt-2 border-t border-carbon-hairline">
          <Button variant="tertiary" onClick={onClose}>
            취소
          </Button>
          <Button type="submit" disabled={!released || sending || isAssigned(entityId)} data-testid="confirm-add-gate-pdm-target-btn">
            {sending ? '지정하는 중...' : '대상 지정'}
          </Button>
        </div>
      </form>
    </Modal>
  );
};
