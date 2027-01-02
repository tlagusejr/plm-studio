import { describe, expect, it } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PdmEcrPage } from '../../src/features/pdm/change/PdmEcrPage';
import { apiErrorResponse, installMockFetch, jsonResponse, makeScope, renderWithProviders } from './testUtils';

/** 범위 머리글과 멤버·감사 창의 읽기 실패. 저장은 됐는데 다시 읽지 못한 경우를 저장 실패처럼 보이지 않게 한다. */

const BASE = '/api/v1/pdm/scopes/scope-1';
const SAVED = /^변경은 저장됐지만/;

function server() {
  const state = {
    version: 5,
    fail: null as RegExp | null,
    status: 503,
    audit: [] as unknown[],
    members: [
      { userId: 'u-pm', displayName: '박피엠', role: 'MANAGER' },
      { userId: 'u-director', displayName: '정임원', role: 'MANAGER' },
      { userId: 'u-engineer', displayName: '김설계', role: 'EDITOR' },
      { userId: 'u-qa', displayName: '이품질', role: 'VIEWER' },
    ],
  };
  const writes: string[] = [];
  const gets: string[] = [];
  let hold: Promise<void> | null = null;
  installMockFetch(async (req) => {
    const path = req.pathname.replace(BASE, '');
    const { version } = state;
    if (req.method === 'GET') {
      gets.push(path);
      if (state.fail?.test(path)) return apiErrorResponse(state.status, 'INTERNAL_ERROR', '서버가 잠시 응답하지 않습니다.');
      if (path === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ scopeVersion: version })] });
      if (path === '/members') return jsonResponse({ scopeVersion: version, items: state.members });
      if (path === '/audit') return jsonResponse({ scopeVersion: version, items: state.audit });
      return jsonResponse({ scopeVersion: version, items: [] });
    }
    writes.push(`${req.method} ${path}`);
    await hold;
    state.version += 1;
    const userId = path.split('/').at(-1);
    if (path.startsWith('/owners')) return jsonResponse({ scopeVersion: state.version, result: {} });
    state.members = req.method === 'DELETE'
      ? state.members.filter((m) => m.userId !== userId)
      : state.members.map((m) => (m.userId === userId ? { ...m, role: req.body.role } : m));
    return jsonResponse({ scopeVersion: state.version, result: { userId } });
  });
  return { state, writes, gets, holdWrites: (until: Promise<void>) => { hold = until; } };
}

const render = () => renderWithProviders(<main><PdmEcrPage /></main>, { entries: ['/pdm/ecr?scope=scope-1'], login: 'pm' });
async function openMembers() {
  render();
  const user = userEvent.setup();
  await user.click(await screen.findByTestId('pdm-open-manage-scope-btn'));
  await waitFor(() => expect(screen.getByTestId('pdm-member-role-u-qa')).toBeEnabled());
  return { user, modal: screen.getByTestId('pdm-scope-manage-modal') };
}

