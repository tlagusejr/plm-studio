import { describe, expect, it } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Eco, Ecr } from '../../src/api/types';
import { PdmEcnPage } from '../../src/features/pdm/change/PdmEcnPage';
import { PdmEcoPage } from '../../src/features/pdm/change/PdmEcoPage';
import { PdmEcrPage } from '../../src/features/pdm/change/PdmEcrPage';
import {
  apiErrorResponse, installMockFetch, jsonResponse, makePart, makeRevision, makeScope, renderWithProviders, type MockRequest,
} from './testUtils';

/** 설계 변경 화면의 읽기 실패. 읽지 못한 것을 "없음"으로 적지 않고, 그 자리에서 다시 읽을 수 있어야 한다. */

const BASE = '/api/v1/pdm/scopes/scope-1';
const MEMBERS = [
  { userId: 'u-engineer', displayName: '김설계', role: 'EDITOR' },
  { userId: 'u-pm', displayName: '박피엠', role: 'MANAGER' },
  { userId: 'u-qa', displayName: '이품질', role: 'APPROVER' },
];
const TARGET = {
  entityType: 'PART' as const, entityId: 'part-1', number: 'P-1001', name: '플레이트',
  from: null, to: { revisionId: 'rev-a1', revisionLabel: 'A', iteration: 1, state: 'IN_WORK' as const },
};
const makeEco = (id: string, title = `변경 ${id}`): Eco => ({
  id, number: id.toUpperCase(), title, reason: null, ownerId: 'u-engineer', status: 'DRAFT', items: [TARGET],
  lastApprovalId: null, ecnId: null, ecrId: null,
});
const makeEcr = (id: string): Ecr => ({
  id, number: id.toUpperCase(), title: `요청 ${id}`, reason: '균열', ownerId: 'u-engineer', status: 'DRAFT', draftRevision: 1,
  items: [{ entityType: 'PART', entityId: 'part-1', number: 'P-1001', name: '플레이트', usage: null, revision: { revisionId: 'rev-a1', revisionLabel: 'A', iteration: 1, state: 'RELEASED' } }],
  lastApprovalId: null, ecoId: null, ecoNumber: null, ecoStatus: null,
} as Ecr);
const makeEcn = (id: string) => ({
  id, number: id.toUpperCase(), ecoId: 'eco-1', ecoNumber: 'ECO-1', title: `통지 ${id}`, issuedBy: 'u-qa', issuedAt: '2026-12-23T03:00:00Z', items: [],
});

function server(intercept?: (req: MockRequest) => Response | Promise<Response> | undefined, policies = {}) {
  const state = { version: 5, fail: null as RegExp | null, status: 503, ecos: [makeEco('eco-1'), makeEco('eco-2')] };
  const gets: string[] = [];
  const writes: string[] = [];
  installMockFetch((req) => {
    const path = req.pathname.replace(BASE, '');
    (req.method === 'GET' ? gets : writes).push(path);
    const answer = intercept?.(req);
    if (answer) return answer;
    if (req.method === 'GET' && state.fail?.test(path)) return apiErrorResponse(state.status, 'INTERNAL_ERROR', '서버가 잠시 응답하지 않습니다.');
    const items = (list: unknown[]) => jsonResponse({ scopeVersion: state.version, items: list });
    const one = (item: unknown) => (item ? jsonResponse({ scopeVersion: state.version, item }) : undefined);
    if (req.method !== 'GET') {
      state.version += 1;
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result: path.startsWith('/ecr') ? makeEcr('ecr-1') : state.ecos[0] });
    }
    if (path === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ scopeVersion: state.version, policies } as never)] });
    if (path === '/members') return items(MEMBERS);
    if (path === '/parts') return items([makePart({ id: 'part-1', number: 'P-1001', name: '플레이트' })]);
    if (path === '/parts/part-1/revisions') return items([makeRevision({ state: 'RELEASED' })]);
    if (path === '/ecos') return items(state.ecos);
    if (path === '/ecrs') return items([makeEcr('ecr-1'), makeEcr('ecr-2')]);
    if (path === '/ecns') return items([makeEcn('ecn-1')]);
    if (path.startsWith('/ecos/') && path.split('/').length === 3) return one(state.ecos.find((eco) => path.endsWith(eco.id)));
    if (path.startsWith('/ecrs/')) return one(makeEcr(path.slice(6)));
    if (path.startsWith('/ecns/') && path.split('/').length === 3) return one(makeEcn(path.slice(6)));
    return undefined;
  });
  return { state, gets, writes };
}

