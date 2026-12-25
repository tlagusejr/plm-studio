import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Eco } from '../../src/api/types';
import { PdmEcoPage } from '../../src/features/pdm/change/PdmEcoPage';
import { apiErrorResponse, installMockFetch, jsonResponse, makeBomDetail, makePart, makeRevision, makeScope, renderWithProviders } from './testUtils';

const BASE = '/api/v1/pdm/scopes/scope-1';
const ECO: Eco = {
  id: 'eco-1',
  number: 'ECO-1001',
  title: '플레이트 변경',
  reason: '두께 보강',
  ownerId: 'u-engineer',
  status: 'DRAFT',
  items: [
    {
      entityType: 'PART',
      entityId: 'part-1',
      number: 'P-1001',
      name: '플레이트',
      from: null,
      to: { revisionId: 'rev-a1', revisionLabel: 'A', iteration: 1, state: 'IN_WORK' },
    },
  ],
  lastApprovalId: null,
  ecnId: null,
};
const MEMBERS = [
  { userId: 'u-engineer', displayName: '김설계', role: 'EDITOR' },
  { userId: 'u-qa', displayName: '이품질', role: 'APPROVER' },
  { userId: 'u-director', displayName: '정임원', role: 'APPROVER' },
];

/** 범위 버전과 다른 If-Match를 실제 서버처럼 409로 거절하는 ECO 서버. 쓰기 요청은 받은 그대로 [posts]에 남긴다. */
function setupServer() {
  const state = {
    version: 5,
    eco: ECO,
    /** 버전이 맞아도 돌려줄 거절. */
    rejection: null as (() => Response) | null,
    detailFails: false,
    /** 상세 조회를 이 약속이 끝날 때까지 붙잡는다. */
    detailGate: null as Promise<void> | null,
    /** 목록 조회를 이 약속이 끝날 때까지 붙잡는다. */
    listGate: null as Promise<void> | null,
  };
  const posts: Array<{ ifMatch: string | null; body: unknown }> = [];
  const reads = { list: 0, detail: 0 };
  const write = (ifMatch: string | null, body: unknown, apply: () => Eco) => {
    posts.push({ ifMatch, body });
    if (ifMatch !== `"${state.version}"`) return apiErrorResponse(409, 'STALE_VERSION', '다른 사용자가 먼저 변경했습니다.');
    if (state.rejection) return state.rejection();
    state.version += 1;
    state.eco = apply();
    return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: state.eco });
  };
  installMockFetch(async (req) => {
    const ifMatch = req.headers.get('If-Match');
    if (req.pathname === '/api/v1/pdm/scopes') {
      return jsonResponse({ items: [makeScope({ myRole: 'EDITOR', scopeVersion: state.version })] });
    }
    if (req.pathname === `${BASE}/members`) return jsonResponse({ scopeVersion: state.version, items: MEMBERS });
    if (req.pathname === `${BASE}/ecos` && req.method === 'POST') {
      return write(ifMatch, req.body, () => ({ ...ECO, id: 'eco-2', items: [], ...req.body }));
    }
    if (req.pathname === `${BASE}/ecos`) {
      reads.list += 1;
      await state.listGate;
      return jsonResponse({ scopeVersion: state.version, items: [state.eco] });
    }
    if (req.pathname === `${BASE}/ecos/eco-1/submit`) {
      return write(ifMatch, req.body, () => ({ ...state.eco, status: 'IN_REVIEW', lastApprovalId: 'appr-1' }));
    }
    if (req.pathname === `${BASE}/ecos/${state.eco.id}`) {
      reads.detail += 1;
      await state.detailGate;
      if (state.detailFails) return apiErrorResponse(503, 'UNAVAILABLE', '상세 재조회 실패');
      return jsonResponse({ scopeVersion: state.version, item: state.eco });
    }
    if (req.method === 'GET') return jsonResponse({ scopeVersion: state.version, items: [] });
    return undefined;
  });
  return { state, posts, reads };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