describe('저장한 멤버 변경 뒤 목록을 읽지 못하면', () => {
  it('바꾼 역할을 옛 역할로 되돌려 보이지 않고, 저장됐다고 알린 뒤 다시 읽는다', async () => {
    const { state, writes } = server();
    const { user, modal } = await openMembers();
    state.fail = /^\/members$/;
    await user.selectOptions(screen.getByTestId('pdm-member-role-u-engineer'), 'APPROVER');
    expect(await within(modal).findByText(SAVED)).toHaveAttribute('role', 'alert');
    const role = screen.getByTestId('pdm-member-role-u-engineer');
    expect(role).toHaveValue('APPROVER');
    expect(role).toBeDisabled();
    await waitFor(() => expect(screen.getByTestId('pdm-member-reload-btn')).toHaveFocus());

    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByTestId('pdm-member-reload-btn')).toHaveFocus());
    expect(within(modal).getByText(SAVED)).toBeInTheDocument();
    expect(screen.getByTestId('pdm-member-role-u-engineer')).toHaveValue('APPROVER');

    state.fail = null;
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByTestId('pdm-member-role-u-engineer')).toBeEnabled());
    expect(screen.getByTestId('pdm-member-role-u-engineer')).toHaveValue('APPROVER');
    expect(within(modal).queryByText(SAVED)).toBeNull();
    expect(modal).toContainElement(document.activeElement as HTMLElement);
    expect(writes).toEqual(['PUT /members/u-engineer']);
  });

  it('해제한 멤버를 다시 보이지 않는다', async () => {
    const { state } = server();
    const { user, modal } = await openMembers();
    state.fail = /^\/members$/;
    await user.click(screen.getByTestId('pdm-member-remove-u-qa'));
    expect(await within(modal).findByText(SAVED)).toBeInTheDocument();
    expect(within(screen.getByTestId('pdm-member-list')).queryByText('이품질')).toBeNull();
    expect(within(screen.getByTestId('pdm-member-list')).getByText('김설계')).toBeInTheDocument();
  });

  it('저장하지 않은 조회 실패에는 저장됐다고 하지 않고 이전 목록이 최신이 아닐 수 있다고 알린다', async () => {
    const { state } = server();
    const { user, modal } = await openMembers();
    await user.keyboard('{Escape}');
    state.fail = /^\/members$/;
    await user.click(screen.getByTestId('pdm-open-manage-scope-btn'));
    const reopened = await screen.findByTestId('pdm-scope-manage-modal');
    await within(reopened).findByTestId('pdm-member-reload-btn');
    expect(within(reopened).queryByText(SAVED)).toBeNull();
    expect(modal).not.toBeInTheDocument();
  });
});

describe('나중에 읽기를 거절당하면 앞서 받은 내용을 감춘다', () => {
  const STALE = /최신이 아닐 수 있습니다/;

  it('멤버 목록', async () => {
    const { state } = server();
    const { user } = await openMembers();
    await user.keyboard('{Escape}');
    Object.assign(state, { fail: /^\/members$/, status: 403 });
    await user.click(screen.getByTestId('pdm-open-manage-scope-btn'));
    const modal = await screen.findByTestId('pdm-scope-manage-modal');
    await within(modal).findByTestId('pdm-member-reload-btn');
    expect(within(modal).queryByTestId('pdm-member-list')).toBeNull();
    expect(within(modal).queryByText('등록된 멤버가 없습니다.')).toBeNull();
    expect(within(modal).queryByText(STALE)).toBeNull();
  });

  it('감사 기록', async () => {
    const { state } = server();
    state.audit = [{
      id: 'a-1', action: 'MEMBER_PUT', actorId: 'u-pm', beforeState: null, afterState: null, occurredAt: '2026-12-23T00:00:00Z',
      subjectRef: { module: 'PDM', entityType: 'SCOPE', entityId: 'scope-1', revisionId: null },
    }];
    const { user, modal } = await openMembers();
    await user.click(screen.getByTestId('pdm-scope-tab-audit'));
    expect(await within(modal).findByTestId('pdm-audit-list')).toHaveTextContent('MEMBER_PUT');
    await user.click(screen.getByTestId('pdm-scope-tab-members'));
    Object.assign(state, { fail: /^\/audit$/, status: 403 });
    await user.click(screen.getByTestId('pdm-scope-tab-audit'));
    expect(await within(modal).findByTestId('api-error-banner')).toBeInTheDocument();
    expect(within(modal).queryByTestId('pdm-audit-list')).toBeNull();
    expect(within(modal).queryByText('감사 기록이 없습니다.')).toBeNull();
    expect(within(modal).queryByText(STALE)).toBeNull();
  });

  it('멤버를 해제한 뒤 거절당하면 해제는 저장됐다고 알린다', async () => {
    const { state } = server();
    const { user, modal } = await openMembers();
    Object.assign(state, { fail: /^\/members$/, status: 403 });
    await user.click(screen.getByTestId('pdm-member-remove-u-qa'));
    expect(await within(modal).findByText(SAVED)).toHaveAttribute('role', 'alert');
    expect(within(modal).queryByTestId('pdm-member-list')).toBeNull();
    expect(within(modal).queryByText(STALE)).toBeNull();
    await waitFor(() => expect(screen.getByTestId('pdm-member-reload-btn')).toHaveFocus());
  });
});

