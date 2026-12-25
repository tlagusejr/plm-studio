import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { PdmRevisionView } from '../../src/api/types';
import { PdmBomBrowser } from '../../src/features/pdm/bom/PdmBomBrowser';
import {
  apiErrorResponse,
  installMockFetch,
  jsonResponse,
  makeBomDetail,
  makeBomTree,
  makePart,
  makeRevision,
  makeScope,
  renderWithProviders,
  TestBomView,
} from './testUtils';

const BASE = '/api/v1/pdm/scopes/scope-1';
const NOTE = '충돌 뒤에도 남을 메모';

interface RevisionCase {
  name: string;
  usage: 'EBOM' | 'MBOM';
  change: 'NEW_REVISION' | 'NEW_ITERATION';
  openButton: string;
  /** 창을 열 수 있는 최신 개정. */
  current: PdmRevisionView;
  /** 창을 연 사이 다른 곳에서 먼저 만든 개정. */
  next: PdmRevisionView;
}

const A1 = makeRevision({ revisionId: 'bom-a1', revisionLabel: 'A', iteration: 1, sequenceNo: 1 });
const REVISION = {
  change: 'NEW_REVISION' as const,
  openButton: 'pdm-bom-new-revision-btn',
  current: { ...A1, state: 'RELEASED' as const },
  next: makeRevision({ revisionId: 'bom-b1', revisionLabel: 'B', iteration: 1, sequenceNo: 2 }),
};
const ITERATION = {
  change: 'NEW_ITERATION' as const,
  openButton: 'pdm-bom-new-iteration-btn',
  current: A1,
  next: makeRevision({ revisionId: 'bom-a2', revisionLabel: 'A', iteration: 2, sequenceNo: 2 }),
};
const CASES: RevisionCase[] = [
  { name: 'EBOM 새 개정', usage: 'EBOM', ...REVISION },
  { name: 'EBOM 새 반복', usage: 'EBOM', ...ITERATION },
  { name: 'MBOM 새 개정', usage: 'MBOM', ...REVISION },
  { name: 'MBOM 새 반복', usage: 'MBOM', ...ITERATION },
];

/** 범위 버전과 다른 If-Match를 실제 서버처럼 409로 거절하는 서버. 개정 만들기 요청은 받은 그대로 [posts]에 남긴다. */
function setupServer({ usage, current, next }: RevisionCase) {
  const state = {
    version: 5,
    revisions: [current],
    rootPartRevisionId: 'rev-root-a1',
    rejection: null as (() => Response) | null,
    detailFails: false,
    /** 상세 조회를 이 약속이 끝날 때까지 붙잡는다. */
    detailGate: null as Promise<void> | null,
  };
  const posts: Array<{ ifMatch: string | null; body: unknown }> = [];
  const reads = { list: 0, detail: 0, revisions: 0 };
  const view = () =>
    makeBomDetail({
      usage,
      revision: state.revisions[0],
      latestRevisionId: state.revisions[0].revisionId,
      rootPartRevisionId: state.rootPartRevisionId,
      ...(usage === 'MBOM' && {
        source: { ebomBomId: 'ebom-1', ebomRevisionId: 'e-a1', revisionLabel: 'A', iteration: 1 },
        lineMappings: [{ lineKey: 'k1', sourceLineKey: 'k1' }],
      }),
    });
  const addNext = () => {
    state.version += 1;
    state.revisions = [next, ...state.revisions];
  };
  installMockFetch(async (req) => {
    const item = (value: unknown) => jsonResponse({ scopeVersion: state.version, item: value });
    const items = (value: unknown[]) => jsonResponse({ scopeVersion: state.version, items: value });
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ scopeVersion: state.version })] });
    if (req.pathname === `${BASE}/boms/bom-1/revisions` && req.method === 'POST') {
      const ifMatch = req.headers.get('If-Match');
      posts.push({ ifMatch, body: req.body });
      if (ifMatch !== `"${state.version}"`) return apiErrorResponse(409, 'STALE_VERSION', '다른 사용자가 먼저 변경했습니다.');
      if (state.rejection) return state.rejection();
      addNext();
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: view() }, 201);
    }
    if (req.pathname === `${BASE}/boms/bom-1/revisions`) {
      reads.revisions += 1;
      return items(state.revisions);
    }
    if (req.pathname === `${BASE}/boms/bom-1`) {
      reads.detail += 1;
      await state.detailGate;
      return state.detailFails ? apiErrorResponse(503, 'UNAVAILABLE', '상세 재조회 실패') : item(view());
    }
    if (req.pathname === `${BASE}/boms/bom-1/tree`) return item(makeBomTree({ bomRevisionId: state.revisions[0].revisionId }));
    if (req.pathname === `${BASE}/boms/ebom-1`) return item(makeBomDetail({ id: 'ebom-1' }));
    if (req.pathname === `${BASE}/parts/part-root`) return item(makePart({ id: 'part-root' }));
    if (req.pathname === `${BASE}/boms`) {
      reads.list += 1;
      return items([view()]);
    }
    return undefined;
  });
  return { state, posts, reads, addNext };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
