import type { PdmRevisionView } from '../../../api/types';
import { Button } from '../../../components/CarbonUI';
import type { QueryStatus } from '../../../hooks';
import { formatPdmRevisionLabel } from '../common/pdmHelpers';
import { BomRevisionOptions } from './BomRevisionOptions';

interface Props {
  currentId: string;
  currentLabel: string;
  selected: PdmRevisionView | null;
  revisions: PdmRevisionView[];
  status: QueryStatus;
  invalid: boolean;
  disabled: boolean;
  onSelect: (revision: PdmRevisionView | null) => void;
  onRetry: () => void;
}

const label = (rev: PdmRevisionView) => formatPdmRevisionLabel(rev.revisionLabel, rev.iteration);

export function BomRootRevisionSelect({
  currentId, currentLabel, selected, revisions, status, invalid, disabled, onSelect, onRetry,
}: Props) {
  const loading = status === 'loading' || status === 'refreshing';
  const latest = revisions[0]; // 개정 이력은 생성 순번 내림차순이다.
  const unavailable = status === 'error' || !latest;
  return (
    <div className="space-y-1 text-xs text-carbon-ink-muted">
      <label className="block font-semibold text-carbon-ink" htmlFor="pdm-bom-root-revision">
        루트 품목 개정
      </label>
      <select
        id="pdm-bom-root-revision"
        className="carbon-input"
        aria-describedby="pdm-bom-root-hint"
        aria-invalid={invalid && !loading}
        value={selected?.revisionId ?? currentId}
        disabled={disabled || loading || (unavailable && !selected)}
        onChange={(event) => {
          const id = event.target.value;
          const revision = revisions.find((rev) => rev.revisionId === id);
          // 목록에서 기존 루트를 다시 고른 것도 명시적 선택이다. 목록 밖의 기본값만 BOM을 따른다.
          if (revision) onSelect(revision);
          else if (id === currentId) onSelect(null);
        }}
      >
        {invalid && selected && (
          <option disabled value={selected.revisionId}>{label(selected)} · 선택한 개정</option>
        )}
        {selected?.revisionId !== currentId && !revisions.some((rev) => rev.revisionId === currentId) && (
          <option value={currentId}>{currentLabel} · BOM 기본값 따르기</option>
        )}
        <BomRevisionOptions revisions={revisions} />
      </select>
      <div id="pdm-bom-root-hint" role="status">
        {loading ? (
          <>기존 {currentLabel} · 개정 목록을 불러오는 중입니다.</>
        ) : unavailable ? (
          <>기존 {currentLabel} · {status === 'error' ? '개정 목록을 불러오지 못했습니다.' : '개정 목록이 비어 있습니다.'}</>
        ) : latest.revisionId !== currentId ? (
          <>기존 {currentLabel} · 최신 {label(latest)}.</>
        ) : selected && !invalid && selected.revisionId !== currentId ? (
          <>기존 루트(최신) {currentLabel} · 선택한 루트 {label(selected)}</>
        ) : (
          <>기존 {currentLabel} · 최신 개정입니다.</>
        )}
        {!loading && !unavailable && !invalid && (
          <p>발행된 루트 개정을 선택하거나 최신 작성 중 개정을 선택해 BOM과 같은 ECO에 넣으세요.</p>
        )}
        {!loading && invalid && selected && (
          <p className="text-carbon-error">
            선택한 {label(selected)} 개정을 확인할 수 없습니다. 다시 조회하거나 다른 개정을 선택하세요.
          </p>
        )}
      </div>
      {!loading && (unavailable || invalid) && (
        <Button type="button" variant="tertiary" size="sm" disabled={disabled} onClick={onRetry}>
          개정 목록 다시 조회
        </Button>
      )}
    </div>
  );
}
