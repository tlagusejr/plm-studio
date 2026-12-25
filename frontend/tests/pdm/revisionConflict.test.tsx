import type { FC } from 'react';
import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Part, PdmDocument, PdmRevisionView } from '../../src/api/types';
import { PdmDocumentsPage } from '../../src/features/pdm/documents/PdmDocumentsPage';
import { PdmPartsPage } from '../../src/features/pdm/parts/PdmPartsPage';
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
  kind: 'part' | 'doc';
  Page: FC;
  url: string;
  path: string;
  change: 'NEW_REVISION' | 'NEW_ITERATION';
  openButton: string;
  /** 창을 열 수 있는 최신 개정. */
  current: PdmRevisionView;
  /** 창을 연 사이 다른 곳에서 먼저 만든 개정. */
  next: PdmRevisionView;
}

const A1 = makeRevision({ revisionId: 'rev-a1', revisionLabel: 'A', iteration: 1, sequenceNo: 1 });
const RELEASED = { ...A1, state: 'RELEASED' as const };
const A2 = makeRevision({ revisionId: 'rev-a2', revisionLabel: 'A', iteration: 2, sequenceNo: 2 });
const B1 = makeRevision({ revisionId: 'rev-b1', revisionLabel: 'B', iteration: 1, sequenceNo: 2 });
const PART = { kind: 'part' as const, Page: PdmPartsPage, url: '/pdm/parts?scope=scope-1&part=item-1', path: `${BASE}/parts` };
const DOC = { kind: 'doc' as const, Page: PdmDocumentsPage, url: '/pdm/documents?scope=scope-1&doc=item-1', path: `${BASE}/documents` };

const CASES: RevisionCase[] = [
  { name: '품목 새 개정', ...PART, change: 'NEW_REVISION', openButton: 'pdm-part-new-revision-btn', current: RELEASED, next: B1 },
  { name: '품목 새 반복', ...PART, change: 'NEW_ITERATION', openButton: 'pdm-part-new-iteration-btn', current: A1, next: A2 },
  { name: '문서 새 개정', ...DOC, change: 'NEW_REVISION', openButton: 'pdm-doc-new-revision-btn', current: RELEASED, next: B1 },
];
const DOC_CASE = CASES[2];

/** 범위 버전과 다른 If-Match를 실제 서버처럼 409로 거절하는 서버. 개정 만들기 요청은 받은 그대로 [posts]에 남긴다. */
function setupServer({ kind, path, current, next }: RevisionCase) {
  const state = {
    version: 5,
    title: '원래 이름',
    revisions: [current],
    rejection: null as (() => Response) | null,
    detailFails: false,
    /** 상세 조회를 이 약속이 끝날 때까지 붙잡는다. */
    detailGate: null as Promise<void> | null,
  };
  const posts: Array<{ ifMatch: string | null; body: unknown }> = [];
  const reads = { list: 0, detail: 0, revisions: 0 };
  const view = (): Part | PdmDocument => {
    const revision = state.revisions[0];
    const latestRevisionId = revision.revisionId;
    return kind === 'part'
      ? makePart({ id: 'item-1', name: state.title, revision, latestRevisionId })
      : { id: 'item-1', number: 'DOC-1001', title: state.title, ownerId: 'u-pm', revision, latestRevisionId, file: null, checkout: null };
  };
  const addNext = () => {
    state.version += 1;
    state.revisions = [next, ...state.revisions];
  };
  installMockFetch(async (req) => {
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ scopeVersion: state.version })] });
    if (req.pathname === `${path}/item-1/revisions` && req.method === 'POST') {
      const ifMatch = req.headers.get('If-Match');
      posts.push({ ifMatch, body: req.body });
      if (ifMatch !== `"${state.version}"`) return apiErrorResponse(409, 'STALE_VERSION', '다른 사용자가 먼저 변경했습니다.');
      if (state.rejection) return state.rejection();
      addNext();
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: view() });
    }
    if (req.pathname === `${path}/item-1/revisions`) {
      reads.revisions += 1;
      const items = kind === 'part' ? state.revisions : state.revisions.map((revision) => ({ revision, file: null }));
      return jsonResponse({ scopeVersion: state.version, items });
    }
    if (req.pathname === `${path}/item-1`) {
      reads.detail += 1;
      await state.detailGate;
      if (state.detailFails) return apiErrorResponse(503, 'UNAVAILABLE', '상세 재조회 실패');
      return jsonResponse({ scopeVersion: state.version, item: view() });
    }
    if (req.pathname === path) {
      reads.list += 1;
      return jsonResponse({ scopeVersion: state.version, items: [view()] });
    }
    if (req.method === 'GET') return jsonResponse({ scopeVersion: state.version, items: [] });
    return undefined;
  });
  return { state, posts, reads, addNext };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

