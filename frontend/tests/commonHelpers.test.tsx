import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ApiError, toApiError } from '../src/api/client';
import type { LifecycleState } from '../src/api/types';
import { draftConflict, revisionLockedReason } from '../src/features/pdm/common/pdmDraftState';
import { lifecycleTone, PdmRevisionBadge } from '../src/features/pdm/common/PdmRevisionBadge';
import { pdmPermissions } from '../src/features/pdm/common/usePdmScope';

describe('toApiError', () => {
  it('returns a server error as the same instance', () => {
    const err = new ApiError(409, { code: 'STALE_VERSION', message: '충돌', traceId: 't-1', violations: [] });
    expect(toApiError(err)).toBe(err);
  });

  it.each([
    [new TypeError('Failed to fetch'), 'TypeError: Failed to fetch'],
    ['끊김', '끊김'],
    [undefined, 'undefined'],
  ])('keeps the String(err) text of a non-server error: %s', (err, message) => {
    expect(toApiError(err)).toMatchObject({ status: 500, code: 'INTERNAL_ERROR', message, traceId: '', violations: [] });
  });
});

describe('PDM revision badge', () => {
  it.each<[LifecycleState, string, string]>([
    ['IN_WORK', 'info', 'A.2 · 작성 중'],
    ['IN_REVIEW', 'warning', 'A.2 · 결재 중'],
    ['RELEASED', 'success', 'A.2 · 발행됨'],
    ['REJECTED', 'error', 'A.2 · 반려됨'],
    ['OBSOLETE', 'neutral', 'A.2 · 폐기됨'],
  ])('%s keeps its tone and label', (state, tone, label) => {
    expect(lifecycleTone(state)).toBe(tone);
    render(<PdmRevisionBadge revision={{ revisionLabel: 'A', iteration: 2, state }} />);
    expect(screen.getByText(label)).toBeInTheDocument();
  });
});

describe('draftConflict', () => {
  it('reports a rejected save before a remote change', () => {
    expect(draftConflict(true, { version: 7 })).toEqual({ kind: 'save-rejected', remoteVersion: 7 });
    expect(draftConflict(true, null)).toEqual({ kind: 'save-rejected', remoteVersion: null });
    expect(draftConflict(false, { version: 7 })).toEqual({ kind: 'remote-changed', remoteVersion: 7 });
    expect(draftConflict(false, null)).toBeNull();
  });
});

describe('revisionLockedReason', () => {
  const scope = { id: 's', code: 'S', name: 'S', ownerId: 'me', scopeVersion: 1 };
  const editor = pdmPermissions({ ...scope, myRole: 'EDITOR' }, 'me');
  const viewer = pdmPermissions({ ...scope, myRole: 'VIEWER' }, 'me');
  const item = (state: LifecycleState, ownerId = 'me', latestRevisionId = 'r1') => ({
    ownerId,
    latestRevisionId,
    revision: { revisionId: 'r1', state },
  });

  it('checks role, owner, latest revision and state in that order', () => {
    expect(revisionLockedReason(viewer, item('RELEASED', 'other', 'r2'))).toBe('ROLE');
    expect(revisionLockedReason(editor, item('RELEASED', 'other', 'r2'))).toBe('NOT_OWNER');
    expect(revisionLockedReason(editor, item('RELEASED', 'me', 'r2'))).toBe('NOT_LATEST');
  });

  it.each<[LifecycleState, string | null]>([
    ['IN_WORK', null],
    ['IN_REVIEW', 'IN_REVIEW'],
    ['RELEASED', 'RELEASED'],
    ['REJECTED', 'NOT_LATEST'],
    ['OBSOLETE', 'NOT_LATEST'],
  ])('maps the latest %s revision of the owner to %s', (state, reason) => {
    expect(revisionLockedReason(editor, item(state))).toBe(reason);
  });

  it('only reports the role while the item is not loaded', () => {
    expect(revisionLockedReason(viewer, null)).toBe('ROLE');
    expect(revisionLockedReason(editor, null)).toBeNull();
  });
});
