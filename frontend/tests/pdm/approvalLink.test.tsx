import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useNavigate } from 'react-router-dom';
import { AppRoutes } from '../../src/App';
import type { Approval, Eco } from '../../src/api/types';
import {
  DEMO_USERS,
  apiErrorResponse,
  installMockFetch,
  jsonResponse,
  makeScope,
  renderWithProviders,
  type MockRequest,
} from './testUtils';

const SCOPE = '/api/v1/pdm/scopes/scope-1';
const MANAGER = 'u-pm';

function approval(id: string, requesterId: string, approvers: string[], overrides: Partial<Approval> = {}): Approval {
  return {
    id,
    projectId: 'scope-1',
    projectVersion: 7,
    subjectRef: { module: 'PDM', entityType: 'ECO', entityId: 'eco-1', revisionId: null },
    subjectTitle: `결재 ${id}`,
    requesterId,
    status: 'PENDING',
    currentSeq: 1,
    submittedAt: '2026-12-23T01:00:00Z',
    steps: approvers.map((approverId, index) => ({
      seq: index + 1,
      approverId,
      status: index === 0 ? 'PENDING' : 'WAITING',
      comment: null,
      decidedAt: null,
    })),
    ...overrides,
  };
}

/** 서버와 같은 규칙으로 답하는 결재함: 목록은 본인 것만, 단건은 상신자·결재자·MANAGER만 본다. */
function setup(approvals: Approval[], eco?: Eco, intercept?: (req: MockRequest) => Response | undefined | Promise<Response | undefined>) {
  installMockFetch(async (req) => {
    const intercepted = await intercept?.(req);
    if (intercepted) return intercepted;
    const user = DEMO_USERS.find((u) => u.login === req.demoUser)!;
    if (req.pathname === '/api/v1/approvals') {
      const mine = (a: Approval) =>
        a.status === 'PENDING' && a.steps.some((s) => s.seq === a.currentSeq && s.approverId === user.id);
      const sent = (a: Approval) => a.requesterId === user.id;
      return jsonResponse({ items: approvals.filter(req.params.get('box') === 'sent' ? sent : mine) });
    }
    const id = /^\/api\/v1\/approvals\/([^/]+)$/.exec(req.pathname)?.[1];
    if (id) {
      const found = approvals.find((a) => a.id === id);
      if (!found) return apiErrorResponse(404, 'NOT_FOUND', '결재 요청을 찾을 수 없습니다.');
      const allowed = user.id === MANAGER || found.requesterId === user.id || found.steps.some((s) => s.approverId === user.id);
      return allowed ? jsonResponse(found) : apiErrorResponse(403, 'FORBIDDEN', '이 결재를 볼 권한이 없습니다.');
    }
    if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ myRole: 'EDITOR', scopeVersion: 7 })] });
    if (req.pathname === `${SCOPE}/ecos`) return jsonResponse({ scopeVersion: 7, items: eco ? [eco] : [] });
    if (req.pathname === `${SCOPE}/ecos/eco-1`) return jsonResponse({ scopeVersion: 7, item: eco });
    return req.method === 'GET' ? jsonResponse({ scopeVersion: 7, items: [] }) : undefined;
  });
}

const LINK = '/approvals?box=sent&id=target';

function BackButton() {
  const navigate = useNavigate();
  return (
    <button type="button" onClick={() => navigate(-1)}>
      뒤로 가기
    </button>
  );
}

const open = (login: string, entry = LINK) => renderWithProviders(<AppRoutes />, { entries: [entry], login });
const detail = () => screen.getByTestId('approval-detail');
const showsApproval = (id: string) =>
  waitFor(() => expect(within(detail()).getByRole('heading', { name: `결재 ${id}` })).toBeInTheDocument());

