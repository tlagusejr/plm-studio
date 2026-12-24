import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { PdmRole } from '../../src/api/types';
import { PdmPartsPage } from '../../src/features/pdm/parts/PdmPartsPage';
import { apiErrorResponse, installMockFetch, jsonResponse, makePart, makeScope, renderWithProviders } from './testUtils';

type Rule = 'MANAGER_ONLY' | 'MANAGER_AND_OWNER';

const BASE = '/api/v1/pdm/scopes/scope-1';
const MEMBERS = [
  { userId: 'u-pm', displayName: '박피엠', role: 'MANAGER' },
  { userId: 'u-engineer', displayName: '김설계', role: 'EDITOR' },
];

interface Options {
  login?: string;
  myRole?: PdmRole | null;
  /** 없으면 규칙 필드가 없는 이전 서버의 응답이다. */
  rule?: Rule;
  url?: string;
}

/** 서버 상태를 흉내 낸다. 테스트는 state를 바꿔 다른 사용자의 변경을 만든다. */
function open({ login = 'pm', myRole = 'MANAGER', rule = 'MANAGER_AND_OWNER', ...rest }: Options = {}) {
  const state = {
    rule: 'rule' in rest ? undefined : (rule as Rule | undefined),
    version: 5,
    failScopes: false,
    scopeLoads: 0,
    puts: [] as unknown[],
    conflict: null as Rule | null,
  };
  const url = rest.url ?? '/pdm/parts?scope=scope-1';
  installMockFetch((req) => {
    const part = makePart({ id: 'part-1', ownerId: 'u-engineer' });
    if (req.pathname === '/api/v1/pdm/scopes') {
      state.scopeLoads += 1;
      if (state.failScopes) return apiErrorResponse(500, 'INTERNAL_ERROR', '범위를 읽지 못했습니다.');
      const scope = makeScope({ id: 'scope-1', myRole, scopeVersion: state.version });
      return jsonResponse({ items: [state.rule ? { ...scope, ownerChangeRule: state.rule } : scope] });
    }
    // 멤버 응답의 버전은 일부러 범위와 다르게 둔다.
    if (req.pathname === `${BASE}/members`) return jsonResponse({ scopeVersion: 9, items: MEMBERS });
    if (req.pathname === `${BASE}/audit`) {
      const items = state.puts.length === 0 ? [] : [{
        id: 'audit-1', actorId: 'u-pm', action: 'PDM_OWNER_CHANGE_RULE_CHANGED',
        subjectRef: { module: 'PDM', entityType: 'SCOPE', entityId: 'scope-1', revisionId: null },
        beforeState: 'MANAGER_AND_OWNER', afterState: 'MANAGER_ONLY', occurredAt: '2026-12-24T00:00:00Z', traceId: null,
      }];
      return jsonResponse({ scopeVersion: state.version, items });
    }
    if (req.pathname === `${BASE}/parts`) return jsonResponse({ scopeVersion: state.version, items: [part] });
    if (req.pathname === `${BASE}/parts/part-1`) return jsonResponse({ scopeVersion: state.version, item: part });
    if (req.pathname === `${BASE}/parts/part-1/revisions`) return jsonResponse({ scopeVersion: state.version, items: [part.revision] });
    if (req.pathname === `${BASE}/owner-change-rule` && req.method === 'PUT') {
      state.puts.push([req.headers.get('If-Match'), req.body]);
      if (state.conflict) {
        state.rule = state.conflict;
        state.version += 1;
        return apiErrorResponse(409, 'STALE_VERSION', '다른 사용자가 먼저 변경했습니다.');
      }
      state.rule = req.body.rule;
      state.version += 1;
      const result = { ...makeScope({ id: 'scope-1', myRole, scopeVersion: state.version }), ownerChangeRule: state.rule };
      return jsonResponse({ scopeId: 'scope-1', scopeVersion: state.version, result });
    }
    return undefined;
  });
  const view = renderWithProviders(<PdmPartsPage />, { entries: [url], login });
  return { state, view };
}

async function openManage(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByTestId('pdm-open-manage-scope-btn'));
  return screen.findByTestId('pdm-scope-manage-modal');
}

const PART_URL = '/pdm/parts?scope=scope-1&part=part-1';