function controls(testCase: RevisionCase) {
  const id = (suffix: string) => `pdm-${testCase.kind}-revision-${suffix}`;
  return {
    confirm: () => screen.getByTestId(id('confirm')),
    note: () => screen.getByTestId(id('note')),
    modal: () => screen.getByTestId(id('modal')),
    queryModal: () => screen.queryByTestId(id('modal')),
    blocked: () => screen.queryByTestId(id('blocked')),
  };
}

async function openRevision(user: ReturnType<typeof userEvent.setup>, testCase: RevisionCase) {
  await waitFor(() => expect(screen.getByTestId(testCase.openButton)).toBeEnabled());
  await user.click(screen.getByTestId(testCase.openButton));
  await user.type(controls(testCase).note(), NOTE);
}

/** 개정 창을 열고 메모까지 적은 화면. */
async function filledRevision(testCase: RevisionCase) {
  const server = setupServer(testCase);
  renderWithProviders(<testCase.Page />, { entries: [testCase.url], login: 'pm' });
  const user = userEvent.setup();
  await openRevision(user, testCase);
  return { ...server, ...controls(testCase), user };
}

describe.each(CASES)('$name 창의 버전 충돌', (testCase) => {
  it('REV-CONFLICT-01 409 뒤 메모를 지키고 안내하며, 다시 눌러야 최신 버전으로 만든다', async () => {
    const { state, posts, user, confirm, note, modal, queryModal, blocked } = await filledRevision(testCase);
    state.version = 9;
    await user.click(confirm());

    expect(await within(modal()).findByTestId('stale-version-banner')).toBeInTheDocument();
    await settle();
    expect(within(modal()).getByTestId('stale-version-banner')).toBeInTheDocument();
    expect(note()).toHaveValue(NOTE);
    expect(blocked()).not.toBeInTheDocument();
    expect(posts.map((post) => post.ifMatch)).toEqual(['"5"']);

    await user.click(confirm());
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts[1]).toEqual({ ifMatch: '"9"', body: { change: testCase.change, note: NOTE } });
    await waitFor(() => expect(queryModal()).not.toBeInTheDocument());
  });

  it('REV-CONFLICT-02 그 사이 새 개정이 생겼으면 다시 만들지 못하게 하고 지금 상태를 보여 준다', async () => {
    const { posts, addNext, user, confirm, modal, blocked } = await filledRevision(testCase);
    const label = `${testCase.next.revisionLabel}.${testCase.next.iteration}`;
    addNext();
    await user.click(confirm());

    await waitFor(() => expect(blocked()).toBeInTheDocument());
    expect(within(modal()).getByTestId('stale-version-banner')).toBeInTheDocument();
    expect(modal()).toHaveTextContent(label);
    // 모달 부제목은 열 때의 기준 개정으로 고정되고, 새 개정은 막힘 안내에만 표시된다.
    const baseLabel = `${testCase.current.revisionLabel}.${testCase.current.iteration}`;
    expect(within(modal()).getByRole('heading', { level: 2 }).nextElementSibling).toHaveTextContent(baseLabel);
    expect(within(modal()).getByRole('heading', { level: 2 }).nextElementSibling).not.toHaveTextContent(label);
    expect(confirm()).toBeDisabled();
    await waitFor(() =>
      expect(screen.getByTestId(testCase.kind === 'part' ? 'pdm-part-revisions-list' : 'pdm-doc-versions-list')).toHaveTextContent(label),
    );
    await user.click(within(modal()).getByRole('button', { name: '취소' }));
    expect(posts).toHaveLength(1);
    if (testCase.change === 'NEW_REVISION') {
      expect(screen.queryByTestId(testCase.openButton)).not.toBeInTheDocument();
      return;
    }
    // 새 반복은 지금 개정을 보고 창을 다시 열면 만들 수 있고, 지난 충돌 안내는 남지 않는다.
    await openRevision(user, testCase);
    expect(within(modal()).queryByRole('alert')).not.toBeInTheDocument();
    expect(confirm()).toBeEnabled();
  });

  it('REV-CONFLICT-03 최신 내용을 읽는 동안 막고, 읽지 못하면 다음 시도에서 회복한다', async () => {
    const { state, posts, reads, user, confirm } = await filledRevision(testCase);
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

  it('REV-CONFLICT-04 버전 충돌이 아닌 409에서는 다시 읽지 않는다', async () => {
    const { state, posts, reads, user, confirm, note, modal, blocked } = await filledRevision(testCase);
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
});

it('REV-CONFLICT-05 문서를 다시 읽어도 저장하지 않은 제목과 그 기준 버전은 그대로다', async () => {
  const testCase = DOC_CASE;
  const server = setupServer({ ...testCase, current: A1 });
  renderWithProviders(<testCase.Page />, { entries: [testCase.url], login: 'pm' });
  const user = userEvent.setup();
  fireEvent.change(await screen.findByTestId('pdm-doc-edit-title'), { target: { value: '저장하지 않은 제목' } });

  // 편집하는 사이 A.1이 발행돼 편집 칸은 닫히고 새 개정 버튼이 열린다.
  server.state.version = 6;
  server.state.revisions = [RELEASED];
  await user.click(screen.getByTestId('pdm-doc-refresh-btn'));
  await openRevision(user, testCase);
  server.addNext();
  await user.click(controls(testCase).confirm());

  await waitFor(() => expect(controls(testCase).blocked()).toBeInTheDocument());
  expect(screen.getByTestId('pdm-doc-edit-title')).toHaveValue('저장하지 않은 제목');
  expect(screen.getByTestId('pdm-doc-edit-form')).toHaveTextContent('기준 v5');
  expect(screen.getByTestId('pdm-conflict-notice')).toHaveTextContent('v7');
  expect(server.posts).toHaveLength(1);
});

it('REV-CONFLICT-06 BOM 개정 모달도 충돌 재조회로 새 개정이 생겼을 때 부제목 기준 개정을 고정한다', async () => {
  let version = 5;
  let revisions: PdmRevisionView[] = [RELEASED];
  const view = () =>
    makeBomDetail({
      id: 'bom-1',
      revision: revisions[0],
      latestRevisionId: revisions[0].revisionId,
    });
  installMockFetch((req) => {
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ scopeVersion: version })] });
    if (req.pathname === `${BASE}/boms/bom-1/revisions` && req.method === 'POST') {
      return apiErrorResponse(409, 'STALE_VERSION', '다른 사용자가 먼저 변경했습니다.');
    }
    if (req.pathname === `${BASE}/boms/bom-1/revisions`) return jsonResponse({ scopeVersion: version, items: revisions });
    if (req.pathname === `${BASE}/boms/bom-1`) return jsonResponse({ scopeVersion: version, item: view() });
    if (req.pathname === `${BASE}/boms/bom-1/tree`) {
      return jsonResponse({ scopeVersion: version, item: makeBomTree({ bomRevisionId: revisions[0].revisionId }) });
    }
    if (req.pathname === `${BASE}/parts/part-root`) return jsonResponse({ scopeVersion: version, item: makePart({ id: 'part-root' }) });
    if (req.pathname === `${BASE}/boms`) return jsonResponse({ scopeVersion: version, items: [view()] });
    return undefined;
  });

  renderWithProviders(<PdmBomBrowser View={TestBomView} />, { entries: ['/pdm/bom?scope=scope-1&bom=bom-1'], login: 'pm' });
  const user = userEvent.setup();
  await user.click(await screen.findByTestId('pdm-bom-new-revision-btn'));
  const modal = await screen.findByTestId('pdm-bom-revision-modal');
  const subtitle = within(modal).getByRole('heading', { level: 2 }).nextElementSibling;
  expect(subtitle).toHaveTextContent('A.1');

  version = 6;
  revisions = [B1, RELEASED];
  await user.click(within(modal).getByTestId('pdm-bom-revision-confirm'));
  await waitFor(() => expect(within(modal).getByTestId('pdm-bom-revision-blocked')).toBeInTheDocument());
  expect(subtitle).toHaveTextContent('A.1');
  expect(subtitle).not.toHaveTextContent('B.1');
  expect(within(modal).getByTestId('pdm-bom-revision-blocked')).toHaveTextContent('B.1');
});
