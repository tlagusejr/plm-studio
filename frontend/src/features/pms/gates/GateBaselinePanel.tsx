import React, { useId, useState } from 'react';
import { ApiError, isAbortError, plmApi } from '../../../api/client';
import { formatUtcDateTime } from '../../../api/labels';
import type { GateBaseline, GateBaselineItem } from '../../../api/types';
import { Button } from '../../../components/CarbonUI';
import { useSession } from '../../../context/SessionContext';

interface GateBaselinePanelProps {
  projectId: string;
  gateId: string;
  gateLabel: string;
  knownVersion: number;
  onRemoteVersionDetected: (version: number) => void;
}

/** 화면이 이름을 아는 유형. 여기에 없는 유형은 서버가 준 유형 코드를 그대로 보여 준다. */
const TYPE_LABELS: Record<string, string> = {
  'PMS/DELIVERABLE': '산출물',
};

function typeLabel({ ref }: GateBaselineItem): string {
  const key = `${ref.module}/${ref.entityType}`;
  return TYPE_LABELS[key] ?? key;
}

/** 통과한 게이트에 고정된 항목. 기준선은 바뀌지 않으므로 처음 펼칠 때 한 번만 읽는다. */
export const GateBaselinePanel: React.FC<GateBaselinePanelProps> = ({
  projectId,
  gateId,
  gateLabel,
  knownVersion,
  onRemoteVersionDetected,
}) => {
  const { getRequestContext, userDisplayName } = useSession();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [baseline, setBaseline] = useState<GateBaseline | null>(null);
  const [error, setError] = useState<string | null>(null);
  const panelId = useId();
  const toggleLabel = open ? '고정된 항목 접기' : '고정된 항목 보기';

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const loaded = await plmApi.getGateBaseline(projectId, gateId, getRequestContext());
      if (loaded.projectVersion > knownVersion) onRemoteVersionDetected(loaded.projectVersion);
      setBaseline(loaded);
    } catch (err) {
      if (isAbortError(err)) return;
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const toggle = () => {
    if (!open && !baseline && !loading) void load();
    setOpen(!open);
  };

  return (
    <div className="space-y-2">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={`${gateLabel} ${toggleLabel}`}
        onClick={toggle}
        className="text-[#0f62fe] hover:underline font-medium"
      >
        {toggleLabel}
      </button>
      <div id={panelId} hidden={!open} className="space-y-2">
        {loading && <p role="status">기준선을 불러오는 중입니다...</p>}
        {error && (
          <div role="alert" className="space-y-1.5">
            <p className="text-[#da1e28]">기준선을 불러오지 못했습니다. {error}</p>
            <Button variant="tertiary" size="sm" onClick={() => void load()}>
              다시 시도
            </Button>
          </div>
        )}
        {baseline && (
          <>
            <p className="text-[#525252]">
              {formatUtcDateTime(baseline.createdAt)} · {userDisplayName(baseline.createdBy)}
            </p>
            <ul className="space-y-1.5" aria-label={`${gateLabel} 기준선 항목`}>
              {baseline.items.map((item) => (
                <li
                  key={`${item.ref.module}/${item.ref.entityType}/${item.ref.entityId}`}
                  className="border border-[#e0e0e0] bg-white p-2"
                >
                  <p className="text-[11px] text-[#525252]">{typeLabel(item)}</p>
                  <p className="text-[#161616] break-all">{item.name ?? item.ref.entityId}</p>
                  <p className="font-mono-num text-[11px] text-[#525252] break-all">
                    고정 개정 {item.revisionLabel ?? item.ref.revisionId}
                  </p>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </div>
  );
};
