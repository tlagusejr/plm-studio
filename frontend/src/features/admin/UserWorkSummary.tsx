import React from 'react';
import type { UserWork, UserWorkGroup, UserWorkKind } from '../../api/types';

const KIND_LABELS: Record<UserWorkKind, string> = {
  SOLE_MANAGER: '유일한 관리자',
  DECISION: '결정할 결재',
  SUBMISSION: '상신해서 진행 중인 결재',
  CHECKOUT: '체크아웃',
  OWNERSHIP: '진행 중인 소유 항목',
  ASSIGNMENT: '끝나지 않은 담당 작업',
};
const KIND_ORDER = Object.keys(KIND_LABELS);

const ENTITY_LABELS: Record<string, string> = {
  'PMS/PROJECT': '프로젝트',
  'PMS/DELIVERABLE': '산출물',
  'PMS/TICKET': '이슈/리스크',
  'PDM/SCOPE': 'PDM 범위',
  'PDM/PART': '품목',
  'PDM/BOM': 'BOM',
  'PDM/DOCUMENT': '문서',
  'PDM/ECO': 'ECO',
  'PDM/ECR': 'ECR',
};

function groupTitle(group: UserWorkGroup): string {
  const kind = KIND_LABELS[group.kind] ?? group.kind;
  // 결재와 작업은 종류 이름에 대상이 이미 들어 있다.
  if (group.kind === 'DECISION' || group.kind === 'SUBMISSION' || group.kind === 'ASSIGNMENT') return kind;
  return `${kind} · ${ENTITY_LABELS[`${group.module}/${group.entityType}`] ?? `${group.module}/${group.entityType}`}`;
}

/** 다 읽은 남은 일. 한 항목이 두 묶음에 나올 수 있어 전체 합계는 보여 주지 않는다. */
export const UserWorkSummary: React.FC<{ work: UserWork }> = ({ work }) => {
  if (work.groups.length === 0) {
    return (
      <p className="text-sm text-carbon-ink" data-testid="user-work-empty">
        남은 일이 없습니다
      </p>
    );
  }
  const rank = (group: UserWorkGroup) => {
    const index = KIND_ORDER.indexOf(group.kind);
    return index < 0 ? KIND_ORDER.length : index;
  };
  const groups = [...work.groups].sort((a, b) => rank(a) - rank(b));
  return (
    <div className="space-y-3" data-testid="user-work">
      {groups[0].kind === 'SOLE_MANAGER' && (
        <p
          className="border border-carbon-hairline-strong border-l-4 border-l-carbon-warning bg-carbon-surface-1 p-3 text-sm font-semibold text-carbon-ink"
          data-testid="user-work-sole-manager"
        >
          이 사람이 유일한 관리자입니다. 비활성화하면 멤버와 소유자를 바꿀 사람이 없습니다.
        </p>
      )}
      {groups.map((group) => {
        const key = `${group.kind}-${group.module}-${group.entityType}`;
        const rest = group.total - group.samples.length;
        return (
          <section key={key} aria-label={groupTitle(group)} data-testid={`user-work-${key}`} className="border border-carbon-hairline p-3 text-xs">
            <h4 className="font-semibold text-carbon-ink">
              {groupTitle(group)} <span className="font-mono-num">{group.total}건</span>
            </h4>
            {group.kind === 'CHECKOUT' && (
              <p className="mt-1 text-carbon-ink-muted">본인만 풀 수 있습니다. 필요하면 재활성화하세요.</p>
            )}
            <ul className="mt-1.5 space-y-1 text-carbon-ink">
              {group.samples.map((item) => (
                <li key={`${item.subjectRef.entityId}:${item.subjectRef.revisionId ?? ''}`}>
                  {item.context && <span className="font-mono-num text-carbon-ink-muted mr-1.5">{item.context}</span>}
                  {item.title}
                </li>
              ))}
              {rest > 0 && <li className="text-carbon-ink-muted">외 {rest}건</li>}
            </ul>
          </section>
        );
      })}
    </div>
  );
};
