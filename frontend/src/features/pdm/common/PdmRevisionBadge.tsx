import React from 'react';
import { LIFECYCLE_LABELS } from '../../../api/labels';
import type { LifecycleState, PdmRevisionView } from '../../../api/types';
import { StatusBadge, type BadgeTone } from '../../../components/CarbonUI';
import { formatPdmRevisionLabel } from './pdmHelpers';

/** 품목·BOM·문서 개정 상태의 배지 색. */
export function lifecycleTone(state: LifecycleState): BadgeTone {
  switch (state) {
    case 'IN_WORK':
      return 'info';
    case 'IN_REVIEW':
      return 'warning';
    case 'RELEASED':
      return 'success';
    case 'REJECTED':
      return 'error';
    case 'OBSOLETE':
      return 'neutral';
  }
}

/** "A.1 · 작성 중" 형태의 개정 배지. */
export const PdmRevisionBadge: React.FC<{
  revision: Pick<PdmRevisionView, 'revisionLabel' | 'iteration' | 'state'>;
}> = ({ revision }) => (
  <StatusBadge
    tone={lifecycleTone(revision.state)}
    label={`${formatPdmRevisionLabel(revision.revisionLabel, revision.iteration)} · ${LIFECYCLE_LABELS[revision.state]}`}
  />
);
