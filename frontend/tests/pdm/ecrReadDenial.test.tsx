import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import type { Ecr } from '../../src/api/types';
import { PdmEcrPage } from '../../src/features/pdm/change/PdmEcrPage';
import { apiErrorResponse, installMockFetch, jsonResponse, makeScope, renderWithProviders, type MockRequest } from './testUtils';

/** Losing the right to read a scope removes its change requests. A refused write or a temporary failure does not. */

const ROOT = '/api/v1/pdm/scopes';
type Held = { when: (req: MockRequest) => boolean; gate: Promise<void> };

function open(status: Ecr['status'] = 'DRAFT') {
  const state = {
    version: 5,
    scopes: ['scope-1'],
    /** How reads of scope-1 fail, decided when the request arrives. */
    fail: null as null | { status: number; when: (path: string) => boolean },
    hold: null as null | Held,
    refuseWrite: false,
  };
  const reads: string[] = [];
  const writes: string[] = [];
  const ecr = (scope: string, index: number): Ecr => ({
    id: `ecr-${index}`, number: `${scope}-ECR-${index}`, title: `${scope} 요청 ${index}`, reason: '비공개 사유', ownerId: 'u-pm', status,
    draftRevision: 1, items: [], lastApprovalId: null, ecoId: null, ecoNumber: null, ecoStatus: null,
  });
  installMockFetch(async (req) => {
    if (req.pathname === ROOT) return jsonResponse({ items: state.scopes.map((id) => makeScope({ id, name: id, scopeVersion: state.version })) });
    const match = /^\/api\/v1\/pdm\/scopes\/([^/]+)(\/ecrs(?:\/ecr-(\d))?(\/.*)?)$/.exec(req.pathname);
    if (!match) return undefined;
    const [, scope, path, index] = match;
    if (req.method !== 'GET') writes.push(`${req.method} ${scope}${path}`);
    else reads.push(`${scope}${path}`);
    const failed = req.method === 'GET' && scope === 'scope-1' && state.fail?.when(path) ? state.fail.status : null;
    const version = state.version;
    if (state.hold?.when(req)) await state.hold.gate;
    if (failed) return apiErrorResponse(failed, failed === 403 ? 'FORBIDDEN' : failed === 401 ? 'UNAUTHENTICATED' : 'INTERNAL_ERROR', `거절 ${failed}`);
    if (req.method !== 'GET') {
      if (state.refuseWrite) return apiErrorResponse(403, 'FORBIDDEN', '쓰기 거절');
      state.version += 1;
      return jsonResponse({ scopeId: scope, scopeVersion: state.version, result: { ...ecr(scope, Number(index ?? 9)), title: '늦은 저장' } });
    }
    return index
      ? jsonResponse({ scopeVersion: version, item: ecr(scope, Number(index)) })
      : jsonResponse({ scopeVersion: version, items: [ecr(scope, 0), ecr(scope, 1)] });
  });
  renderWithProviders(<PdmEcrPage />, { entries: ['/pdm/ecr?scope=scope-1&ecr=ecr-0'], login: 'pm' });
  const hold = (when: Held['when']) => {
    let release!: () => void;
    state.hold = { when, gate: new Promise((resolve) => { release = resolve; }) };
    return () => act(async () => { state.hold = null; release(); });
  };
  return { state, reads, writes, hold, user: userEvent.setup() };
}

const LIST = '/ecrs';
const OWN = '/ecrs/ecr-0';
const title = () => screen.findByTestId('pdm-ecr-edit-title');
const ready = async () => {
  await screen.findByTestId('pdm-ecr-row-ecr-0');
  return title();
};
const gone = async () => {
  await waitFor(() => expect(screen.queryByTestId('pdm-ecr-detail')).toBeNull());
  for (const id of ['pdm-ecr-edit-title', 'pdm-ecr-save-btn', 'pdm-ecr-submit-btn', 'pdm-ecr-create-eco-btn', 'pdm-ecr-list',
    'pdm-ecr-row-ecr-0', 'pdm-open-create-ecr-btn', 'pdm-create-ecr-modal', 'pdm-ecr-eco-modal']) {
    expect(screen.queryByTestId(id)).toBeNull();
  }
  expect(document.body).not.toHaveTextContent(/요청 0|비공개 사유|늦은 저장/);
  expect(screen.queryByText('등록된 ECR이 없습니다.')).toBeNull();
  expect(screen.getByRole('alert')).toHaveTextContent(/거절 40[13]/);
};

