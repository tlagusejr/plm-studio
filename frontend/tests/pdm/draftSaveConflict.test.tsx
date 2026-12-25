import type { FC } from 'react';
import { describe, expect, it } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PdmEcoPage } from '../../src/features/pdm/change/PdmEcoPage';
import { PdmEcrPage } from '../../src/features/pdm/change/PdmEcrPage';
import { PdmDocumentsPage } from '../../src/features/pdm/documents/PdmDocumentsPage';
import { PdmPartsPage } from '../../src/features/pdm/parts/PdmPartsPage';
import { apiErrorResponse, installMockFetch, jsonResponse, makePart, makeRevision, makeScope, renderWithProviders } from './testUtils';

const BASE = '/api/v1/pdm/scopes/scope-1';
const MINE = '내가 고친 내용';
const THEIRS = '다른 사람이 바꾼 내용';
const REVISION = makeRevision({ revisionId: 'rev-a1', revisionLabel: 'A', iteration: 1 });

interface Row {
  id: string;
  title: string;
}

interface DraftCase {
  name: string;
  Page: FC;
  /** 화면 주소와 선택 파라미터. */
  url: string;
  prefix: string;
  /** BASE 아래의 자원 이름. */
  resource: string;
  field: string;
  discardText: string;
  item: (row: Row) => object;
  /** 제목(이름)만 고친 저장 본문. */
  body: (title: string) => object;
  /** 저장에 성공한 뒤 차례로 다시 읽는 주소. */
  readsAfterSave: string[];
}

const CHANGE = { reason: '처음 사유', ownerId: 'u-pm', status: 'DRAFT', items: [], lastApprovalId: null };
const HELD = { ownerId: 'u-pm', revision: REVISION, latestRevisionId: REVISION.revisionId };

const ECO: DraftCase = {
  name: 'ECO',
  Page: PdmEcoPage,
  url: '/pdm/eco?scope=scope-1&eco=',
  prefix: 'pdm-eco',
  resource: '/ecos',
  field: 'pdm-eco-edit-title',
  discardText: '저장하지 않은 ECO 초안 변경을 버리고 최신 서버 내용으로 되돌립니다.',
  item: ({ id, title }) => ({ ...CHANGE, id, number: `NO-${id}`, title, ecnId: null }),
  body: (title) => ({ title, reason: '처음 사유', items: [] }),
  readsAfterSave: ['/ecos/item-1', '/ecos'],
};
const ECR: DraftCase = {
  name: 'ECR',
  Page: PdmEcrPage,
  url: '/pdm/ecr?scope=scope-1&ecr=',
  prefix: 'pdm-ecr',
  resource: '/ecrs',
  field: 'pdm-ecr-edit-title',
  discardText: '저장하지 않은 ECR 초안 변경을 버리고 최신 서버 내용으로 되돌립니다.',
  item: ({ id, title }) => ({ ...CHANGE, id, number: `NO-${id}`, title, draftRevision: 1, ecoId: null, ecoNumber: null, ecoStatus: null }),
  body: (title) => ({ title, reason: '처음 사유', items: [] }),
  readsAfterSave: ['/ecrs/item-1', '/ecrs'],
};
const PART: DraftCase = {
  name: '품목',
  Page: PdmPartsPage,
  url: '/pdm/parts?scope=scope-1&part=',
  prefix: 'pdm-part',
  resource: '/parts',
  field: 'pdm-part-edit-name',
  discardText: '저장하지 않은 초안을 버리고 최신 서버 내용으로 되돌립니다.',
  item: ({ id, title }) => makePart({ ...HELD, id, number: `NO-${id}`, name: title, description: null }),
  body: (name) => ({ name, description: null, unit: 'EA' }),
  readsAfterSave: ['/parts/item-1', '/parts/item-1/revisions', '/parts'],
};
const DOCUMENT: DraftCase = {
  name: '문서',
  Page: PdmDocumentsPage,
  url: '/pdm/documents?scope=scope-1&doc=',
  prefix: 'pdm-doc',
  resource: '/documents',
  field: 'pdm-doc-edit-title',
  discardText: '저장하지 않은 제목 변경을 버리고 최신 서버 내용으로 되돌립니다.',
  item: ({ id, title }) => ({ ...HELD, id, number: `NO-${id}`, title, file: null, checkout: null }),
  body: (title) => ({ title }),
  readsAfterSave: ['/documents/item-1', '/documents'],
};

