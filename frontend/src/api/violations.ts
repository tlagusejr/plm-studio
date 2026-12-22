import type { Violation } from './types';

export function violationToUrl(projectId: string, v: Violation): string | null {
  const base = `/projects/${encodeURIComponent(projectId)}`;

  switch (v.code) {
    case 'REQUIRED_DELIVERABLE_MISSING': {
      // Backend puts gateId in entityId for REQUIRED_DELIVERABLE_MISSING
      const params = new URLSearchParams({ tab: 'deliverables' });
      if (v.entityId) params.set('gateId', v.entityId);
      return `${base}?${params.toString()}`;
    }
    case 'DELIVERABLE_NOT_APPROVED':
    case 'DELIVERABLE_APPROVAL_PENDING':
    case 'EVIDENCE_CHANGED': {
      const params = new URLSearchParams({ tab: 'deliverables' });
      if (v.entityId) params.set('highlight', v.entityId);
      return `${base}?${params.toString()}`;
    }
    case 'BLOCKING_TICKET_OPEN': {
      const params = new URLSearchParams({ tab: 'tickets' });
      if (v.entityId) params.set('highlight', v.entityId);
      return `${base}?${params.toString()}`;
    }
    case 'TASK_OUT_OF_RANGE': {
      const params = new URLSearchParams({ tab: 'wbs' });
      if (v.entityId) params.set('highlight', v.entityId);
      return `${base}?${params.toString()}`;
    }
    case 'GATE_DUE_OUT_OF_RANGE':
    case 'GATE_NOT_CURRENT': {
      return `${base}?tab=gates`;
    }
    default:
      return null;
  }
}

export function isNavigableViolation(v: Violation): boolean {
  return (
    v.code === 'REQUIRED_DELIVERABLE_MISSING' ||
    v.code === 'DELIVERABLE_NOT_APPROVED' ||
    v.code === 'DELIVERABLE_APPROVAL_PENDING' ||
    v.code === 'EVIDENCE_CHANGED' ||
    v.code === 'BLOCKING_TICKET_OPEN' ||
    v.code === 'TASK_OUT_OF_RANGE' ||
    v.code === 'GATE_DUE_OUT_OF_RANGE' ||
    v.code === 'GATE_NOT_CURRENT'
  );
}