const PAGES = [
  { name: 'ECO', Page: PdmEcoPage, path: 'eco', id: 'eco-1', list: '등록된 ECO가 없습니다.', failed: 'ECO 목록을 불러오지 못했습니다.' },
  { name: 'ECR', Page: PdmEcrPage, path: 'ecr', id: 'ecr-1', list: '등록된 ECR이 없습니다.', failed: 'ECR 목록을 불러오지 못했습니다.' },
  { name: 'ECN', Page: PdmEcnPage, path: 'ecn', id: 'ecn-1', list: '발행된 ECN이 없습니다.', failed: /ECN 목록을 확인할 수 없어/ },
];
type Target = Pick<(typeof PAGES)[number], 'Page' | 'path'>;
const open = ({ Page, path }: Target, query = '', login = 'engineer') =>
  renderWithProviders(<Page />, { entries: [`/pdm/${path}?scope=scope-1${query}`], login });
const ECO = PAGES[0];
const ECR = PAGES[1];
const STALE = /^새로 불러오지 못했습니다/;
const SAVED = /^변경은 저장됐지만/;
const retryIn = (element: HTMLElement) => within(element).findByRole('button', { name: '다시 시도' });
const user = () => userEvent.setup();

describe.each(PAGES)('$name 화면', (target) => {
  const region = (kind: string) => screen.findByRole('region', { name: `${target.name} ${kind}` });

  it('처음 목록을 읽지 못하면 없다고 하지 않고 다시 읽을 수 있다', async () => {
    const { state } = server();
    state.fail = new RegExp(`^/${target.path}s$`);
    open(target);
    const list = await region('목록');
    const retry = await retryIn(list);
    expect(within(list).getByText(target.failed)).toBeInTheDocument();
    expect(screen.queryByText(target.list)).toBeNull();
    state.fail = null;
    await user().click(retry);
    expect(await screen.findByTestId(`pdm-${target.path}-row-${target.id}`)).toBeInTheDocument();
    expect(within(list).queryByText(target.failed)).toBeNull();
    expect(list).toHaveFocus();
  });

  it('나중에 목록을 읽지 못하면 이전 행을 두고 최신이 아닐 수 있다고 알린다', async () => {
    const { state } = server();
    open(target);
    await screen.findByTestId(`pdm-${target.path}-row-${target.id}`);
    state.fail = new RegExp(`^/${target.path}s$`);
    await user().click(screen.getByTestId(target.path === 'ecn' ? 'pdm-ecn-refresh-btn' : `pdm-${target.path}-list-refresh`));
    const list = await region('목록');
    expect(await within(list).findByText(STALE)).toBeInTheDocument();
    expect(screen.getByTestId(`pdm-${target.path}-row-${target.id}`)).toBeInTheDocument();
    state.fail = null;
    await user().click(await retryIn(list));
    await waitFor(() => expect(within(list).queryByText(STALE)).toBeNull());
  });

  it('상세를 처음 읽지 못하면 그 자리에서 다시 읽고, 다시 실패해도 초점을 잃지 않는다', async () => {
    const { state } = server();
    state.fail = new RegExp(`^/${target.path}s/`);
    open(target, `&${target.path}=${target.id}`);
    const detail = await region('상세');
    expect(await within(detail).findByText(`${target.name} 상세를 불러오지 못했습니다.`)).toBeInTheDocument();
    (await retryIn(detail)).focus();
    await user().keyboard('{Enter}');
    await waitFor(() => expect(within(detail).getByRole('button', { name: '다시 시도' })).not.toHaveAttribute('aria-disabled'));
    expect(within(detail).getByRole('button', { name: '다시 시도' })).toHaveFocus();
    state.fail = null;
    await user().keyboard('{Enter}');
    expect(await within(detail).findByText(target.id.toUpperCase())).toBeInTheDocument();
    expect(detail).toHaveFocus();
  });

  it('보던 상세를 다시 읽지 못하면 내용을 두고 상세 위에 알린다', async () => {
    const { state } = server();
    open(target, `&${target.path}=${target.id}`);
    const detail = await region('상세');
    await within(detail).findByText(target.id.toUpperCase());
    state.fail = new RegExp(`^/${target.path}s/`);
    await user().click(screen.getByTestId(target.path === 'ecn' ? 'pdm-ecn-detail-refresh' : `pdm-${target.path}-refresh-btn`));
    expect(await within(detail).findByText(STALE)).toBeInTheDocument();
    expect(within(detail).getByText(target.id.toUpperCase())).toBeInTheDocument();
    expect(screen.queryByText(SAVED)).toBeNull();
    state.fail = null;
    await user().click(await retryIn(detail));
    await waitFor(() => expect(within(detail).queryByText(STALE)).toBeNull());
  });

  it('없는 상세에는 다시 시도를 보이지 않는다', async () => {
    const { state } = server();
    state.fail = new RegExp(`^/${target.path}s/`);
    state.status = 404;
    open(target, `&${target.path}=${target.id}`);
    const detail = await region('상세');
    await within(detail).findByRole('alert');
    expect(within(detail).queryByRole('button', { name: '다시 시도' })).toBeNull();
  });
});

