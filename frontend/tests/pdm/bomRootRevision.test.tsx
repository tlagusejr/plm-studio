import { useState } from 'react';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { useSession } from '../../src/context/SessionContext';
import { BomContainer } from '../../src/features/pdm/bom/BomContainer';
import {
  apiErrorResponse, installMockFetch, jsonResponse, makeBomDetail, makeBomTree, makePart, makeRevision,
  makeScope, renderWithProviders, TestBomView, type MockRequest,
} from './testUtils';

const a1 = makeRevision({ revisionId: 'root-a1', revisionLabel: 'A' });
const a2 = makeRevision({ revisionId: 'root-a2', revisionLabel: 'A', iteration: 2, sequenceNo: 2 });
const b1 = makeRevision({ revisionId: 'root-b1', revisionLabel: 'B', sequenceNo: 3 });
const picker = () => screen.getByRole('combobox', { name: '루트 품목 개정' });
const confirm = () => screen.getByTestId('pdm-bom-revision-confirm');
const note = () => screen.getByTestId('pdm-bom-revision-note');

function Harness() {
  const { switchUser } = useSession();
  const [scopeId, setScopeId] = useState('scope-1');
  return (
    <>
      <button data-testid="change-user" onClick={() => switchUser('engineer')}>사용자 전환</button>
      <button data-testid="change-scope" onClick={() => setScopeId('scope-2')}>범위 전환</button>
      <BomContainer scoped={makeScope({ id: scopeId })} bomId="bom-1" revisionId={null} View={TestBomView}
        onSelectRevision={() => {}} onListChanged={() => {}} onOpenPart={() => {}} />
    </>
  );
}

async function setup(released = false) {
  const current = released ? { ...a2, state: 'RELEASED' as const } : a1;
  const state = {
    version: 5,
    root: current,
    revisions: released ? [b1, current, a1] : [a2, current],
    fail: false,
    gate: null as Promise<void> | null,
  };
  const reads: MockRequest[] = [];
  const posts: MockRequest[] = [];
  installMockFetch(async (req) => {
    const path = req.pathname.replace(/^\/api\/v1\/pdm\/scopes\/scope-[12]/, '');
    const item = (value: unknown) => jsonResponse({ scopeVersion: state.version, item: value });
    const bom = makeBomDetail({
      rootPartRevisionId: state.root.revisionId,
      ownerId: `u-${req.demoUser}`,
      revision: makeRevision({ state: current.state }),
    });
    if (path === '/boms/bom-1') return item(bom);
    if (path === '/boms/bom-1/tree') return item(makeBomTree());
    if (path === '/parts/part-root') return item(makePart({ id: 'part-root', revision: state.root }));
    if (path === '/parts/part-root/revisions') {
      reads.push(req);
      const response = state.fail ? apiErrorResponse(503, 'UNAVAILABLE')
        : jsonResponse({ scopeVersion: state.version, items: state.revisions });
      await state.gate;
      return response;
    }
    if (path === '/boms/bom-1/revisions') {
      if (req.method === 'GET') return jsonResponse({ scopeVersion: state.version, items: [bom.revision] });
      posts.push(req);
      if (req.ifMatch !== `"${state.version}"`) return apiErrorResponse(409, 'STALE_VERSION');
      return jsonResponse({ scopeVersion: ++state.version, result: { ...bom, rootPartRevisionId: req.body.rootPartRevisionId } }, 201);
    }
  });
  renderWithProviders(<Harness />);
  const user = userEvent.setup();
  const open = async () => {
    const button = await screen.findByTestId(released ? 'pdm-bom-new-revision-btn' : 'pdm-bom-new-iteration-btn');
    await user.click(button);
  };
  await waitFor(() => expect(screen.getByTestId('pdm-bom-root-part-link')).toBeInTheDocument());
  expect(reads).toHaveLength(0);
  return { user, state, reads, posts, open };
}

it('새 반복에서 최신과 기존 루트를 구별하고 같은 품목의 A.2를 선택해야만 요청을 바꾼다', async () => {
  const { user, open, reads, posts } = await setup();
  await open();
  await screen.findByText(/기존 A\.1.*최신 A\.2/);
  expect(picker()).toHaveValue(a1.revisionId);
  expect(reads.map((req) => req.pathname)).toEqual(['/api/v1/pdm/scopes/scope-1/parts/part-root/revisions']);
  await user.selectOptions(picker(), a2.revisionId);
  await user.type(note(), '  변경  ');
  await user.click(confirm());
  expect(posts[0].body).toEqual({ change: 'NEW_ITERATION', rootPartRevisionId: a2.revisionId, note: '변경' });
});