describe('ECO 만들기 충돌', () => {
  const DRAFT = { number: 'ECO-2001', title: '새 변경', reason: '충돌 뒤에도 남을 사유' };
  const createBtn = () => screen.getByTestId('pdm-create-eco-submit');
  const expectInputs = () => {
    expect(screen.getByTestId('pdm-eco-number-input')).toHaveValue(DRAFT.number);
    expect(screen.getByTestId('pdm-eco-title-input')).toHaveValue(DRAFT.title);
    expect(screen.getByTestId('pdm-eco-reason-input')).toHaveValue(DRAFT.reason);
  };

  /** 만들기 창에 입력까지 마친 화면. */
  async function filledCreate() {
    const server = setupServer();
    renderWithProviders(<PdmEcoPage />, { entries: ['/pdm/eco?scope=scope-1'], login: 'engineer' });
    const user = userEvent.setup();
    await waitFor(() => expect(screen.getByTestId('pdm-open-create-eco-btn')).toBeEnabled());
    await user.click(screen.getByTestId('pdm-open-create-eco-btn'));
    await user.type(await screen.findByTestId('pdm-eco-number-input'), DRAFT.number);
    await user.type(screen.getByTestId('pdm-eco-title-input'), DRAFT.title);
    await user.type(screen.getByTestId('pdm-eco-reason-input'), DRAFT.reason);
    return { ...server, user };
  }

  it('ECO-CONFLICT-01 409 뒤 입력을 지키고 안내하며, 다시 눌러야 최신 버전으로 만든다', async () => {
    const { state, posts, user } = await filledCreate();
    state.version = 9;
    await user.click(createBtn());

    expect(await screen.findByTestId('stale-version-banner')).toHaveTextContent('다른 사용자가 먼저 변경했습니다.');
    await settle();
    expectInputs();
    expect(screen.getByTestId('stale-version-banner')).toBeInTheDocument();
    expect(posts.map((post) => post.ifMatch)).toEqual(['"5"']);

    await user.click(createBtn());
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts[1]).toEqual({ ifMatch: '"9"', body: DRAFT });
    await waitFor(() => expect(screen.queryByTestId('pdm-create-eco-modal')).not.toBeInTheDocument());
  });

  it('ECO-CONFLICT-02 번호 중복 409에서는 목록을 다시 읽지 않는다', async () => {
    const { state, posts, reads, user } = await filledCreate();
    state.rejection = () => apiErrorResponse(409, 'DUPLICATE', '이미 있는 번호입니다.');
    const before = reads.list;
    await user.click(createBtn());

    expect(await screen.findByTestId('api-error-banner')).toHaveTextContent('이미 있는 번호입니다.');
    await settle();
    expectInputs();
    expect(reads.list).toBe(before);
    expect(posts).toHaveLength(1);
  });

  it('ECO-CONFLICT-02b 목록 재조회 중에는 만들기 제출을 막고 최신 버전 준비 뒤 제출한다', async () => {
    const { state, posts, user } = await filledCreate();
    state.version = 9;
    let openListGate = () => {};
    state.listGate = new Promise((resolve) => (openListGate = resolve));
    await user.click(createBtn());
    await screen.findByTestId('stale-version-banner');
    await settle();
    expect(createBtn()).toBeDisabled();

    openListGate();
    await waitFor(() => expect(createBtn()).toBeEnabled());
    await user.click(createBtn());
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts[1].ifMatch).toBe('"9"');
  });
});