describe('저장한 뒤 다시 읽기만 실패했을 때', () => {
  it.each([ECO, ECR])('$name 초안 저장은 끝났다고 알린다', async (target) => {
    const { state, writes } = server();
    open(target, `&${target.path}=${target.id}`);
    const title = await screen.findByTestId(`pdm-${target.path}-edit-title`);
    await user().type(title, ' 수정');
    state.fail = new RegExp(`^/${target.path}s/`);
    await user().click(screen.getByTestId(`pdm-${target.path}-save-btn`));
    const detail = screen.getByTestId(`pdm-${target.path}-detail`);
    expect(await within(detail).findByText(SAVED)).toHaveAttribute('role', 'alert');
    expect(writes).toHaveLength(1);
    state.fail = null;
    await user().click(await retryIn(detail));
    await waitFor(() => expect(screen.queryByText(SAVED)).toBeNull());
    // 그 뒤의 실패는 이 저장과 관계없다.
    state.fail = new RegExp(`^/${target.path}s/`);
    await user().click(screen.getByTestId(`pdm-${target.path}-refresh-btn`));
    expect(await within(detail).findByText(STALE)).toBeInTheDocument();
    expect(screen.queryByText(SAVED)).toBeNull();
    expect(writes).toHaveLength(1);
  });

  it('ECO 상신은 끝났다고 알린다', async () => {
    const { state } = server();
    open(ECO, '&eco=eco-1');
    await waitFor(() => expect(screen.getByTestId('pdm-eco-submit-btn')).toBeEnabled());
    await user().click(screen.getByTestId('pdm-eco-submit-btn'));
    await user().click(await screen.findByTestId('pdm-eco-approver-u-qa'));
    state.fail = /^\/ecos\//;
    await user().click(screen.getByTestId('pdm-eco-submit-confirm'));
    expect(await screen.findByText(SAVED)).toBeInTheDocument();
    expect(screen.queryByTestId('pdm-eco-submit-modal')).toBeNull();
  });

  it('거절된 소유자 변경 뒤의 실패는 저장됐다고 하지 않는다', async () => {
    const { state } = server((req) => (req.method === 'PUT' ? apiErrorResponse(409, 'STALE_VERSION', '먼저 바뀌었습니다.') : undefined));
    open(ECO, '&eco=eco-1');
    await user().click(await screen.findByTestId('pdm-owner-change-btn'));
    await user().selectOptions(await screen.findByTestId('pdm-owner-change-select'), 'u-pm');
    state.fail = /^\/ecos\//;
    await user().click(screen.getByTestId('pdm-owner-change-submit'));
    expect(await screen.findByText(STALE)).toBeInTheDocument();
    expect(screen.queryByText(SAVED)).toBeNull();
  });
});