it('발행 후 새 개정에서 B.1을 선택하고 취소하면 다음 창의 기본값은 발행된 A.2다', async () => {
  const { user, open, posts } = await setup(true);
  await open();
  await screen.findByText(/기존 A\.2.*최신 B\.1/);
  await user.selectOptions(picker(), b1.revisionId);
  await user.type(note(), '취소할 메모');
  await user.keyboard('{Escape}');
  await open();
  await screen.findByText(/기존 A\.2.*최신 B\.1/);
  expect(picker()).toHaveValue(a2.revisionId);
  expect(note()).toHaveValue('');
  await user.click(confirm());
  expect(posts[0].body).toEqual({ change: 'NEW_REVISION', rootPartRevisionId: a2.revisionId, note: null });
});

it('조회 실패와 빈 목록에서는 기존 루트를 표시하고 재시도로 목록을 복구한다', async () => {
  const { user, state, open, posts } = await setup();
  state.fail = true;
  await open();
  const retry = () => screen.getByRole('button', { name: '개정 목록 다시 조회' });
  await screen.findByText(/기존 A\.1.*불러오지 못했습니다/);
  expect(picker()).toBeDisabled();
  expect(picker()).toHaveValue(a1.revisionId);
  expect(confirm()).toBeEnabled();
  state.fail = false;
  state.revisions = [];
  await user.click(retry());
  await screen.findByText(/기존 A\.1.*비어 있습니다/);
  expect(picker()).toHaveValue(a1.revisionId);
  state.revisions = [a2, a1];
  await user.click(retry());
  await screen.findByText(/기존 A\.1.*최신 A\.2/);
  expect(picker()).toBeEnabled();
  expect(posts).toHaveLength(0);
});

it.each([
  { action: '미조작', reselect: false, expected: a2 },
  { action: '기존 A.1 재선택', reselect: true, expected: a1 },
])('409 후 BOM 루트가 A.2로 바뀌었을 때 $action 상태와 메모를 유지한다', async ({ reselect, expected }) => {
  const { user, state, open, posts } = await setup();
  await open();
  await screen.findByText(/기존 A\.1.*최신 A\.2/);
  if (reselect) {
    await user.selectOptions(picker(), a2.revisionId);
    await user.selectOptions(picker(), a1.revisionId);
  }
  await user.type(note(), '루트 확인');
  state.root = a2;
  state.version++;
  await user.click(confirm());
  await screen.findByText(reselect ? /기존 루트\(최신\) A\.2.*선택한 루트 A\.1/ : /기존 A\.2.*최신 개정입니다/);
  expect(picker()).toHaveValue(expected.revisionId);
  expect(note()).toHaveValue('루트 확인');
  expect(posts).toHaveLength(1);
  expect(posts[0].body.rootPartRevisionId).toBe(a1.revisionId);
  await user.click(confirm());
  expect(posts.map((req) => req.ifMatch)).toEqual(['"5"', '"6"']);
  expect(posts[1].body).toEqual({ change: 'NEW_ITERATION', rootPartRevisionId: expected.revisionId, note: '루트 확인' });
});

it('다시 선택한 기존 A.1이 409 후 목록에서 사라지면 새 기본값 A.2로 저장하지 않는다', async () => {
  const { user, state, open, posts } = await setup();
  await open();
  await screen.findByText(/기존 A\.1.*최신 A\.2/);
  await user.selectOptions(picker(), a2.revisionId);
  await user.selectOptions(picker(), a1.revisionId);
  await user.type(note(), '재확인');
  state.root = a2;
  state.revisions = [a2];
  state.version++;
  await user.click(confirm());
  await screen.findByText(/선택한 A\.1 개정을 확인할 수 없습니다/);
  expect(picker()).toHaveValue(a1.revisionId);
  expect(confirm()).toBeDisabled();
  expect(note()).toHaveValue('재확인');
  expect(posts).toHaveLength(1);
  state.revisions = [a2, a1];
  await user.click(screen.getByRole('button', { name: '개정 목록 다시 조회' }));
  await waitFor(() => expect(confirm()).toBeEnabled());
  expect(picker()).toHaveValue(a1.revisionId);
  await user.click(confirm());
  expect(posts[1].body.rootPartRevisionId).toBe(a1.revisionId);
});