describe('소유자 변경 규칙', () => {
  it('UI-09 관리자만 규칙이면 편집자 소유자에게 버튼이 없고 범위를 새로 읽으면 표시가 바뀐다', async () => {
    const user = userEvent.setup();
    const { state, view } = open({ login: 'engineer', myRole: 'EDITOR', rule: undefined, url: PART_URL });
    const detail = await screen.findByTestId('pdm-part-detail');
    // 규칙 필드가 없으면 기본 규칙이다.
    expect(await within(detail).findByTestId('pdm-owner-change-btn')).toBeEnabled();

    state.rule = 'MANAGER_ONLY';
    await user.click(screen.getByTestId('pdm-scope-refresh-btn'));
    await waitFor(() => expect(screen.queryByTestId('pdm-owner-change-btn')).not.toBeInTheDocument());

    state.rule = 'MANAGER_AND_OWNER';
    await user.click(screen.getByTestId('pdm-scope-refresh-btn'));
    expect(await screen.findByTestId('pdm-owner-change-btn')).toBeEnabled();
    view.unmount();

    open({ rule: 'MANAGER_ONLY', url: PART_URL });
    expect(await screen.findByTestId('pdm-owner-change-btn')).toBeEnabled();
  });

  it('UI-10 MANAGER가 규칙을 저장하면 범위 버전을 If-Match로 보내고 규칙과 감사를 다시 읽는다', async () => {
    const user = userEvent.setup();
    const { state } = open();
    const modal = await openManage(user);
    const select = await within(modal).findByLabelText('소유자 변경 권한');
    const save = within(modal).getByTestId('pdm-owner-change-rule-save');
    await waitFor(() => expect(select).toBeEnabled());
    expect(select).toHaveValue('MANAGER_AND_OWNER');
    expect(select).toHaveAccessibleDescription(/편집자는 자기가 소유한/);
    expect(save).toBeDisabled();

    await user.selectOptions(select, '관리자만');
    // 고르는 것만으로는 저장하지 않는다.
    expect(state.puts).toEqual([]);
    const loads = state.scopeLoads;
    await user.click(save);

    await waitFor(() => expect(state.puts).toEqual([['"5"', { rule: 'MANAGER_ONLY' }]]));
    await waitFor(() => expect(state.scopeLoads).toBeGreaterThan(loads));
    await waitFor(() => expect(select).toBeEnabled());
    expect(select).toHaveValue('MANAGER_ONLY');
    expect(save).toBeDisabled();
    await user.click(within(modal).getByTestId('pdm-scope-tab-audit'));
    expect(await within(modal).findByTestId('pdm-audit-list')).toHaveTextContent('PDM_OWNER_CHANGE_RULE_CHANGED');
  });

  it('UI-11 규칙 저장이 409면 다시 보내지 않고 새 규칙과 안내를 보여 준다', async () => {
    const user = userEvent.setup();
    const { state } = open();
    const modal = await openManage(user);
    const select = await within(modal).findByLabelText('소유자 변경 권한');
    await waitFor(() => expect(select).toBeEnabled());
    await user.selectOptions(select, 'MANAGER_ONLY');
    state.conflict = 'MANAGER_ONLY';
    await user.click(within(modal).getByTestId('pdm-owner-change-rule-save'));

    expect(await within(modal).findByTestId('stale-version-banner')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('pdm-scope-summary')).toHaveTextContent('v6'));
    await waitFor(() => expect(select).toBeEnabled());
    expect(select).toHaveValue('MANAGER_ONLY');
    expect(within(modal).getByTestId('pdm-owner-change-rule-save')).toBeDisabled();
    expect(state.puts).toHaveLength(1);
  });

  it.each([
    ['편집자', 'engineer', 'EDITOR' as const],
    ['멤버가 아닌 ADMIN', 'pm', null],
  ])('MANAGER가 아니면 규칙을 읽기만 한다: %s', async (_name, login, myRole) => {
    const user = userEvent.setup();
    open({ login, myRole, rule: 'MANAGER_ONLY' });
    const modal = await openManage(user);
    const readonly = await within(modal).findByTestId('pdm-owner-change-rule-readonly');
    expect(readonly).toHaveTextContent('소유자 변경 권한: 관리자만');
    expect(readonly).toHaveTextContent('규칙은 MANAGER만 바꿀 수 있습니다.');
    expect(within(modal).queryByTestId('pdm-owner-change-rule')).not.toBeInTheDocument();
    expect(within(modal).queryByTestId('pdm-owner-change-rule-save')).not.toBeInTheDocument();
  });

  it('범위를 다시 읽지 못하면 규칙을 바꾸지 못하고 그 자리에서 다시 조회한다', async () => {
    const user = userEvent.setup();
    const { state } = open();
    await screen.findByTestId('pdm-open-manage-scope-btn');
    state.failScopes = true;
    const modal = await openManage(user);
    const retry = await within(modal).findByRole('button', { name: '범위 다시 조회' });
    expect(within(modal).getByTestId('pdm-owner-change-rule')).toBeDisabled();
    expect(within(modal).getByTestId('pdm-owner-change-rule-save')).toBeDisabled();

    state.failScopes = false;
    await user.click(retry);
    await waitFor(() => expect(within(modal).getByTestId('pdm-owner-change-rule')).toBeEnabled());
  });
});