describe('고르기와 창', () => {
  it.each([
    { target: ECO, revision: 'pdm-eco-item-to', from: 'pdm-eco-item-from' },
    { target: ECR, revision: 'pdm-ecr-item-revision', from: null },
  ])('$target.name 대상과 개정을 읽지 못하면 없다고 하지 않고 다시 읽는다', async ({ target, revision, from }) => {
    const { state } = server();
    state.fail = /^\/parts/;
    open(target, `&${target.path}=${target.id}`);
    const picker = await screen.findByTestId(`pdm-${target.path}-item-picker`);
    const entity = screen.getByTestId(`pdm-${target.path}-item-entity`);
    await waitFor(() => expect(entity).toHaveTextContent('불러오지 못함'));
    expect(entity).not.toHaveTextContent('대상 없음');
    state.fail = /revisions/;
    await user().click(await retryIn(picker));
    await within(entity).findByRole('option', { name: /P-1001/ });
    await user().selectOptions(entity, 'part-1');
    await waitFor(() => expect(screen.getByTestId(revision)).toHaveTextContent('불러오지 못함'));
    expect(picker).not.toHaveTextContent('발행된 개정 없음');
    if (from) {
      expect(screen.getByTestId(from)).toHaveTextContent('불러오지 못함');
      expect(screen.getByTestId(from)).not.toHaveTextContent('신규');
    }
    state.fail = null;
    await user().click(await retryIn(picker));
    await waitFor(() => expect(screen.getByTestId(revision)).toHaveTextContent('A.1'));
  });

  it.each([ECO, ECR])('$name 상신 창에서 결재자를 읽지 못하면 그 자리에서 다시 읽는다', async (target) => {
    const { state } = server();
    open(target, `&${target.path}=${target.id}`);
    await waitFor(() => expect(screen.getByTestId(`pdm-${target.path}-submit-btn`)).toBeEnabled());
    state.fail = /^\/members$/;
    await user().click(screen.getByTestId(`pdm-${target.path}-submit-btn`));
    const modal = await screen.findByTestId(`pdm-${target.path}-submit-modal`);
    expect(await within(modal).findByText('결재자 목록을 불러오지 못했습니다.')).toBeInTheDocument();
    expect(within(modal).queryByText('지정 가능한 결재자가 없습니다.')).toBeNull();
    state.fail = null;
    await user().click(await retryIn(modal));
    expect(await screen.findByTestId(`pdm-${target.path}-approver-u-qa`)).toBeInTheDocument();
    expect(modal).toContainElement(document.activeElement as HTMLElement);
  });

  it('소유자 변경 창에서 멤버를 읽지 못하면 넘길 사람이 없다고 하지 않는다', async () => {
    const { state } = server();
    state.fail = /^\/members$/;
    open(ECO, '&eco=eco-1');
    await user().click(await screen.findByTestId('pdm-owner-change-btn'));
    const modal = await screen.findByTestId('pdm-owner-change-modal');
    const retry = await retryIn(modal);
    expect(modal).not.toHaveTextContent('넘길 수 있는 멤버 없음');
    state.fail = null;
    await user().click(retry);
    expect(await within(modal).findByRole('option', { name: /박피엠/ })).toBeInTheDocument();
  });

  it('결재자는 세 명까지만 고를 수 있고 한도를 알린다', async () => {
    const { writes } = server((req) =>
      req.pathname === `${BASE}/members`
        ? jsonResponse({ scopeVersion: 5, items: ['a', 'b', 'c', 'd'].map((id) => ({ userId: id, displayName: `결재자 ${id}`, role: 'APPROVER' })) })
        : undefined);
    open(ECO, '&eco=eco-1');
    await waitFor(() => expect(screen.getByTestId('pdm-eco-submit-btn')).toBeEnabled());
    await user().click(screen.getByTestId('pdm-eco-submit-btn'));
    const modal = await screen.findByTestId('pdm-eco-submit-modal');
    expect(modal).toHaveTextContent('최대 3명');
    for (const id of ['a', 'b', 'c', 'd']) await user().click(await screen.findByTestId(`pdm-eco-approver-${id}`));
    expect(screen.getByTestId('pdm-eco-approver-d')).not.toBeChecked();
    expect(within(modal).getByText('선택된 결재자', { exact: false })).not.toHaveTextContent('결재자 d');
    await user().click(screen.getByTestId('pdm-eco-approver-a'));
    await user().click(screen.getByTestId('pdm-eco-approver-d'));
    expect(screen.getByTestId('pdm-eco-approver-d')).toBeChecked();
    expect(writes).toEqual([]);
  });
});