it('누르고 있는 Enter로 멤버 조회를 되풀이하지 않는다', async () => {
  const { state, gets } = server();
  state.fail = /^\/members$/;
  render();
  const user = userEvent.setup();
  await user.click(await screen.findByTestId('pdm-open-manage-scope-btn'));
  (await screen.findByTestId('pdm-member-reload-btn')).focus();
  gets.length = 0;
  await user.keyboard('{Enter}');
  await waitFor(() => expect(screen.getByTestId('pdm-member-reload-btn')).toHaveFocus());
  // 막지 않으면 브라우저는 누르고 있는 동안 단추를 다시 누른다.
  const button = screen.getByTestId('pdm-member-reload-btn');
  if (fireEvent.keyDown(button, { key: 'Enter', repeat: true })) fireEvent.click(button);
  await act(async () => {});
  expect(gets.filter((path) => path === '/members')).toHaveLength(1);
});

describe('읽지 못한 것을 없다고 하지 않는다', () => {
  it('멤버를 처음 읽지 못했을 때', async () => {
    const { state } = server();
    state.fail = /^\/members$/;
    render();
    await userEvent.click(await screen.findByTestId('pdm-open-manage-scope-btn'));
    const modal = await screen.findByTestId('pdm-scope-manage-modal');
    await within(modal).findByTestId('pdm-member-reload-btn');
    expect(within(modal).getByText('멤버 목록을 불러오지 못했습니다.')).toBeInTheDocument();
    expect(within(modal).queryByText('등록된 멤버가 없습니다.')).toBeNull();
  });

  it('감사 기록을 읽지 못했을 때 그 자리에서 다시 읽는다', async () => {
    const { state } = server();
    const { user, modal } = await openMembers();
    state.fail = /^\/audit$/;
    await user.click(screen.getByTestId('pdm-scope-tab-audit'));
    expect(await within(modal).findByText('감사 기록을 불러오지 못했습니다.')).toBeInTheDocument();
    expect(within(modal).queryByText('감사 기록이 없습니다.')).toBeNull();
    state.fail = null;
    await user.click(within(modal).getByRole('button', { name: '다시 시도' }));
    expect(await within(modal).findByText('감사 기록이 없습니다.')).toBeInTheDocument();
    expect(modal).toContainElement(document.activeElement as HTMLElement);
  });

  it('범위 목록을 처음 읽지 못했을 때', async () => {
    const { state } = server();
    state.fail = /scopes$/;
    render();
    const header = await screen.findByTestId('pdm-scope-header');
    const retry = await within(header).findByRole('button', { name: '다시 시도' });
    expect(screen.getByTestId('pdm-scope-select')).toHaveTextContent('범위를 불러오지 못함');
    expect(screen.getByTestId('pdm-scope-select')).not.toHaveTextContent('접근 가능한 범위 없음');
    expect(screen.getAllByRole('button', { name: '다시 시도' })).toHaveLength(1);
    state.fail = null;
    await userEvent.click(retry);
    expect(await screen.findByText('등록된 ECR이 없습니다.')).toBeInTheDocument();
    expect(document.activeElement).not.toBe(document.body);
  });
});

it('창을 닫은 뒤 범위 소유자 변경이 저장되면 범위를 다시 읽는다', async () => {
  const { gets, holdWrites, writes } = server();
  let release!: () => void;
  holdWrites(new Promise<void>((resolve) => { release = resolve; }));
  const { user } = await openMembers();
  await user.click(screen.getByTestId('pdm-owner-change-btn'));
  await user.selectOptions(await screen.findByTestId('pdm-owner-change-select'), 'u-director');
  await user.click(screen.getByTestId('pdm-owner-change-submit'));
  await waitFor(() => expect(writes).toHaveLength(1));
  await user.keyboard('{Escape}');
  gets.length = 0;
  await act(async () => release());
  await waitFor(() => expect(gets).toContain('/api/v1/pdm/scopes'));
  expect(await screen.findByText('v6')).toBeInTheDocument();
});