/** 범위 버전과 다른 If-Match를 실제 서버처럼 409로 거절하는 서버. 상세·목록·이력 요청을 받은 순서대로 [requests]에 남긴다. */
function setupServer({ resource, item }: DraftCase) {
  const state = {
    version: 5,
    rows: [
      { id: 'item-1', title: '처음 내용' },
      { id: 'item-2', title: '둘째 내용' },
    ],
    /** 버전이 맞아도 돌려줄 거절. */
    rejection: null as (() => Response) | null,
    /** 저장 응답을 이 약속이 끝날 때까지 붙잡는다. */
    saveGate: null as Promise<void> | null,
  };
  const requests: string[] = [];
  const puts: Array<{ ifMatch: string | null; body: unknown }> = [];
  const watched = new RegExp(`^${resource}(/item-\\d(/revisions)?)?$`);
  installMockFetch(async (req) => {
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ scopeVersion: state.version })] });
    const path = req.pathname.replace(BASE, '');
    if (watched.test(path)) requests.push(`${req.method} ${path}`);
    const row = state.rows.find(({ id }) => path === `${resource}/${id}`);
    if (row && req.method === 'PUT') {
      const ifMatch = req.headers.get('If-Match');
      puts.push({ ifMatch, body: req.body });
      const answer = () => {
        if (ifMatch !== `"${state.version}"`) return apiErrorResponse(409, 'STALE_VERSION', '다른 사용자가 먼저 변경했습니다.');
        if (state.rejection) return state.rejection();
        state.version += 1;
        row.title = req.body.title ?? req.body.name;
        return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: item(row) });
      };
      const response = answer();
      await state.saveGate;
      return response;
    }
    if (row) return jsonResponse({ scopeVersion: state.version, item: item(row) });
    if (path === resource) return jsonResponse({ scopeVersion: state.version, items: state.rows.map(item) });
    if (req.method === 'GET') return jsonResponse({ scopeVersion: state.version, items: [] });
    return undefined;
  });
  /** 다른 사용자가 같은 대상을 먼저 저장한 상황. */
  const changeByOther = () => {
    state.version = 9;
    state.rows[0].title = THEIRS;
  };
  return { state, requests, puts, changeByOther };
}

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 50)));

function controls({ prefix, field }: DraftCase) {
  return {
    input: () => screen.getByTestId(field),
    form: () => screen.getByTestId(`${prefix}-edit-form`),
    saveBtn: () => screen.getByTestId(`${prefix}-save-btn`),
    dirty: () => screen.queryByTestId(`${prefix}-dirty-indicator`),
    notice: () => screen.queryByTestId('pdm-conflict-notice'),
  };
}

/** 첫 대상의 제목(이름)을 고친 화면. 요청 기록은 여기서부터 센다. */
async function editing(testCase: DraftCase) {
  const server = setupServer(testCase);
  renderWithProviders(<testCase.Page />, { entries: [`${testCase.url}item-1`], login: 'pm' });
  const user = userEvent.setup();
  const view = controls(testCase);
  fireEvent.change(await screen.findByTestId(testCase.field), { target: { value: MINE } });
  await settle();
  server.requests.length = 0;
  return { ...server, ...view, user };
}

/** 저장해 409를 받고 최신본까지 읽은 화면. */
async function rejectedSave(testCase: DraftCase) {
  const page = await editing(testCase);
  page.changeByOther();
  await page.user.click(page.saveBtn());
  await waitFor(() => expect(page.notice()).toHaveTextContent('v9'));
  await settle();
  return page;
}

