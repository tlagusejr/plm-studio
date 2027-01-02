import React from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { Button } from '../../../components/CarbonUI';

/**
 * 편집 중 충돌 안내. 초안과 기준 버전은 그대로 두고 사용자가 재조회·rebase·discard를 고르게 한다.
 */
export const PdmDraftConflictNotice: React.FC<{
  kind: 'remote-changed' | 'save-rejected';
  remoteVersion: number | null;
  onReload: () => void;
  onRebase: () => void;
  onDiscard: () => void;
  reloading?: boolean;
}> = ({ kind, remoteVersion, onReload, onRebase, onDiscard, reloading }) => (
  <div
    role="alert"
    data-testid="pdm-conflict-notice"
    className="border border-carbon-hairline-strong border-l-4 border-l-carbon-warning bg-carbon-surface-1 p-4 text-sm text-carbon-ink space-y-3"
  >
    <div className="flex items-start gap-2.5">
      <AlertTriangle className="w-4 h-4 text-carbon-error shrink-0 mt-0.5" aria-hidden="true" />
      <div className="space-y-1">
        <p className="font-semibold">
          {kind === 'save-rejected' ? '저장이 거절되었습니다 (409 STALE_VERSION)' : '편집 중 최신 버전이 변경되었습니다'}
        </p>
        <p className="text-xs text-carbon-ink-muted">
          {remoteVersion !== null
            ? `서버 최신 버전은 v${remoteVersion}입니다. 내 초안과 편집 시작 기준 버전은 그대로 보존되며, 자동으로 다시 저장하지 않았습니다. '내 변경 유지 (rebase)'를 누르면 최신 서버 내용(v${remoteVersion}) 위에 내 초안이 반영되며, 다시 저장해야 서버에 적용됩니다.`
            : '아직 최신 버전을 받지 못했습니다. 먼저 최신본을 다시 조회하세요. 내 초안과 기준 버전은 그대로 보존됩니다.'}
        </p>
      </div>
    </div>
    <div className="flex flex-wrap items-center gap-2">
      <Button
        variant="primary"
        size="sm"
        data-testid="pdm-conflict-reload-btn"
        disabled={reloading}
        onClick={onReload}
      >
        <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
        최신본 다시 조회
      </Button>
      <Button
        variant="tertiary"
        size="sm"
        data-testid="pdm-conflict-rebase-btn"
        disabled={remoteVersion === null}
        disabledReason="최신본을 조회한 뒤 선택할 수 있습니다."
        onClick={onRebase}
      >
        내 변경 유지 (rebase)
      </Button>
      <Button variant="danger" size="sm" data-testid="pdm-conflict-discard-btn" onClick={onDiscard}>
        내 변경 버리기
      </Button>
    </div>
  </div>
);