describe('결재 링크로 연 결재함', () => {
  // 누구에게나 링크와 관계없는 "내 상신" 한 건이 있다. 이 결재가 대신 열리면 안 된다.
  const target = () => approval('target', 'u-engineer', ['u-qa', 'u-director']);
  const decoys = () => DEMO_USERS.filter((u) => u.id !== 'u-engineer').map((u) => approval(`own-${u.login}`, u.id, ['u-engineer']));

  it.each([
    { who: '상신자', login: 'engineer', actions: ['withdraw-approval-btn'] },
    { who: '현재 결재자', login: 'qa', actions: ['approve-approval-btn', 'reject-approval-btn'] },
    { who: '다음 결재자', login: 'director', actions: [] },
    { who: 'MANAGER', login: 'pm', actions: [] },
  ])('LINK-01 $who에게 그 결재를 열고 할 수 있는 동작만 보여 준다', async ({ login, actions }) => {
    setup([...decoys(), target()]);
    open(login);

    await showsApproval('target');
    const buttons = within(detail()).queryAllByRole('button').map((button) => button.getAttribute('data-testid'));
    expect(buttons.sort()).toEqual([...actions].sort());
    if (login !== 'engineer') expect(screen.getByTestId(`approval-item-own-${login}`)).toBeInTheDocument();
  });

  it('LINK-02 관계없는 멤버에게는 볼 권한이 없다고 알리고 다른 결재를 열지 않는다', async () => {
    setup([...decoys(), target()]);
    open('viewer');

    expect(await screen.findByText('이 결재를 볼 권한이 없습니다.')).toBeInTheDocument();
    expect(detail()).toHaveTextContent('상신자, 결재자, 관리자만 볼 수 있습니다.');
    expect(screen.getByTestId('approval-item-own-viewer')).toBeInTheDocument();
    expect(within(detail()).queryByRole('heading', { name: /결재 own/ })).not.toBeInTheDocument();
    expect(screen.queryByTestId('withdraw-approval-btn')).not.toBeInTheDocument();
  });

  it.each([
    { name: '목록이 있을 때', login: 'qa' },
    { name: '목록이 비었을 때', login: 'engineer' },
  ])('LINK-03 없는 결재는 $name도 찾을 수 없다고 알리고 다른 결재를 열지 않는다', async ({ login }) => {
    setup(decoys());
    open(login);

    expect(await screen.findByText('결재 요청을 찾을 수 없습니다.')).toBeInTheDocument();
    expect(within(detail()).queryByRole('heading', { name: /결재 / })).not.toBeInTheDocument();
  });

  it('LINK-04 링크로 연 뒤 다른 결재를 고르고 새로고침하면 고른 결재가 유지된다', async () => {
    setup([...decoys(), target()]);
    open('qa');
    const user = userEvent.setup();
    await showsApproval('target');

    await user.click(screen.getByTestId('approval-item-own-qa'));
    await showsApproval('own-qa');
    await user.click(screen.getByRole('button', { name: '새로고침' }));
    await showsApproval('own-qa');
  });

  it('LINK-05 링크 없이 열면 지금처럼 첫 결재를 고른다', async () => {
    setup([...decoys(), target()]);
    open('qa', '/approvals?box=mine');

    await showsApproval('target');
    expect(screen.getByTestId('approval-item-target')).toBeInTheDocument();
  });

  it('LINK-06 다른 탭의 목록이 오기 전에 뒤로 와도 링크의 결재를 연다', async () => {
    let release = () => {};
    const slowMine = new Promise<void>((resolve) => {
      release = resolve;
    });
    setup([...decoys(), target()], undefined, async (req) => {
      if (req.params.get('box') === 'mine') await slowMine;
      return undefined;
    });
    renderWithProviders(
      <>
        <BackButton />
        <AppRoutes />
      </>,
      { entries: [LINK], login: 'qa' },
    );
    const user = userEvent.setup();
    await showsApproval('target');

    await user.click(screen.getByTestId('approvals-tab-mine'));
    await user.click(screen.getByRole('button', { name: '뒤로 가기' }));
    await screen.findByTestId('approval-item-own-qa');
    await showsApproval('target');
    release();
    await new Promise((resolve) => setTimeout(resolve, 30));
    await showsApproval('target');
  });

  it('LINK-07 오류 안내를 닫아도 불러오는 중으로 바뀌지 않는다', async () => {
    setup([...decoys(), target()]);
    open('viewer');
    const user = userEvent.setup();
    await screen.findByText('이 결재를 볼 권한이 없습니다.');

    await user.click(within(detail()).getByRole('button', { name: '오류 닫기' }));

    expect(screen.queryByText('이 결재를 볼 권한이 없습니다.')).not.toBeInTheDocument();
    expect(screen.queryByText('결재 상세 정보를 불러오는 중입니다...')).not.toBeInTheDocument();
    expect(detail()).toHaveTextContent('상신자, 결재자, 관리자만 볼 수 있습니다.');
  });

  it('LINK-08 일시적인 오류는 새로고침으로 다시 불러온다', async () => {
    let failures = 1;
    setup([...decoys(), target()], undefined, (req) => {
      if (!req.pathname.endsWith('/target') || failures === 0) return undefined;
      failures -= 1;
      return apiErrorResponse(500, 'INTERNAL_ERROR', '서버 오류');
    });
    open('qa');
    const user = userEvent.setup();
    await screen.findByText('서버 오류');

    await user.click(screen.getByRole('button', { name: '새로고침' }));

    await showsApproval('target');
    expect(screen.queryByText('서버 오류')).not.toBeInTheDocument();
  });

  it('LINK-09 목록에 있던 링크의 결재를 처리하고 새로고침하면 지금처럼 남은 첫 결재를 고른다', async () => {
    const approvals = [approval('next', 'u-engineer', ['u-qa']), target()];
    setup(approvals, undefined, (req) => {
      if (!req.pathname.endsWith('/target/approve')) return undefined;
      const decided = { ...target(), status: 'APPROVED' as const };
      approvals[1] = decided;
      return jsonResponse({ projectId: 'scope-1', projectVersion: 8, result: decided });
    });
    open('qa', '/approvals?box=mine&id=target');
    const user = userEvent.setup();
    await showsApproval('target');

    await user.click(screen.getByTestId('approve-approval-btn'));
    await waitFor(() => expect(screen.queryByTestId('approval-item-target')).not.toBeInTheDocument());
    await showsApproval('target');
    await user.click(screen.getByRole('button', { name: '새로고침' }));
    await showsApproval('next');
  });

  it('LINK-10 반려 뒤 소유자가 바뀐 ECO에서 새 소유자가 이전 결재를 열면 이유를 알린다', async () => {
    const rejected = approval('target', 'u-pm', ['u-qa'], { status: 'REJECTED' });
    const own = approval('own-engineer', 'u-engineer', ['u-qa']);
    setup([own, rejected], {
      id: 'eco-1',
      number: 'ECO-1',
      title: '두께 변경',
      reason: null,
      ownerId: 'u-engineer',
      status: 'DRAFT',
      items: [],
      lastApprovalId: 'target',
      ecnId: null,
    });
    open('engineer', '/pdm/eco?scope=scope-1&eco=eco-1');
    const user = userEvent.setup();

    await user.click(await screen.findByTestId('pdm-eco-approval-link'));

    expect(await screen.findByText('이 결재를 볼 권한이 없습니다.')).toBeInTheDocument();
    expect(detail()).toHaveTextContent('이전 소유자가 올린 결재일 수 있습니다.');
    expect(within(detail()).queryByRole('heading', { name: '결재 own-engineer' })).not.toBeInTheDocument();
  });
});