describe('ECO 상신 충돌', () => {
  const confirm = () => screen.getByTestId('pdm-eco-submit-confirm');
  const chosen = () => screen.getByText(/^선택된 결재자:/).textContent;

  /** 상신 창에서 결재자 두 명을 순서대로 고른 화면. */
  async function filledSubmit() {
    const server = setupServer();
    renderWithProviders(<PdmEcoPage />, { entries: ['/pdm/eco?scope=scope-1&eco=eco-1'], login: 'engineer' });
    const user = userEvent.setup();
    await waitFor(() => expect(screen.getByTestId('pdm-eco-submit-btn')).toBeEnabled());
    await user.click(screen.getByTestId('pdm-eco-submit-btn'));
    await user.click(await screen.findByTestId('pdm-eco-approver-u-director'));
    await user.click(screen.getByTestId('pdm-eco-approver-u-qa'));
    return { ...server, user };
  }

  it('ECO-CONFLICT-03 409 뒤 결재자 순서를 지키고 최신 내용을 보여 주며, 다시 눌러야 최신 버전으로 상신한다', async () => {
    const { state, posts, user } = await filledSubmit();
    state.version = 9;
    state.eco = { ...state.eco, title: '다른 사람이 바꾼 제목' };
    await user.click(confirm());

    const modal = screen.getByTestId('pdm-eco-submit-modal');
    expect(await within(modal).findByTestId('stale-version-banner')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('pdm-eco-edit-title')).toHaveValue('다른 사람이 바꾼 제목'));
    await waitFor(() => expect(screen.getByTestId('pdm-eco-row-eco-1')).toHaveTextContent('다른 사람이 바꾼 제목'));
    await settle();
    expect(within(modal).getByTestId('stale-version-banner')).toBeInTheDocument();
    expect(chosen()).toBe('선택된 결재자: 정임원 (director) → 이품질 (qa)');
    expect(posts.map((post) => post.ifMatch)).toEqual(['"5"']);

    await user.click(confirm());
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts[1]).toEqual({ ifMatch: '"9"', body: { approverIds: ['u-director', 'u-qa'] } });
    await waitFor(() => expect(screen.queryByTestId('pdm-eco-submit-modal')).not.toBeInTheDocument());
    expect(await screen.findByTestId('pdm-eco-readonly-reason')).toHaveTextContent('결재 중인 ECO');
  });

  it('ECO-CONFLICT-04 최신 내용을 읽는 동안에는 낡은 버전으로 다시 상신할 수 없다', async () => {
    const { state, posts, user } = await filledSubmit();
    state.version = 9;
    let openGate = () => {};
    state.detailGate = new Promise((resolve) => (openGate = resolve));
    await user.click(confirm());
    await screen.findByTestId('stale-version-banner');
    await settle();
    expect(confirm()).toBeDisabled();

    openGate();
    await waitFor(() => expect(confirm()).toBeEnabled());
    expect(posts).toHaveLength(1);
  });

  it('ECO-CONFLICT-05 최신 내용을 읽지 못하면 다음 시도에서 다시 읽어 회복한다', async () => {
    const { state, posts, reads, user } = await filledSubmit();
    state.version = 9;
    state.detailFails = true;
    const before = reads.detail;
    await user.click(confirm());
    await waitFor(() => expect(reads.detail).toBe(before + 1));
    expect(await within(screen.getByTestId('pdm-eco-submit-modal')).findByText(/상세 재조회 실패/)).toBeInTheDocument();
    await waitFor(() => expect(confirm()).toBeEnabled());

    state.detailFails = false;
    await user.click(confirm());
    await waitFor(() => expect(reads.detail).toBe(before + 2));
    await waitFor(() => expect(confirm()).toBeEnabled());
    expect(chosen()).toBe('선택된 결재자: 정임원 (director) → 이품질 (qa)');
    await user.click(confirm());
    await waitFor(() => expect(posts.map((post) => post.ifMatch)).toEqual(['"5"', '"5"', '"9"']));
  });

  it('ECO-CONFLICT-06 발행 조건 409에서는 상세와 목록을 다시 읽지 않는다', async () => {
    const { state, posts, reads, user } = await filledSubmit();
    state.rejection = () => apiErrorResponse(409, 'RELEASE_BLOCKED', '릴리스 조건을 만족하지 않습니다.');
    const before = { ...reads };
    await user.click(confirm());

    expect(await screen.findByTestId('api-error-banner')).toHaveTextContent('RELEASE_BLOCKED');
    await settle();
    expect(reads).toEqual(before);
    expect(confirm()).toBeEnabled();
    expect(chosen()).toBe('선택된 결재자: 정임원 (director) → 이품질 (qa)');
    expect(posts).toHaveLength(1);
  });

  it('ECO-CONFLICT-07 상신 모달 APPROVER 배지는 줄바꿈 방지 클래스를 갖고, 응답 전 다른 ECO로 옮겨도 목록이 갱신된다', async () => {
    const eco2: Eco = { ...ECO, id: 'eco-2', number: 'ECO-1002', title: '둘째 ECO' };
    let eco1Status: Eco['status'] = 'DRAFT';
    let releaseSubmit!: (res: Response) => void;
    let version = 5;
    installMockFetch((req) => {
      if (req.pathname === '/api/v1/pdm/scopes') {
        return jsonResponse({ items: [makeScope({ myRole: 'EDITOR', scopeVersion: version })] });
      }
      if (req.pathname === `${BASE}/members`) return jsonResponse({ scopeVersion: version, items: MEMBERS });
      if (req.pathname === `${BASE}/ecos`) {
        return jsonResponse({ scopeVersion: version, items: [{ ...ECO, status: eco1Status }, eco2] });
      }
      if (req.pathname === `${BASE}/ecos/eco-1`) {
        return jsonResponse({ scopeVersion: version, item: { ...ECO, status: eco1Status } });
      }
      if (req.pathname === `${BASE}/ecos/eco-2`) return jsonResponse({ scopeVersion: version, item: eco2 });
      if (req.pathname === `${BASE}/ecos/eco-1/submit` && req.method === 'POST') {
        return new Promise<Response>((resolve) => {
          releaseSubmit = resolve;
        });
      }
      if (req.method === 'GET') return jsonResponse({ scopeVersion: version, items: [] });
      return undefined;
    });

    renderWithProviders(<PdmEcoPage />, { entries: ['/pdm/eco?scope=scope-1&eco=eco-1'], login: 'engineer' });
    const user = userEvent.setup();
    await waitFor(() => expect(screen.getByTestId('pdm-eco-submit-btn')).toBeEnabled());
    await user.click(screen.getByTestId('pdm-eco-submit-btn'));
    const modal = await screen.findByTestId('pdm-eco-submit-modal');
    const roleBadge = within(modal).getAllByText('APPROVER')[0];
    expect(roleBadge.className).toContain('whitespace-nowrap');
    expect(roleBadge.className).toContain('shrink-0');

    await user.click(screen.getByTestId('pdm-eco-approver-u-qa'));
    await user.click(screen.getByTestId('pdm-eco-submit-confirm'));
    await waitFor(() => expect(releaseSubmit).toBeDefined());

    // 응답이 오기 전에 다른 ECO로 이동한다.
    await user.click(screen.getByTestId('pdm-eco-row-eco-2'));
    await waitFor(() => expect(screen.getByTestId('pdm-eco-edit-title')).toHaveValue('둘째 ECO'));

    eco1Status = 'IN_REVIEW';
    version = 6;
    releaseSubmit(jsonResponse({ scopeId: 'scope-1', scopeVersion: version, result: { ...ECO, status: 'IN_REVIEW' } }));
    await waitFor(() => expect(screen.getByTestId('pdm-eco-row-eco-1')).toHaveTextContent('결재 중'));
  });

  it('ECO-PICKER-01 대상 유형을 바꿀 때 이전 entityId로 헛된 개정 조회를 보내지 않는다', async () => {
    const part = makePart({ id: 'part-only', number: 'P-1', name: '품목1' });
    const bom = makeBomDetail({ id: 'bom-only', rootPartNumber: 'P-1' });
    const revisionPaths: string[] = [];
    installMockFetch((req) => {
      if (req.pathname === '/api/v1/pdm/scopes') {
        return jsonResponse({ items: [makeScope({ myRole: 'EDITOR', scopeVersion: 5 })] });
      }
      if (req.pathname === `${BASE}/ecos`) return jsonResponse({ scopeVersion: 5, items: [ECO] });
      if (req.pathname === `${BASE}/ecos/eco-1`) return jsonResponse({ scopeVersion: 5, item: ECO });
      if (req.pathname === `${BASE}/parts`) return jsonResponse({ scopeVersion: 5, items: [part] });
      if (req.pathname === `${BASE}/boms`) return jsonResponse({ scopeVersion: 5, items: [bom] });
      if (req.pathname.endsWith('/revisions')) {
        revisionPaths.push(req.pathname);
        if (req.pathname === `${BASE}/parts/part-only/revisions`) {
          return jsonResponse({ scopeVersion: 5, items: [makeRevision()] });
        }
        return apiErrorResponse(404, 'NOT_FOUND', '대상 없음');
      }
      if (req.method === 'GET') return jsonResponse({ scopeVersion: 5, items: [] });
      return undefined;
    });

    renderWithProviders(<PdmEcoPage />, { entries: ['/pdm/eco?scope=scope-1&eco=eco-1'], login: 'engineer' });
    const user = userEvent.setup();
    const entitySelect = await screen.findByTestId('pdm-eco-item-entity');
    await waitFor(() => expect(within(entitySelect).getByRole('option', { name: /P-1/ })).toBeInTheDocument());
    await user.selectOptions(entitySelect, 'part-only');
    await waitFor(() => expect(revisionPaths).toContain(`${BASE}/parts/part-only/revisions`));

    await user.selectOptions(screen.getByTestId('pdm-eco-item-type'), 'BOM');
    await settle();
    expect(revisionPaths).not.toContain(`${BASE}/boms/part-only/revisions`);
  });
});
