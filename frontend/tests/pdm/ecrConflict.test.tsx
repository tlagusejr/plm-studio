import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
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

/** 서버 버전과 다른 If-Match를 409로 거절하는 ECR 서버. 저장 요청은 받은 그대로 [puts]에 남긴다. */
function setupServer() {
  const state = { version: 5, ecr: ECR };
  const puts: Array<{ ifMatch: string | null; title: string; reason: string; items: unknown[] }> = [];
  installMockFetch((req) => {
    if (req.pathname === '/api/v1/pdm/scopes') {
      return jsonResponse({ items: [makeScope({ myRole: 'EDITOR', scopeVersion: state.version })] });
    }
    if (req.pathname === `${BASE}/ecrs`) return jsonResponse({ scopeVersion: state.version, items: [state.ecr] });
    if (req.pathname === `${BASE}/ecrs/ecr-1` && req.method === 'PUT') {
      const ifMatch = req.headers.get('If-Match');
      puts.push({ ifMatch, ...req.body });
      if (ifMatch !== `"${state.version}"`) return apiErrorResponse(409, 'STALE_VERSION', '다른 사용자가 먼저 변경했습니다.');
      state.version += 1;
      state.ecr = { ...state.ecr, title: req.body.title, reason: req.body.reason };
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: state.ecr });
    }
    if (req.pathname === `${BASE}/ecrs/ecr-1`) return jsonResponse({ scopeVersion: state.version, item: state.ecr });
    if (req.method === 'GET') return jsonResponse({ scopeVersion: state.version, items: [] });
    return undefined;
  });
  /** 다른 사용자가 같은 ECR을 먼저 저장한 상황. */
  const changeByOther = () => {
    state.version = 9;
    state.ecr = { ...state.ecr, title: '다른 사람이 바꾼 제목' };
  };
  return { state, puts, changeByOther };
}

/** 제목과 사유를 고치고 저장해 409를 받은 화면까지 만든다. */
async function rejectedSave() {
  const server = setupServer();
  renderWithProviders(<PdmEcrPage />, { entries: ['/pdm/ecr?scope=scope-1&ecr=ecr-1'], login: 'engineer' });
  const user = userEvent.setup();
  fireEvent.change(await screen.findByTestId('pdm-ecr-edit-title'), { target: { value: '내가 고친 제목' } });
  fireEvent.change(screen.getByTestId('pdm-ecr-edit-reason'), { target: { value: '내가 고친 사유' } });
  server.changeByOther();
  await user.click(screen.getByTestId('pdm-ecr-save-btn'));
  const notice = await screen.findByTestId('pdm-conflict-notice');
  await waitFor(() => expect(notice).toHaveTextContent('v9'));
  return { ...server, user, notice };
}

const title = () => screen.getByTestId('pdm-ecr-edit-title');
const reason = () => screen.getByTestId('pdm-ecr-edit-reason');

describe('ECR 저장 충돌', () => {
  it('ECR-CONFLICT-01 409를 받아도 편집 내용이 남고 자동으로 다시 보내지 않는다', async () => {
    const { state, puts, notice, user } = await rejectedSave();

    expect(notice).toHaveTextContent('저장이 거절되었습니다 (409 STALE_VERSION)');
    expect(title()).toHaveValue('내가 고친 제목');
    expect(reason()).toHaveValue('내가 고친 사유');
    expect(within(screen.getByTestId('pdm-ecr-item-list')).getAllByRole('listitem')).toHaveLength(1);
    expect(screen.getByTestId('pdm-ecr-dirty-indicator')).toBeInTheDocument();
    expect(screen.getByTestId('pdm-ecr-save-btn')).toBeDisabled();
    expect(screen.getByTestId('pdm-ecr-submit-btn')).toBeDisabled();

    // 최신본을 다시 조회해도 편집 내용은 그대로이고 저장 요청은 처음 한 번뿐이다.
    state.version = 10;
    await user.click(within(notice).getByTestId('pdm-conflict-reload-btn'));
    await waitFor(() => expect(screen.getByTestId('pdm-conflict-notice')).toHaveTextContent('v10'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(title()).toHaveValue('내가 고친 제목');
    expect(reason()).toHaveValue('내가 고친 사유');
    expect(puts.map((put) => put.ifMatch)).toEqual(['"5"']);
  });

  it('ECR-CONFLICT-02 내 변경 유지를 고르고 다시 눌러야 최신 버전으로 저장한다', async () => {
    const { state, puts, user } = await rejectedSave();

    await user.click(screen.getByTestId('pdm-conflict-rebase-btn'));
    await waitFor(() => expect(screen.queryByTestId('pdm-conflict-notice')).not.toBeInTheDocument());
    expect(title()).toHaveValue('내가 고친 제목');
    expect(puts).toHaveLength(1);

    await user.click(screen.getByTestId('pdm-ecr-save-btn'));
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1]).toEqual({
      ifMatch: '"9"',
      title: '내가 고친 제목',
      reason: '내가 고친 사유',
      items: [{ entityType: 'PART', entityId: 'part-1', revisionId: 'rev-a1' }],
    });
    await waitFor(() => expect(screen.queryByTestId('pdm-ecr-dirty-indicator')).not.toBeInTheDocument());
    expect(state.ecr.title).toBe('내가 고친 제목');
  });

  it('ECR-CONFLICT-03 내 변경 버리기를 고르면 서버의 최신 내용을 보여 주고 보내지 않는다', async () => {
    const { puts, user } = await rejectedSave();

    await user.click(screen.getByTestId('pdm-conflict-discard-btn'));
    expect(title()).toHaveValue('내가 고친 제목');
    await user.click(await screen.findByTestId('pdm-ecr-discard-confirm'));
    await waitFor(() => expect(title()).toHaveValue('다른 사람이 바꾼 제목'));
    expect(reason()).toHaveValue('시험에서 균열');
    expect(screen.queryByTestId('pdm-conflict-notice')).not.toBeInTheDocument();
    expect(puts).toHaveLength(1);
  });
});
