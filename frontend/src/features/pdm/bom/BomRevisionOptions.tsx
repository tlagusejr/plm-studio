import React from 'react';
import { LIFECYCLE_LABELS } from '../../../api/labels';
import type { PdmRevisionView } from '../../../api/types';
import { formatPdmRevisionLabel } from '../common/pdmHelpers';

/** 개정 선택 `<select>`의 공통 항목. */
export const BomRevisionOptions: React.FC<{ revisions: PdmRevisionView[] }> = ({ revisions }) => (
  <>
    {revisions.map((rev) => (
      <option key={rev.revisionId} value={rev.revisionId}>
        {formatPdmRevisionLabel(rev.revisionLabel, rev.iteration)} · {LIFECYCLE_LABELS[rev.state]}
      </option>
    ))}
  </>
);