const confirm = () => screen.getByTestId('pdm-bom-revision-confirm');
const note = () => screen.getByTestId('pdm-bom-revision-note');
const modal = () => screen.getByTestId('pdm-bom-revision-modal');
const queryModal = () => screen.queryByTestId('pdm-bom-revision-modal');
const blocked = () => screen.queryByTestId('pdm-bom-revision-blocked');

async function openBom(testCase: RevisionCase) {
  const server = setupServer(testCase);
  renderWithProviders(<PdmBomBrowser View={TestBomView} />, { entries: ['/pdm/bom?scope=scope-1&bom=bom-1'], login: 'pm' });
  await waitFor(() => expect(screen.getByTestId(testCase.openButton)).toBeEnabled());
  return { ...server, user: userEvent.setup() };
}

/** 개정 창을 열고 메모까지 적은 화면. */
async function filledRevision(testCase: RevisionCase) {
  const server = await openBom(testCase);
  await server.user.click(screen.getByTestId(testCase.openButton));
  await server.user.type(note(), NOTE);
  return server;
}

describe.each(CASES)('$name 창의 버전 충돌', (testCase) => {
  it('BOM-REV-CONFLICT-01 409 뒤 메모를 지키고 안내하며, 다시 눌러야 최신 버전으로 만든다', async () => {
    const { state, posts, user } = await filledRevision(testCase);
    state.version = 9;
    state.rootPartRevisionId = 'rev-root-a2';
    await user.click(confirm());

    expect(await within(modal()).findByTestId('stale-version-banner')).toBeInTheDocument();
    await settle();
    expect(within(modal()).getByTestId('stale-version-banner')).toBeInTheDocument();
    expect(note()).toHaveValue(NOTE);
    expect(blocked()).not.toBeInTheDocument();
    expect(posts.map((post) => post.ifMatch)).toEqual(['"5"']);

    await user.click(confirm());
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts[1]).toEqual({
      ifMatch: '"9"',
      body: { change: testCase.change, rootPartRevisionId: 'rev-root-a2', note: NOTE },
    });
    await waitFor(() => expect(queryModal()).not.toBeInTheDocument());
  });

  it('BOM-REV-CONFLICT-02 그 사이 새 개정이 생겼으면 다시 만들지 못하게 하고 지금 상태를 보여 준다', async () => {
    const { posts, addNext, user } = await filledRevision(testCase);
    const label = `${testCase.next.revisionLabel}.${testCase.next.iteration}`;
    addNext();
    await user.click(confirm());

    await waitFor(() => expect(blocked()).toBeInTheDocument());
    expect(within(modal()).getByTestId('stale-version-banner')).toBeInTheDocument();
    expect(modal()).toHaveTextContent(label);
    expect(confirm()).toBeDisabled();
    await waitFor(() =>
      expect(within(screen.getByTestId('pdm-bom-revision-select')).getAllByRole('option', { hidden: true })).toHaveLength(3),
    );
    expect(screen.getByTestId('pdm-bom-row-bom-1')).toHaveTextContent(label);
    await user.click(within(modal()).getByRole('button', { name: '취소' }));
    expect(posts).toHaveLength(1);

    // 지금 최신 개정은 작성 중이라 새 반복만 열 수 있고, 다시 연 창에 지난 충돌 안내는 남지 않는다.
    expect(screen.queryByTestId('pdm-bom-new-revision-btn')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('pdm-bom-new-iteration-btn'));
    expect(within(modal()).queryByRole('alert')).not.toBeInTheDocument();
    expect(confirm()).toBeEnabled();
  });

  it('BOM-REV-CONFLICT-03 최신 내용을 읽는 동안 막고, 읽지 못하면 다음 시도에서 회복한다', async () => {
    const { state, posts, reads, user } = await filledRevision(testCase);
    state.version = 9;
    state.detailFails = true;
    let openGate = () => {};
    state.detailGate = new Promise((resolve) => (openGate = resolve));
    const before = reads.detail;
    await user.click(confirm());
    await waitFor(() => expect(reads.detail).toBe(before + 1));
    await settle();
    expect(confirm()).toBeDisabled();
    openGate();
    await waitFor(() => expect(confirm()).toBeEnabled());

    state.detailFails = false;
    await user.click(confirm());
    await waitFor(() => expect(reads.detail).toBe(before + 2));
    await waitFor(() => expect(confirm()).toBeEnabled());
    await user.click(confirm());
    await waitFor(() => expect(posts.map((post) => post.ifMatch)).toEqual(['"5"', '"5"', '"9"']));
  });

  it('BOM-REV-CONFLICT-04 버전 충돌이 아닌 409에서는 다시 읽지 않는다', async () => {
    const { state, posts, reads, user } = await filledRevision(testCase);
    state.rejection = () => apiErrorResponse(409, 'INVALID_TRANSITION', '지금은 만들 수 없습니다.');
    const before = { ...reads };
    await user.click(confirm());

    expect(await within(modal()).findByTestId('api-error-banner')).toHaveTextContent('지금은 만들 수 없습니다.');
    await settle();
    expect(reads).toEqual(before);
    expect(note()).toHaveValue(NOTE);
    expect(blocked()).not.toBeInTheDocument();
    expect(confirm()).toBeEnabled();
    expect(posts).toHaveLength(1);
  });

  it('BOM-REV-CONFLICT-06 창을 연 사이 같은 개정이 검토 중으로 바뀌면 막힘 안내를 보여 주고 만들기를 막는다', async () => {
    const { state, posts, user } = await filledRevision(testCase);
    state.version += 1;
    state.revisions = [{ ...state.revisions[0], state: 'IN_REVIEW' }, ...state.revisions.slice(1)];
    await user.click(confirm());

    await waitFor(() => expect(blocked()).toBeInTheDocument());
    expect(within(modal()).getByTestId('stale-version-banner')).toBeInTheDocument();
    expect(confirm()).toBeDisabled();
    expect(posts).toHaveLength(1);
  });
});

it.each(CASES.filter((testCase) => testCase.change === 'NEW_ITERATION'))(
  'BOM-REV-CONFLICT-05 $usage: 저장하지 않은 초안이 있으면 개정 창을 열 수 없고, 다시 읽어도 초안과 기준 버전은 그대로다',
  async (testCase) => {
    const { state, user } = await openBom(testCase);
    const quantity = screen.getByTestId('bom-qty-/k1');
    await user.clear(quantity);
    await user.type(quantity, '7');
    expect(screen.getByTestId(testCase.openButton)).toBeDisabled();

    state.version = 9;
    await user.click(screen.getByTestId('pdm-bom-reload-btn'));
    await waitFor(() => expect(screen.getByTestId('bom-draft')).toHaveTextContent('"remoteVersion":9'));
    expect(screen.getByTestId('bom-qty-/k1')).toHaveValue('7');
    expect(screen.getByTestId('bom-draft')).toHaveTextContent('"baseVersion":5');
    expect(screen.getByTestId(testCase.openButton)).toBeDisabled();
  },
);