describe('나중에 읽기를 거절당하면 앞서 받은 내용을 감춘다', () => {
  it.each([ECO, ECR])('$name 대상 고르기', async (target) => {
    const { state } = server();
    open(target, `&${target.path}=${target.id}`);
    const picker = await screen.findByTestId(`pdm-${target.path}-item-picker`);
    const type = screen.getByTestId(`pdm-${target.path}-item-type`);
    const entity = screen.getByTestId(`pdm-${target.path}-item-entity`);
    await within(entity).findByRole('option', { name: /P-1001/ });
    await user().selectOptions(type, 'DOCUMENT');
    state.fail = /^\/parts$/;
    state.status = 403;
    await user().selectOptions(type, 'PART');
    expect(await within(picker).findByTestId('api-error-banner')).toBeInTheDocument();
    expect(within(entity).queryByRole('option', { name: /P-1001/ })).toBeNull();
    expect(entity).not.toHaveTextContent('대상 없음');
    expect(within(picker).queryByText(STALE)).toBeNull();
    expect(screen.getByTestId(`pdm-${target.path}-item-add-btn`)).toBeDisabled();
  });

  it('고르던 대상의 목록을 거절당하면 번호를 모르는 채로 더하지 않는다', async () => {
    let release!: (response: Response) => void;
    let hold = false;
    server((req) => (hold && req.pathname === `${BASE}/parts` ? new Promise<Response>((resolve) => { release = resolve; }) : undefined));
    open(ECO, '&eco=eco-2');
    const entity = await screen.findByTestId('pdm-eco-item-entity');
    await within(entity).findByRole('option', { name: /P-1001/ });
    await user().selectOptions(screen.getByTestId('pdm-eco-item-type'), 'BOM');
    hold = true;
    await user().selectOptions(screen.getByTestId('pdm-eco-item-type'), 'PART');
    await user().selectOptions(entity, 'part-1');
    await waitFor(() => expect(screen.getByTestId('pdm-eco-item-add-btn')).toBeEnabled());
    await act(async () => release(apiErrorResponse(403, 'FORBIDDEN', '권한이 없습니다.')));
    await waitFor(() => expect(screen.getByTestId('pdm-eco-item-add-btn')).toBeDisabled());
  });

  it.each([ECO, ECR])('$name 상신 창의 결재자', async (target) => {
    const { state } = server();
    open(target, `&${target.path}=${target.id}`);
    await waitFor(() => expect(screen.getByTestId(`pdm-${target.path}-submit-btn`)).toBeEnabled());
    await user().click(screen.getByTestId(`pdm-${target.path}-submit-btn`));
    await screen.findByTestId(`pdm-${target.path}-approver-u-qa`);
    await user().keyboard('{Escape}');
    state.fail = /^\/members$/;
    state.status = 403;
    await user().click(screen.getByTestId(`pdm-${target.path}-submit-btn`));
    const modal = await screen.findByTestId(`pdm-${target.path}-submit-modal`);
    expect(await within(modal).findByTestId('api-error-banner')).toBeInTheDocument();
    expect(screen.queryByTestId(`pdm-${target.path}-approver-u-qa`)).toBeNull();
    expect(within(modal).queryByText('지정 가능한 결재자가 없습니다.')).toBeNull();
    expect(within(modal).queryByText(STALE)).toBeNull();
  });

  it.each([ECO, ECR])('$name 상신 창에서 고른 뒤 결재자를 거절당하면 다시 읽을 때까지 보내지 않는다', async (target) => {
    const { state, writes } = server();
    open(target, `&${target.path}=${target.id}`);
    const openModal = async () => {
      await waitFor(() => expect(screen.getByTestId(`pdm-${target.path}-submit-btn`)).toBeEnabled());
      await user().click(screen.getByTestId(`pdm-${target.path}-submit-btn`));
      return screen.findByTestId(`pdm-${target.path}-approver-u-qa`);
    };
    const confirm = () => screen.getByTestId(`pdm-${target.path}-submit-confirm`);
    await openModal();
    await user().keyboard('{Escape}');

    // 일시적인 실패에는 앞서 받은 결재자를 고르고 보낼 수 있다.
    state.fail = /^\/members$/;
    await user().click(await openModal());
    const retry = await retryIn(screen.getByTestId(`pdm-${target.path}-submit-modal`));
    expect(confirm()).toBeEnabled();

    state.status = 403;
    await user().click(retry);
    await waitFor(() => expect(screen.queryByTestId(`pdm-${target.path}-approver-u-qa`)).toBeNull());
    confirm().focus();
    await user().keyboard('{Enter}');
    expect(writes).toEqual([]);
    await user().click(confirm());
    expect(writes).toEqual([]);
    expect(confirm()).toBeDisabled();
    expect(screen.getByText(/^선택된 결재자: /)).toBeInTheDocument();

    state.fail = null;
    await user().click(screen.getByRole('button', { name: '취소' }));
    await user().click(await openModal());
    await user().click(confirm());
    await waitFor(() => expect(writes).toEqual([`/${target.path}s/${target.id}/submit`]));
  });

  it('소유자 변경 창의 멤버. 그 뒤의 일시적인 실패에도 되살리지 않고, 읽으면 다시 보인다', async () => {
    const { state } = server();
    open(ECO, '&eco=eco-1');
    const reopen = async () => {
      await user().keyboard('{Escape}');
      await user().click(await screen.findByTestId('pdm-owner-change-btn'));
      return within(await screen.findByTestId('pdm-owner-change-modal'));
    };
    await (await reopen()).findByRole('option', { name: /박피엠/ });
    state.fail = /^\/members$/;
    for (const status of [403, 503]) {
      state.status = status;
      const modal = await reopen();
      expect(await modal.findByTestId('api-error-banner')).toBeInTheDocument();
      expect(modal.queryByRole('option', { name: /박피엠/ })).toBeNull();
      expect(modal.queryByText(STALE)).toBeNull();
      expect(modal.queryByText('넘길 수 있는 멤버 없음')).toBeNull();
    }
    state.fail = null;
    expect(await (await reopen()).findByRole('option', { name: /박피엠/ })).toBeInTheDocument();
  });
});