it.each([
  ['list', 403, 'pdm-ecr-list-refresh', LIST], ['list', 401, 'pdm-ecr-list-refresh', LIST],
  ['detail', 403, 'pdm-ecr-refresh-btn', OWN], ['detail', 401, 'pdm-ecr-refresh-btn', OWN],
] as const)('clears the change request when its %s read is denied with %d and reopens it only from a new read', async (_read, status, button, denied) => {
  const { state, reads, writes, user } = open();
  await user.type(await ready(), ' 초안');
  state.fail = { status, when: (path) => path === denied };
  await user.click(screen.getByTestId(button));
  await gone();
  expect(screen.queryByDisplayValue(/초안/)).toBeNull();
  expect(screen.getByTestId('pdm-scope-select')).toHaveValue('scope-1');

  state.fail = null;
  reads.length = 0;
  await user.click(screen.getByTestId('pdm-scope-refresh-btn'));
  expect(await ready()).toHaveValue('scope-1 요청 0');
  expect([...reads].sort()).toEqual(['scope-1/ecrs', 'scope-1/ecrs/ecr-0']);
  expect(writes).toEqual([]);
});

it('shows the refusal instead of an empty list when the first read is denied', async () => {
  const { state, writes } = open();
  state.fail = { status: 403, when: () => true };
  await screen.findAllByText('거절 403');
  await gone();
  expect(writes).toEqual([]);
});

it.each([
  ['the create form', 'DRAFT', 'pdm-open-create-ecr-btn', 'pdm-create-ecr-modal'],
  ['the ECO form', 'APPROVED', 'pdm-ecr-create-eco-btn', 'pdm-ecr-eco-modal'],
] as const)('closes %s with the denied request', async (_name, status, opener, modal) => {
  const { state, writes, user } = open(status);
  await screen.findByTestId(opener);
  await waitFor(() => expect(screen.getByTestId(opener)).toBeEnabled());
  await user.click(screen.getByTestId(opener));
  expect(await screen.findByTestId(modal)).toBeInTheDocument();
  state.fail = { status: 403, when: (path) => path === LIST };
  await user.click(screen.getByTestId('pdm-ecr-list-refresh'));
  await gone();
  expect(screen.queryByTestId(modal)).toBeNull();
  expect(writes).toEqual([]);
});

it('ignores a read and a save that answer after the denial', async () => {
  const { state, writes, hold, user } = open();
  await user.type(await ready(), ' 초안');
  const release = hold((req) => req.method === 'PUT' || req.pathname.endsWith(OWN));
  await user.click(screen.getByTestId('pdm-ecr-save-btn'));
  await waitFor(() => expect(writes).toEqual(['PUT scope-1/ecrs/ecr-0']));
  await user.click(screen.getByTestId('pdm-ecr-refresh-btn'));
  state.fail = { status: 403, when: (path) => path === LIST };
  await user.click(screen.getByTestId('pdm-ecr-list-refresh'));
  await gone();
  await release();
  await gone();
  expect(writes).toEqual(['PUT scope-1/ecrs/ecr-0']);
});

it('ignores a denial that a newer read of the same request replaced', async () => {
  const { state, writes, hold, user } = open();
  await user.type(await ready(), ' 초안');
  state.fail = { status: 403, when: (path) => path === OWN };
  const release = hold((req) => req.pathname.endsWith(OWN));
  await user.click(screen.getByTestId('pdm-ecr-refresh-btn'));
  state.fail = null;
  state.hold = null;
  await user.click(screen.getByTestId('pdm-ecr-refresh-btn'));
  await release();
  expect(screen.getByTestId('pdm-ecr-edit-title')).toHaveValue('scope-1 요청 0 초안');
  expect(screen.getByTestId('pdm-ecr-row-ecr-0')).toBeInTheDocument();
  expect(screen.queryByText('거절 403')).toBeNull();
  expect(writes).toEqual([]);
});

