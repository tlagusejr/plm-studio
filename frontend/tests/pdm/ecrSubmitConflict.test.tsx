import { describe, expect, it } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Ecr } from '../../src/api/types';
import { PdmEcrPage } from '../../src/features/pdm/change/PdmEcrPage';
import { apiErrorResponse, installMockFetch, jsonResponse, makeScope, renderWithProviders } from './testUtils';

const BASE = '/api/v1/pdm/scopes/scope-1';
const ECR: Ecr = {
  id: 'ecr-1',
  number: 'ECR-1001',
  title: '강도 보강 요청',
  reason: '시험에서 균열',
  ownerId: 'u-engineer',
  status: 'DRAFT',
  draftRevision: 1,
  items: [
    {
      entityType: 'PART',
      entityId: 'part-1',
      number: 'P-1001',
      name: '플레이트',
      revision: { revisionId: 'rev-a1', revisionLabel: 'A', iteration: 1, state: 'RELEASED' },
    },
  ],
  lastApprovalId: null,
  ecoId: null,
  ecoNumber: null,
  ecoStatus: null,
};
const MEMBERS = [
  { userId: 'u-qa', displayName: '이품질', role: 'APPROVER' },
  { userId: 'u-director', displayName: '정임원', role: 'APPROVER' },
];

/** 상신 창에서 결재자 두 명을 고른 화면. 상세와 목록 요청은 그 뒤부터 [reads]에 남긴다. */
async function filledSubmit() {
  const state = {
    version: 5,
    rejection: null as (() => Response) | null,
    detailFails: false,
    submitGate: null as Promise<void> | null,
  };
  const posts: Array<{ ifMatch: string | null; body: unknown }> = [];
  const reads: string[] = [];
  const rows = [ECR, { ...ECR, id: 'ecr-2', number: 'ECR-1002', title: '둘째 요청' }];
  installMockFetch(async (req) => {
    if (req.pathname === '/api/v1/pdm/scopes') {
      return jsonResponse({ items: [makeScope({ myRole: 'EDITOR', scopeVersion: state.version })] });
    }
    if (req.pathname === `${BASE}/members`) return jsonResponse({ scopeVersion: state.version, items: MEMBERS });
    const path = req.pathname.replace(BASE, '');
    if (path === '/ecrs/ecr-1/submit') {
      const ifMatch = req.headers.get('If-Match');
      posts.push({ ifMatch, body: req.body });
      await state.submitGate;
      if (ifMatch !== `"${state.version}"`) return apiErrorResponse(409, 'STALE_VERSION', '다른 사용자가 먼저 변경했습니다.');
      if (state.rejection) return state.rejection();
      state.version += 1;
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: { ...ECR, status: 'IN_REVIEW' } });
    }
    const row = rows.find(({ id }) => path === `/ecrs/${id}`);
    if (row || path === '/ecrs') reads.push(path);
    if (row && state.detailFails) return apiErrorResponse(503, 'UNAVAILABLE', '상세 재조회 실패');
    if (row) return jsonResponse({ scopeVersion: state.version, item: row });
    if (path === '/ecrs') return jsonResponse({ scopeVersion: state.version, items: rows });
    if (req.method === 'GET') return jsonResponse({ scopeVersion: state.version, items: [] });
    return undefined;
  });
  renderWithProviders(<PdmEcrPage />, { entries: ['/pdm/ecr?scope=scope-1&ecr=ecr-1'], login: 'engineer' });
  const user = userEvent.setup();
  await waitFor(() => expect(screen.getByTestId('pdm-ecr-submit-btn')).toBeEnabled());
  await user.click(screen.getByTestId('pdm-ecr-submit-btn'));
  await user.click(await screen.findByTestId('pdm-ecr-approver-u-director'));
  await user.click(screen.getByTestId('pdm-ecr-approver-u-qa'));
  reads.length = 0;
  return { state, posts, reads, user };
}

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 50)));
const confirm = () => screen.getByTestId('pdm-ecr-submit-confirm');
const chosen = () => screen.getByText(/^선택된 결재자:/).textContent;

// ECO의 같은 확인은 ecoConflict.test.tsx에 있다. ECO는 버전 충돌에서만 다시 읽고, 읽지 못해도 버튼을 막지 않는다.
describe('ECR 상신 충돌', () => {
  it('ECR-SUBMIT-01 버전 충돌이 아닌 409에서도 상세와 목록을 다시 읽고 결재자 순서를 지킨다', async () => {
    const { state, posts, reads, user } = await filledSubmit();
    state.rejection = () => apiErrorResponse(409, 'INVALID_TRANSITION', '지금은 상신할 수 없습니다.');
    await user.click(confirm());

    expect(await within(screen.getByTestId('pdm-ecr-submit-modal')).findByTestId('api-error-banner')).toHaveTextContent('지금은 상신할 수 없습니다.');
    await settle();
    expect(reads).toEqual(['/ecrs/ecr-1', '/ecrs']);
    expect(chosen()).toBe('선택된 결재자: 정임원 (director) → 이품질 (qa)');
    expect(confirm()).toBeEnabled();
    expect(posts).toHaveLength(1);
  });

  it('ECR-SUBMIT-02 최신 내용을 읽지 못하면 막고, 다시 조회한 뒤 새 버전으로 상신한다', async () => {
    const { state, posts, reads, user } = await filledSubmit();
    state.version = 9;
    state.detailFails = true;
    await user.click(confirm());
    await waitFor(() => expect(reads).toEqual(['/ecrs/ecr-1', '/ecrs']));
    await settle();
    expect(confirm()).toBeDisabled();

    state.detailFails = false;
    await user.click(screen.getByTestId('pdm-ecr-refresh-btn'));
    await waitFor(() => expect(confirm()).toBeEnabled());
    await user.click(confirm());
    await waitFor(() => expect(screen.queryByTestId('pdm-ecr-submit-modal')).not.toBeInTheDocument());
    const body = { approverIds: ['u-director', 'u-qa'] };
    expect(posts).toEqual([
      { ifMatch: '"5"', body },
      { ifMatch: '"9"', body },
    ]);
  });

  it('ECR-SUBMIT-03 다른 ECR로 옮긴 뒤 늦게 온 상신 성공은 새 대상의 화면을 바꾸지 않는다', async () => {
    const { state, user } = await filledSubmit();
    let openGate = () => {};
    state.submitGate = new Promise((resolve) => (openGate = resolve));
    await user.click(confirm());
    await user.click(screen.getByTestId('pdm-ecr-row-ecr-2'));
    await waitFor(() => expect(screen.getByTestId('pdm-ecr-edit-title')).toHaveValue('둘째 요청'));

    openGate();
    await settle();
    expect(screen.getByTestId('pdm-ecr-edit-title')).toHaveValue('둘째 요청');
    expect(screen.queryByTestId('pdm-ecr-readonly-reason')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pdm-ecr-submit-modal')).not.toBeInTheDocument();
  });
});