// ECR의 같은 확인은 ecrConflict.test.tsx에 있다.
describe.each([ECO, PART, DOCUMENT])('$name 초안의 저장 충돌', (testCase) => {
  const detail = `GET ${testCase.resource}/item-1`;
  const put = `PUT ${testCase.resource}/item-1`;

  it('DRAFT-CONFLICT-01 409를 받으면 초안과 기준 버전을 지키고 상세만 한 번 다시 읽으며 다시 보내지 않는다', async () => {
    const { state, requests, puts, user, input, form, saveBtn, dirty, notice } = await rejectedSave(testCase);

    expect(notice()).toHaveTextContent('저장이 거절되었습니다 (409 STALE_VERSION)');
    expect(notice()).toHaveTextContent('최신 서버 내용(v9) 위에 내 초안이 반영');
    expect(input()).toHaveValue(MINE);
    expect(form()).toHaveTextContent('기준 v5');
    expect(dirty()).toBeInTheDocument();
    expect(saveBtn()).toBeDisabled();
    expect(within(form()).queryByTestId('stale-version-banner')).not.toBeInTheDocument();
    expect(requests).toEqual([put, detail]);

    state.version = 10;
    await user.click(screen.getByTestId('pdm-conflict-reload-btn'));
    await waitFor(() => expect(notice()).toHaveTextContent('v10'));
    await settle();
    expect(input()).toHaveValue(MINE);
    expect(form()).toHaveTextContent('기준 v5');
    expect(requests).toEqual([put, detail, detail]);
    expect(puts.map((entry) => entry.ifMatch)).toEqual(['"5"']);
  });

  it('DRAFT-CONFLICT-02 내 변경 유지를 고르고 다시 눌러야 최신 버전으로 저장한다', async () => {
    const { state, puts, user, input, form, saveBtn, dirty, notice } = await rejectedSave(testCase);

    await user.click(screen.getByTestId('pdm-conflict-rebase-btn'));
    expect(notice()).not.toBeInTheDocument();
    expect(input()).toHaveValue(MINE);
    expect(form()).toHaveTextContent('기준 v9');
    expect(puts).toHaveLength(1);

    await user.click(saveBtn());
    await waitFor(() => expect(dirty()).not.toBeInTheDocument());
    expect(puts.slice(1)).toEqual([{ ifMatch: '"9"', body: testCase.body(MINE) }]);
    expect(form()).toHaveTextContent('기준 v10');
    expect(state.rows[0].title).toBe(MINE);
  });

  it('DRAFT-CONFLICT-03 버리기는 확인을 거쳐 서버의 최신 내용을 보여 주고 보내지 않는다', async () => {
    const { requests, user, input, form, dirty, notice } = await rejectedSave(testCase);
    const modal = () => screen.queryByTestId(`${testCase.prefix}-discard-modal`);

    await user.click(screen.getByTestId('pdm-conflict-discard-btn'));
    expect(within(modal()!).getByText(testCase.discardText)).toBeInTheDocument();
    await user.click(within(modal()!).getByRole('button', { name: '취소' }));
    expect(modal()).not.toBeInTheDocument();
    expect(input()).toHaveValue(MINE);
    expect(notice()).toBeInTheDocument();

    await user.click(screen.getByTestId('pdm-conflict-discard-btn'));
    await user.click(screen.getByTestId(`${testCase.prefix}-discard-confirm`));
    expect(modal()).not.toBeInTheDocument();
    expect(input()).toHaveValue(THEIRS);
    expect(form()).toHaveTextContent('기준 v9');
    expect(notice()).not.toBeInTheDocument();
    expect(dirty()).not.toBeInTheDocument();
    await settle();
    expect(requests).toEqual([put, detail]);
  });
});