it('does not let a late denial of the previous scope close the current one', async () => {
  const { state, writes, hold, user } = open();
  state.scopes = ['scope-1', 'scope-2'];
  await ready();
  await user.click(screen.getByTestId('pdm-scope-refresh-btn'));
  await screen.findByRole('option', { name: /scope-2/ });
  state.fail = { status: 403, when: () => true };
  const release = hold((req) => req.pathname.includes('/scope-1/'));
  await user.click(screen.getByTestId('pdm-ecr-list-refresh'));
  await user.selectOptions(screen.getByTestId('pdm-scope-select'), 'scope-2');
  await user.click(await screen.findByTestId('pdm-ecr-row-ecr-1'));
  expect(await title()).toHaveValue('scope-2 요청 1');
  await release();
  expect(screen.getByTestId('pdm-ecr-edit-title')).toHaveValue('scope-2 요청 1');
  expect(screen.getByTestId('pdm-ecr-row-ecr-1')).toBeInTheDocument();
  expect(screen.queryByText('거절 403')).toBeNull();
  expect(writes).toEqual([]);
});

it('opens the remaining scope without sending it the old selection', async () => {
  const { state, reads, writes, user } = open();
  await ready();
  state.scopes = ['scope-2'];
  state.fail = { status: 403, when: () => true };
  await user.click(screen.getByTestId('pdm-ecr-list-refresh'));
  await waitFor(() => expect(screen.getByTestId('pdm-ecr-row-ecr-0')).toHaveTextContent('scope-2 요청 0'));
  expect(screen.queryByTestId('pdm-ecr-detail')).toBeNull();
  expect(reads.filter((path) => path.startsWith('scope-2'))).toEqual(['scope-2/ecrs']);
  // The remaining scope is fully usable: a new selection there is kept.
  await user.click(screen.getByTestId('pdm-ecr-row-ecr-1'));
  expect(await title()).toHaveValue('scope-2 요청 1');
  expect(writes).toEqual([]);
});

it.each([
  ['list', 'pdm-ecr-list-refresh', LIST], ['detail', 'pdm-ecr-refresh-btn', OWN],
] as const)('keeps authorized work and its draft through a temporary %s failure', async (_read, button, path) => {
  const { state, writes, user } = open();
  await user.type(await ready(), ' 초안');
  state.fail = { status: 500, when: (read) => read === path };
  await user.click(screen.getByTestId(button));
  await screen.findByText('거절 500');
  expect(screen.getByTestId('pdm-ecr-edit-title')).toHaveValue('scope-1 요청 0 초안');
  state.fail = null;
  await user.click(screen.getByTestId(button));
  await waitFor(() => expect(screen.queryByText('거절 500')).toBeNull());
  expect(screen.getByTestId('pdm-ecr-edit-title')).toHaveValue('scope-1 요청 0 초안');
  expect(screen.getByTestId('pdm-ecr-row-ecr-0')).toBeInTheDocument();
  expect(writes).toEqual([]);
});

it('keeps readable work and its draft when only the save is refused', async () => {
  const { state, writes, user } = open();
  await user.type(await ready(), ' 초안');
  state.refuseWrite = true;
  await user.click(screen.getByTestId('pdm-ecr-save-btn'));
  await screen.findByText('쓰기 거절');
  expect(screen.getByTestId('pdm-ecr-edit-title')).toHaveValue('scope-1 요청 0 초안');
  expect(screen.getByTestId('pdm-ecr-row-ecr-0')).toBeInTheDocument();
  expect(writes).toEqual(['PUT scope-1/ecrs/ecr-0']);
});
