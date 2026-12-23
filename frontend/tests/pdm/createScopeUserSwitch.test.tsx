import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { AppRoutes } from '../../src/App';
import { apiErrorResponse, installMockFetch, jsonResponse, makeScope, renderWithProviders } from './testUtils';

const OLD_TRACE = 'trace-engineer-private';

/** 실제 AppShell의 사용자 선택기와 품목 화면 헤더·모달을 그대로 쓴다. */
async function openAsEngineer() {
  const posts: Array<{ login: string | null; body: { code: string; name: string } }> = [];
  installMockFetch((req) => {
    if (req.pathname === '/api/v1/pdm/scopes' && req.method === 'POST') {
      posts.push({ login: req.demoUser, body: req.body });
      if (!/^[A-Z0-9][A-Z0-9-]*$/.test(req.body.code)) {
        return apiErrorResponse(400, 'INVALID_FORMAT', '범위 코드 형식 오류', [], OLD_TRACE);
      }
      return jsonResponse(makeScope({ id: 'scope-new', code: req.body.code, name: req.body.name, scopeVersion: 0 }), 201);
    }
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope()] });
    if (/\/scopes\/[^/]+\/parts$/.test(req.pathname)) return jsonResponse({ scopeVersion: 5, items: [] });
    return undefined;
  });
  renderWithProviders(<AppRoutes />, { entries: ['/pdm/parts?scope=scope-1'], login: 'engineer' });
  const user = userEvent.setup();
  await screen.findByText('등록된 품목이 없습니다.');
  await user.click(screen.getByTestId('pdm-open-create-scope-btn'));
  return { user, posts, modal: await screen.findByTestId('pdm-create-scope-modal') };
}

async function cancelSwitchAndReopen(user: UserEvent, modal: HTMLElement) {
  await user.click(within(modal).getByRole('button', { name: '취소' }));
  await waitFor(() => expect(screen.queryByTestId('pdm-create-scope-modal')).not.toBeInTheDocument());
  const header = screen.getByTestId('pdm-scope-header');
  await user.selectOptions(screen.getByTestId('demo-user-select'), 'qa');
  await screen.findByText('등록된 품목이 없습니다.');
  await waitFor(() => expect(screen.getByTestId('demo-user-select')).toHaveValue('qa'));
  // 헤더가 다시 마운트되어 우연히 비워진 것이 아님을 확인한다.
  expect(screen.getByTestId('pdm-scope-header')).toBe(header);
  await user.click(screen.getByTestId('pdm-open-create-scope-btn'));
  return screen.findByTestId('pdm-create-scope-modal');
}

/** 새 사용자의 창이 비어 있고, 그대로 제출해도 이전 초안이 나가지 않으며, 새 입력은 정상 저장되는지 본다. */
async function expectFreshModal(
  user: UserEvent,
  modal: HTMLElement,
  posts: Array<{ login: string | null; body: { code: string; name: string } }>,
) {
  const code = within(modal).getByTestId('pdm-scope-code-input') as HTMLInputElement;
  const name = within(modal).getByTestId('pdm-scope-name-input') as HTMLInputElement;
  const opened = {
    code: code.value,
    name: name.value,
    alerts: within(modal).queryAllByRole('alert').map((el) => el.textContent),
    oldTrace: (modal.textContent ?? '').includes(OLD_TRACE),
  };
  await user.click(within(modal).getByTestId('pdm-create-scope-submit'));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  expect({ ...opened, postsByQa: posts.filter((p) => p.login === 'qa') }).toEqual({
    code: '',
    name: '',
    alerts: [],
    oldTrace: false,
    postsByQa: [],
  });

  await user.type(code, 'QA-001');
  await user.type(name, '품질 범위');
  await user.click(within(modal).getByTestId('pdm-create-scope-submit'));
  await waitFor(() => expect(screen.queryByTestId('pdm-create-scope-modal')).not.toBeInTheDocument());
  expect(posts.filter((p) => p.login === 'qa')).toEqual([{ login: 'qa', body: { code: 'QA-001', name: '품질 범위' } }]);
}

describe('C-4 새 범위 창의 사용자 전환 격리', () => {
  it('정상 입력을 제출하지 않고 취소한 뒤 사용자를 바꾸면 새 사용자 창은 비어 있다', async () => {
    const { user, posts, modal } = await openAsEngineer();
    await user.type(within(modal).getByTestId('pdm-scope-code-input'), 'PRIVATE-A');
    await user.type(within(modal).getByTestId('pdm-scope-name-input'), '비공개테스트');
    const reopened = await cancelSwitchAndReopen(user, modal);
    expect(posts.filter((p) => p.login === 'engineer')).toEqual([]);
    await expectFreshModal(user, reopened, posts);
  });

  it('서버 400 INVALID_FORMAT 뒤 취소하고 사용자를 바꾸면 이전 입력·오류·traceId가 남지 않는다', async () => {
    const { user, posts, modal } = await openAsEngineer();
    await user.type(within(modal).getByTestId('pdm-scope-code-input'), 'PRIVATE A');
    await user.type(within(modal).getByTestId('pdm-scope-name-input'), '비공개테스트');
    await user.click(within(modal).getByTestId('pdm-create-scope-submit'));
    await waitFor(() => expect(modal).toHaveTextContent(OLD_TRACE));
    expect(modal).toHaveTextContent('INVALID_FORMAT');
    const reopened = await cancelSwitchAndReopen(user, modal);
    expect(posts.filter((p) => p.login === 'engineer')).toHaveLength(1);
    await expectFreshModal(user, reopened, posts);
  });

  it('65자 코드의 로컬 길이 오류 뒤 취소하고 사용자를 바꾸면 이전 입력·오류가 남지 않는다', async () => {
    const { user, posts, modal } = await openAsEngineer();
    await user.type(within(modal).getByTestId('pdm-scope-code-input'), 'A'.repeat(65));
    await user.type(within(modal).getByTestId('pdm-scope-name-input'), '비공개테스트{Enter}');
    expect(await within(modal).findByRole('alert')).toHaveTextContent('64');
    const reopened = await cancelSwitchAndReopen(user, modal);
    expect(posts.filter((p) => p.login === 'engineer')).toEqual([]);
    await expectFreshModal(user, reopened, posts);
  });
});