describe('다른 대상을 연 뒤 도착한 저장', () => {
  function held(path: RegExp) {
    let release!: (response: Response) => void;
    const answer = new Promise<Response>((resolve) => { release = resolve; });
    return {
      intercept: (req: MockRequest) => (req.method !== 'GET' && path.test(req.pathname) ? answer : undefined),
      release: () => act(async () => release(jsonResponse({ scopeId: 'scope-1', scopeVersion: 6, result: {} }))),
    };
  }

  it.each([ECO, ECR])('$name 소유자 변경이 늦게 저장되면 지금 화면을 다시 읽는다', async (target) => {
    const write = held(/\/owners\//);
    const { state, gets } = server(write.intercept);
    open(target, `&${target.path}=${target.id}`);
    await user().click(await screen.findByTestId('pdm-owner-change-btn'));
    await user().selectOptions(await screen.findByTestId('pdm-owner-change-select'), 'u-pm');
    await user().click(screen.getByTestId('pdm-owner-change-submit'));
    await user().keyboard('{Escape}');
    await user().click(screen.getByTestId(`pdm-${target.path}-row-${target.path}-2`));
    await within(screen.getByTestId(`pdm-${target.path}-detail`)).findByText(`${target.name}-2`);
    gets.length = 0;
    state.version = 6;
    await write.release();
    await waitFor(() => expect(gets).toContain(`/${target.path}s`));
    expect(gets).toContain(`/${target.path}s/${target.path}-2`);
    expect(gets).not.toContain(`/${target.path}s/${target.path}-1`);
  });

  it('ECO 취소가 늦게 저장되면 지금 화면을 다시 읽는다', async () => {
    const write = held(/\/cancel$/);
    const { state, gets } = server(write.intercept, { ecoCancellation: true });
    state.ecos = state.ecos.map((eco) => ({ ...eco, items: [] }));
    open(ECO, '&eco=eco-1');
    await user().click(await screen.findByTestId('pdm-eco-cancel-btn'));
    await user().type(screen.getByTestId('pdm-eco-cancel-reason'), '잘못 만듦');
    await user().type(screen.getByTestId('pdm-eco-cancel-confirm'), 'ECO-1');
    await user().click(screen.getByTestId('pdm-eco-cancel-submit'));
    // 창은 답을 기다리는 동안 닫히지 않는다. 브라우저의 뒤로 가기처럼 주소만 바뀐 경우를 목록의 행으로 대신한다.
    await act(async () => screen.getByTestId('pdm-eco-row-eco-2').click());
    await within(screen.getByTestId('pdm-eco-detail')).findByText('ECO-2');
    gets.length = 0;
    await write.release();
    await waitFor(() => expect(gets).toContain('/ecos'));
    expect(gets).toContain('/ecos/eco-2');
  });
});