describe.each([ECO, ECR, PART, DOCUMENT])('$name 초안의 저장 요청', (testCase) => {
  const { resource, prefix } = testCase;
  const put = `PUT ${resource}/item-1`;

  it('DRAFT-SAVE-01 저장에 성공하면 정해진 순서로 한 번씩만 다시 읽는다', async () => {
    const { requests, puts, user, saveBtn, dirty } = await editing(testCase);
    await user.click(saveBtn());

    await waitFor(() => expect(dirty()).not.toBeInTheDocument());
    await settle();
    expect(requests).toEqual([put, ...testCase.readsAfterSave.map((path) => `GET ${path}`)]);
    expect(puts).toEqual([{ ifMatch: '"5"', body: testCase.body(MINE) }]);
  });

  it('DRAFT-SAVE-02 버전 충돌이 아닌 409는 초안을 지키고 이유를 보여 주며 다시 읽지 않는다', async () => {
    const { state, requests, user, input, form, saveBtn, notice } = await editing(testCase);
    state.rejection = () => apiErrorResponse(409, 'INVALID_TRANSITION', '지금은 저장할 수 없습니다.');
    await user.click(saveBtn());

    expect(await within(form()).findByTestId('api-error-banner')).toHaveTextContent('지금은 저장할 수 없습니다.');
    await settle();
    expect(notice()).not.toBeInTheDocument();
    expect(input()).toHaveValue(MINE);
    expect(saveBtn()).toBeEnabled();
    expect(requests).toEqual([put]);
  });

  it('DRAFT-SAVE-03 비운 제목은 보내지 않고 알리며, 버리면 알림도 지운다', async () => {
    const { requests, user, input, form, saveBtn } = await editing(testCase);
    fireEvent.change(input(), { target: { value: ' ' } });
    await user.click(saveBtn());
    expect(within(form()).getByRole('alert')).toHaveTextContent('을(를) 입력하세요.');

    await user.click(screen.getByTestId(`${prefix}-discard-btn`));
    await user.click(screen.getByTestId(`${prefix}-discard-confirm`));
    expect(input()).toHaveValue('처음 내용');
    expect(within(form()).queryByRole('alert')).not.toBeInTheDocument();
    await waitFor(() => expect(input()).toHaveFocus());
    await settle();
    expect(requests).toEqual([]);
  });

  it.each([
    { result: '성공', stale: false },
    { result: '409', stale: true },
  ])('DRAFT-SAVE-04 다른 대상으로 옮긴 뒤 늦게 온 저장 $result은 새 대상의 화면을 바꾸지 않는다', async ({ stale }) => {
    const { state, requests, changeByOther, user, input, saveBtn, dirty, notice } = await editing(testCase);
    if (stale) changeByOther();
    let openGate = () => {};
    state.saveGate = new Promise((resolve) => (openGate = resolve));
    await user.click(saveBtn());
    await user.click(screen.getByTestId(`${prefix}-row-item-2`));
    await waitFor(() => expect(input()).toHaveValue('둘째 내용'));
    await settle();
    requests.length = 0;

    openGate();
    await settle();
    expect(input()).toHaveValue('둘째 내용');
    expect(dirty()).not.toBeInTheDocument();
    expect(notice()).not.toBeInTheDocument();
    // 성공은 범위 버전을 올리므로 지금 대상의 상세와 목록만 다시 읽는다.
    expect(requests).toEqual(stale ? [] : [`GET ${resource}/item-2`, `GET ${resource}`]);
  });

  it('DRAFT-SAVE-05 다른 대상으로 옮기면 이전 대상의 검사 오류와 버리기 창이 남지 않는다', async () => {
    const { user, input, form, saveBtn } = await editing(testCase);
    fireEvent.change(input(), { target: { value: ' ' } });
    await user.click(saveBtn());
    expect(within(form()).getByRole('alert')).toHaveTextContent('을(를) 입력하세요.');

    await user.click(screen.getByTestId(`${prefix}-row-item-2`));
    await waitFor(() => expect(input()).toHaveValue('둘째 내용'));
    expect(within(form()).queryByRole('alert')).not.toBeInTheDocument();

    fireEvent.change(input(), { target: { value: MINE } });
    await user.click(screen.getByTestId(`${prefix}-discard-btn`));
    expect(screen.getByTestId(`${prefix}-discard-modal`)).toBeInTheDocument();

    await user.click(screen.getByTestId(`${prefix}-row-item-1`));
    await waitFor(() => expect(input()).toHaveValue('처음 내용'));
    expect(screen.queryByTestId(`${prefix}-discard-modal`)).not.toBeInTheDocument();
  });
});