it('다시 선택한 A.1이 서버 기본값과 같아도 조회 실패 시 선택을 재검증한다', async () => {
  const { user, state, open, posts } = await setup();
  await open();
  await screen.findByText(/기존 A\.1.*최신 A\.2/);
  await user.selectOptions(picker(), a2.revisionId);
  await user.selectOptions(picker(), a1.revisionId);
  state.fail = true;
  state.version++;
  await user.click(confirm());
  await screen.findByText(/선택한 A\.1 개정을 확인할 수 없습니다/);
  expect(picker()).toHaveDisplayValue('A.1 · 선택한 개정');
  expect(confirm()).toBeDisabled();
  expect(posts).toHaveLength(1);
  state.fail = false;
  await user.click(screen.getByRole('button', { name: '개정 목록 다시 조회' }));
  await waitFor(() => expect(confirm()).toBeEnabled());
  expect(picker()).toHaveValue(a1.revisionId);
});

it('연속 409 뒤 유효한 B.1과 메모를 보존하고 새 If-Match는 사용자가 다시 눌러야 보낸다', async () => {
  const { user, state, open, posts, reads } = await setup(true);
  await open();
  await screen.findByText(/기존 A\.2.*최신 B\.1/);
  await user.selectOptions(picker(), b1.revisionId);
  await user.type(note(), '유지');
  for (const version of [6, 7]) {
    state.version = version;
    await user.click(confirm());
    await waitFor(() => expect(reads).toHaveLength(version - 4));
    await waitFor(() => expect(confirm()).toBeEnabled());
    expect(posts).toHaveLength(version - 5);
    expect(picker()).toHaveValue(b1.revisionId);
    expect(note()).toHaveValue('유지');
  }
  await user.click(confirm());
  expect(posts.map((req) => req.ifMatch)).toEqual(['"5"', '"6"', '"7"']);
  for (const req of posts) {
    expect(req.body).toEqual({ change: 'NEW_REVISION', rootPartRevisionId: b1.revisionId, note: '유지' });
  }
});

it('409 후 목록을 다시 읽는 동안과 선택이 사라진 뒤에는 다른 개정으로 대신 저장하지 않는다', async () => {
  const { user, state, open, posts } = await setup();
  await open();
  await screen.findByText(/기존 A\.1.*최신 A\.2/);
  await user.selectOptions(picker(), a2.revisionId);
  await user.type(note(), '확인');
  state.version++;
  state.revisions = [a1];
  let resume!: () => void;
  state.gate = new Promise<void>((resolve) => { resume = resolve; });
  await user.click(confirm());
  await screen.findByText(/개정 목록을 불러오는 중/);
  expect(confirm()).toBeDisabled();
  resume();
  await screen.findByText(/선택한 A\.2 개정을 확인할 수 없습니다/);
  expect(picker()).toHaveValue(a2.revisionId);
  expect(confirm()).toBeDisabled();
  expect(note()).toHaveValue('확인');
  fireEvent.submit(confirm().closest('form')!);
  expect(posts).toHaveLength(1);
  await user.selectOptions(picker(), a1.revisionId);
  await user.click(confirm());
  expect(posts[1].body.rootPartRevisionId).toBe(a1.revisionId);
});

it.each(['user', 'scope', 'modal'])('%s 전환 전의 늦은 응답과 메모를 새 창에 섞지 않는다', async (target) => {
  const { user, state, open, reads } = await setup();
  let resume!: () => void;
  state.gate = new Promise<void>((resolve) => { resume = resolve; });
  await open();
  await screen.findByText(/기존 A\.1.*불러오는 중/);
  await user.type(note(), '이전 메모');
  if (target === 'modal') await user.keyboard('{Escape}');
  else fireEvent.click(screen.getByTestId(`change-${target}`));
  await waitFor(() => expect(screen.queryByTestId('pdm-bom-revision-modal')).not.toBeInTheDocument());
  state.gate = null;
  state.revisions = [b1, a1];
  await open();
  await screen.findByText(/기존 A\.1.*최신 B\.1/);
  expect(reads[1].demoUser).toBe(target === 'user' ? 'engineer' : 'pm');
  expect(reads[1].pathname).toContain(target === 'scope' ? '/scope-2/' : '/scope-1/');
  await user.selectOptions(picker(), b1.revisionId);
  await act(async () => { resume(); });
  expect(note()).toHaveValue('');
  expect(picker()).toHaveValue(b1.revisionId);
  expect(within(picker()).queryByRole('option', { name: /A\.2/ })).toBeNull();
});
