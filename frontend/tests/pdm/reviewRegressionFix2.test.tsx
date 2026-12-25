import React from 'react';
import { describe, expect, it } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useLocation, useNavigate } from 'react-router-dom';
import { demoSessionResponse, stubFetch } from '../httpMocks';
import { useSession } from '../../src/context/SessionContext';
import { PdmBomBrowser } from '../../src/features/pdm/bom/PdmBomBrowser';
import { PdmDocumentsPage } from '../../src/features/pdm/documents/PdmDocumentsPage';
import { PdmPartsPage } from '../../src/features/pdm/parts/PdmPartsPage';
import type { BomDiffEntry, PdmMember } from '../../src/api/types';
import {
  apiErrorResponse,
  installMockFetch,
  jsonResponse,
  makeBomDetail,
  makeBomTree,
  makeLine,
  makePart,
  makeRevision,
  makeScope,
  renderWithProviders,
  TestBomView,
  DEMO_USERS,
  type MockRequest,
} from './testUtils';

const BASE = '/api/v1/pdm/scopes/scope-1';

/** 멤버 API의 서버 상태. If-Match가 현재 버전과 다르면 실제 서버처럼 409 STALE_VERSION으로 거절한다. */
function setupMembers() {
  const server = {
    version: 5,
    members: [
      { userId: 'u-pm', displayName: '박피엠', role: 'MANAGER' },
      { userId: 'u-engineer', displayName: '김설계', role: 'EDITOR' },
      { userId: 'u-qa', displayName: '이품질', role: 'VIEWER' },
    ] as PdmMember[],
    listFails: false,
    blockDelete: false,
    blockPut: false,
  };
  const writes: Array<{ method: string; userId: string; ifMatch: string | null }> = [];
  const counts = { list: 0 };
  installMockFetch((req: MockRequest) => {
    if (req.pathname === '/api/v1/pdm/scopes') {
      return jsonResponse({ items: [makeScope({ scopeVersion: server.version })] });
    }
    if (req.pathname === `${BASE}/parts`) return jsonResponse({ scopeVersion: server.version, items: [] });
    if (req.pathname === `${BASE}/members`) {
      counts.list += 1;
      if (server.listFails) return apiErrorResponse(503, 'UNAVAILABLE', '멤버 재조회 실패');
      return jsonResponse({ scopeVersion: server.version, items: server.members });
    }
    const match = req.pathname.match(/\/members\/([^/]+)$/);
    if (match) {
      const userId = match[1];
      const ifMatch = req.headers.get('If-Match');
      writes.push({ method: req.method, userId, ifMatch });
      if (ifMatch !== `"${server.version}"`) return apiErrorResponse(409, 'STALE_VERSION', '다른 사용자가 먼저 변경');
      if (req.method === 'DELETE') {
        if (server.blockDelete) return apiErrorResponse(409, 'MEMBER_IN_USE', '남은 초안이 있어 해제 불가');
        server.members = server.members.filter((m) => m.userId !== userId);
        server.version += 1;
        return jsonResponse({ scopeId: 'scope-1', scopeVersion: server.version, result: { id: userId } });
      }
      if (server.blockPut) return apiErrorResponse(409, 'MEMBER_IN_USE', '남은 초안이 있어 변경 불가');
      server.members = server.members.map((m) => (m.userId === userId ? { ...m, role: req.body.role } : m));
      server.version += 1;
      return jsonResponse({
        scopeId: 'scope-1',
        scopeVersion: server.version,
        result: server.members.find((m) => m.userId === userId),
      });
    }
    return undefined;
  });
  return { server, writes, counts };
}

async function openMembers() {
  renderWithProviders(<PdmPartsPage />, { entries: ['/pdm/parts?scope=scope-1'], login: 'pm' });
  const user = userEvent.setup();
  await user.click(await screen.findByTestId('pdm-open-manage-scope-btn'));
  await screen.findByTestId('pdm-member-list');
  await waitFor(() => expect(screen.getByTestId('pdm-member-role-u-qa')).toBeEnabled());
  return { user, modal: screen.getByTestId('pdm-scope-manage-modal') };
}

/** 다른 관리자가 먼저 이품질을 승인자로 바꾼 상황. */
function changeElsewhere(server: ReturnType<typeof setupMembers>['server']) {
  server.members = server.members.map((m) => (m.userId === 'u-qa' ? { ...m, role: 'APPROVER' } : m));
  server.version = 9;
}

describe('F-02 멤버 모달 409 복구', () => {
  it('역할 변경이 409 STALE_VERSION이면 목록·버전만 갱신하고, 다음 해제는 새 If-Match로 보내며 오류를 지운다', async () => {
    const { server, writes, counts } = setupMembers();
    const { user, modal } = await openMembers();
    changeElsewhere(server);

    await user.selectOptions(screen.getByTestId('pdm-member-role-u-engineer'), 'VIEWER');
    const banner = await within(modal).findByTestId('stale-version-banner');
    expect(within(banner).getByRole('button', { name: /다시|최신/ })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('pdm-member-role-u-qa')).toHaveValue('APPROVER'));
    expect(screen.getByTestId('pdm-member-role-u-engineer')).toHaveValue('EDITOR');
    expect(within(modal).getByTestId('stale-version-banner')).toBeInTheDocument();
    expect(counts.list).toBe(2);
    // 거절된 변경을 자동으로 다시 보내지 않는다.
    expect(writes).toEqual([{ method: 'PUT', userId: 'u-engineer', ifMatch: '"5"' }]);

    await waitFor(() => expect(screen.getByTestId('pdm-member-remove-u-qa')).toBeEnabled());
    await user.click(screen.getByTestId('pdm-member-remove-u-qa'));
    await waitFor(() => expect(screen.queryByTestId('pdm-member-role-u-qa')).not.toBeInTheDocument());
    expect(writes[1]).toEqual({ method: 'DELETE', userId: 'u-qa', ifMatch: '"9"' });
    expect(writes).toHaveLength(2);
    expect(within(modal).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('해제가 409 STALE_VERSION이고 자동 재조회도 실패하면 조작을 막고, 재조회 버튼으로 복구한 새 버전만 보낸다', async () => {
    const { server, writes } = setupMembers();
    const { user, modal } = await openMembers();
    changeElsewhere(server);
    server.listFails = true;

    await user.click(screen.getByTestId('pdm-member-remove-u-qa'));
    await waitFor(() => expect(modal).toHaveTextContent('멤버 재조회 실패'));
    expect(screen.getByTestId('pdm-member-role-u-engineer')).toBeDisabled();
    expect(screen.getByTestId('pdm-member-remove-u-qa')).toBeDisabled();

    server.listFails = false;
    await user.click(within(modal).getByRole('button', { name: /다시|최신/ }));
    await waitFor(() => expect(screen.getByTestId('pdm-member-role-u-qa')).toHaveValue('APPROVER'));
    await waitFor(() => expect(within(modal).queryByRole('alert')).not.toBeInTheDocument());

    await user.selectOptions(screen.getByTestId('pdm-member-role-u-engineer'), 'VIEWER');
    await waitFor(() => expect(screen.getByTestId('pdm-member-role-u-engineer')).toHaveValue('VIEWER'));
    expect(writes.map((w) => [w.method, w.ifMatch])).toEqual([
      ['DELETE', '"5"'],
      ['PUT', '"9"'],
    ]);
  });

  it('충돌 안내는 닫을 수 있고, 창을 다시 열어도 남지 않는다', async () => {
    const { server } = setupMembers();
    const { user, modal } = await openMembers();
    changeElsewhere(server);
    await user.selectOptions(screen.getByTestId('pdm-member-role-u-engineer'), 'VIEWER');
    const banner = await within(modal).findByTestId('stale-version-banner');
    await user.click(within(banner).getByRole('button', { name: /닫기/ }));
    expect(within(modal).queryByTestId('stale-version-banner')).not.toBeInTheDocument();

    server.version = 12;
    await user.selectOptions(screen.getByTestId('pdm-member-role-u-engineer'), 'VIEWER');
    await within(modal).findByTestId('stale-version-banner');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('pdm-scope-manage-modal')).not.toBeInTheDocument());
    await user.click(screen.getByTestId('pdm-open-manage-scope-btn'));
    await screen.findByTestId('pdm-member-list');
    expect(within(screen.getByTestId('pdm-scope-manage-modal')).queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each([
    ['해제', '역할 변경'],
    ['역할 변경', '해제'],
  ])('%s 실패 오류는 %s 성공 뒤 남지 않는다', async (failed) => {
    const { server } = setupMembers();
    const { user, modal } = await openMembers();
    if (failed === '해제') {
      server.blockDelete = true;
      await user.click(screen.getByTestId('pdm-member-remove-u-qa'));
      expect(await within(modal).findByRole('alert')).toHaveTextContent('해제 불가');
      await user.selectOptions(screen.getByTestId('pdm-member-role-u-engineer'), 'VIEWER');
      await waitFor(() => expect(screen.getByTestId('pdm-member-role-u-engineer')).toHaveValue('VIEWER'));
    } else {
      server.blockPut = true;
      await user.selectOptions(screen.getByTestId('pdm-member-role-u-engineer'), 'VIEWER');
      expect(await within(modal).findByRole('alert')).toHaveTextContent('변경 불가');
      await user.click(screen.getByTestId('pdm-member-remove-u-qa'));
      await waitFor(() => expect(screen.queryByTestId('pdm-member-role-u-qa')).not.toBeInTheDocument());
    }
    expect(within(modal).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('멤버 행은 내부 UUID 대신 로그인명(미확인 시 8자 축약)을 표시하고, 해제 성공·실패 뒤 초점을 복원한다', async () => {
    const unknownUuid = '12345678-90ab-cdef-1234-567890abcdef';
    const members: PdmMember[] = [
      { userId: 'u-pm', displayName: '박피엠', role: 'MANAGER' },
      { userId: 'u-engineer', displayName: '김설계', role: 'EDITOR' },
      { userId: 'u-qa', displayName: '이품질', role: 'VIEWER' },
      { userId: unknownUuid, displayName: '외부사용자', role: 'VIEWER' },
    ];
    let currentMembers = [...members];
    let version = 5;
    let blockDelete = true;
    installMockFetch((req) => {
      if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ scopeVersion: version })] });
      if (req.pathname === `${BASE}/parts`) return jsonResponse({ scopeVersion: version, items: [] });
      if (req.pathname === `${BASE}/members`) return jsonResponse({ scopeVersion: version, items: currentMembers });
      const match = req.pathname.match(/\/members\/([^/]+)$/);
      if (match && req.method === 'DELETE') {
        if (blockDelete) return apiErrorResponse(409, 'MEMBER_IN_USE', '남은 업무가 있습니다.');
        currentMembers = currentMembers.filter((m) => m.userId !== match[1]);
        version += 1;
        return jsonResponse({ scopeId: 'scope-1', scopeVersion: version, result: { id: match[1] } });
      }
      return undefined;
    });

    const { user, modal } = await openMembers();
    const list = within(modal).getByTestId('pdm-member-list');
    expect(list).toHaveTextContent('engineer');
    expect(list).toHaveTextContent('qa');
    expect(list).toHaveTextContent('12345678');
    expect(list).not.toHaveTextContent(unknownUuid);

    // 해제 실패 시 해당 해제 버튼으로 초점 복원
    const removeQa = screen.getByTestId('pdm-member-remove-u-qa') as HTMLButtonElement;
    await user.click(removeQa);
    expect(await within(modal).findByText(/남은 업무가 있습니다/)).toBeInTheDocument();
    await waitFor(() => expect(removeQa).toHaveFocus());

    // 해제 성공 시 인접 멤버 컨트롤로 초점 복원
    blockDelete = false;
    await user.click(screen.getByTestId(`pdm-member-remove-${unknownUuid}`));
    await waitFor(() => expect(screen.queryByTestId(`pdm-member-remove-${unknownUuid}`)).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId('pdm-member-role-u-qa')).toHaveFocus());

    await user.click(screen.getByTestId('pdm-member-remove-u-qa'));
    await waitFor(() => expect(screen.queryByTestId('pdm-member-remove-u-qa')).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId('pdm-member-role-u-engineer')).toHaveFocus());

    // 마지막 비소유자 해제 성공 시 멤버 추가 선택 상자로 초점 복원
    await user.click(screen.getByTestId('pdm-member-remove-u-engineer'));
    await waitFor(() => expect(screen.queryByTestId('pdm-member-remove-u-engineer')).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId('pdm-add-member-user')).toHaveFocus());
  });

  it('멤버 추가 실패 시 선택을 유지하고 데모 사용자 후보를 갱신하며, 규칙 저장 뒤 범위 재조회 실패를 모달 안에 표시한다', async () => {
    const candidate = DEMO_USERS.find((u) => u.id === 'u-director')!;
    let members: PdmMember[] = [
      { userId: 'u-pm', displayName: '박피엠', role: 'MANAGER' },
      { userId: 'u-engineer', displayName: '김설계', role: 'EDITOR' },
    ];
    let version = 5;
    let failAdd = true;
    let demoUserCalls = 0;
    let failScopes = false;
    stubFetch(
      (req) => {
        if (req.pathname === '/api/v1/demo/users') {
          demoUserCalls += 1;
          return jsonResponse({ items: DEMO_USERS });
        }
        const sessionRes = demoSessionResponse(req, DEMO_USERS);
        if (sessionRes) return sessionRes;
        if (req.pathname === '/api/v1/pdm/scopes') {
          if (failScopes) return apiErrorResponse(503, 'UNAVAILABLE', '범위 재조회 실패');
          return jsonResponse({ items: [makeScope({ scopeVersion: version, ownerChangeRule: 'MANAGER_AND_OWNER' })] });
        }
        if (req.pathname === `${BASE}/parts`) return jsonResponse({ scopeVersion: version, items: [] });
        if (req.pathname === `${BASE}/members`) return jsonResponse({ scopeVersion: version, items: members });
        if (req.pathname === `${BASE}/members/${candidate.id}` && req.method === 'PUT') {
          if (failAdd) return apiErrorResponse(409, 'USER_INACTIVE', '비활성 사용자입니다.');
          members = [...members, { userId: candidate.id, displayName: candidate.displayName, role: req.body.role }];
          version += 1;
          return jsonResponse({ scopeId: 'scope-1', scopeVersion: version, result: members[members.length - 1] });
        }
        if (req.pathname === `${BASE}/owner-change-rule` && req.method === 'PUT') {
          version += 1;
          return jsonResponse({
            scopeId: 'scope-1',
            scopeVersion: version,
            result: makeScope({ scopeVersion: version, ownerChangeRule: req.body.rule }),
          });
        }
        return undefined;
      },
      { users: false, emptyProjects: true },
    );

    renderWithProviders(<PdmPartsPage />, { entries: ['/pdm/parts?scope=scope-1'], login: 'pm' });
    const user = userEvent.setup();
    await user.click(await screen.findByTestId('pdm-open-manage-scope-btn'));
    const modal = await screen.findByTestId('pdm-scope-manage-modal');
    await screen.findByTestId('pdm-member-list');
    await waitFor(() => expect(within(modal).getByTestId('pdm-owner-change-rule')).toBeEnabled());

    const selectUser = within(modal).getByTestId('pdm-add-member-user');
    await user.selectOptions(selectUser, candidate.id);
    const beforeDemoCalls = demoUserCalls;
    await user.click(within(modal).getByTestId('pdm-add-member-submit'));
    expect(await within(modal).findByText(/비활성 사용자입니다/)).toBeInTheDocument();
    expect(selectUser).toHaveValue(candidate.id);
    await waitFor(() => expect(demoUserCalls).toBeGreaterThan(beforeDemoCalls));

    // 성공하면 선택을 비운다.
    failAdd = false;
    await user.click(within(modal).getByTestId('pdm-add-member-submit'));
    await waitFor(() => expect(selectUser).toHaveValue(''));

    // 규칙 저장 뒤 범위 재조회 실패 시 모달 내부에도 오류 배너를 표시한다.
    await user.selectOptions(within(modal).getByTestId('pdm-owner-change-rule'), 'MANAGER_ONLY');
    failScopes = true;
    await user.click(within(modal).getByTestId('pdm-owner-change-rule-save'));
    expect(await within(modal).findByText(/범위 재조회 실패/)).toBeInTheDocument();
  });

  it('멤버 추가 409 뒤 재조회로 사용자가 이미 APPROVER 멤버가 되면 선택을 비우고 추가 버튼을 막아 역할을 덮어쓰지 않는다', async () => {
    const candidate = DEMO_USERS.find((u) => u.id === 'u-director')!;
    let members: PdmMember[] = [
      { userId: 'u-pm', displayName: '박피엠', role: 'MANAGER' },
      { userId: 'u-engineer', displayName: '김설계', role: 'EDITOR' },
    ];
    let version = 5;
    const putBodies: Array<{ userId: string; role: string; ifMatch: string | null }> = [];
    installMockFetch((req) => {
      if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ scopeVersion: version })] });
      if (req.pathname === `${BASE}/parts`) return jsonResponse({ scopeVersion: version, items: [] });
      if (req.pathname === `${BASE}/members`) return jsonResponse({ scopeVersion: version, items: members });
      const match = req.pathname.match(/\/members\/([^/]+)$/);
      if (match && req.method === 'PUT') {
        putBodies.push({ userId: match[1], role: req.body.role, ifMatch: req.headers.get('If-Match') });
        if (req.headers.get('If-Match') !== `"${version}"`) {
          return apiErrorResponse(409, 'STALE_VERSION', '다른 사용자가 먼저 변경했습니다.');
        }
        return jsonResponse({ scopeId: 'scope-1', scopeVersion: version + 1, result: { userId: match[1], displayName: candidate.displayName, role: req.body.role } });
      }
      return undefined;
    });

    renderWithProviders(<PdmPartsPage />, { entries: ['/pdm/parts?scope=scope-1'], login: 'pm' });
    const user = userEvent.setup();
    await user.click(await screen.findByTestId('pdm-open-manage-scope-btn'));
    const modal = await screen.findByTestId('pdm-scope-manage-modal');
    await screen.findByTestId('pdm-member-list');

    const selectUser = within(modal).getByTestId('pdm-add-member-user');
    const submitBtn = within(modal).getByTestId('pdm-add-member-submit');
    await user.selectOptions(selectUser, candidate.id);
    expect(submitBtn).toBeEnabled();

    // 다른 관리자가 먼저 같은 사용자를 APPROVER로 추가해 버전이 올라간 상황.
    version = 6;
    members = [...members, { userId: candidate.id, displayName: candidate.displayName, role: 'APPROVER' }];
    await user.click(submitBtn);

    await within(modal).findByTestId('stale-version-banner');
    await waitFor(() => expect(screen.getByTestId(`pdm-member-role-${candidate.id}`)).toHaveValue('APPROVER'));
    expect(selectUser).toHaveValue('');
    expect(submitBtn).toBeDisabled();
    await user.click(submitBtn);
    expect(putBodies).toEqual([{ userId: candidate.id, role: 'EDITOR', ifMatch: '"5"' }]);
  });

  it('비활성화 사용자 추가 거절 뒤 refreshDemoUsers로 후보에서 빠지면 선택이 비워지고 추가 버튼이 비활성화된다', async () => {
    const candidate = DEMO_USERS.find((u) => u.id === 'u-director')!;
    let activeUsers = [...DEMO_USERS];
    const members: PdmMember[] = [
      { userId: 'u-pm', displayName: '박피엠', role: 'MANAGER' },
      { userId: 'u-engineer', displayName: '김설계', role: 'EDITOR' },
    ];
    let putCount = 0;
    stubFetch(
      (req) => {
        if (req.pathname === '/api/v1/demo/users') {
          return jsonResponse({ items: activeUsers });
        }
        const sessionRes = demoSessionResponse(req, activeUsers);
        if (sessionRes) return sessionRes;
        if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope({ scopeVersion: 5 })] });
        if (req.pathname === `${BASE}/parts`) return jsonResponse({ scopeVersion: 5, items: [] });
        if (req.pathname === `${BASE}/members`) return jsonResponse({ scopeVersion: 5, items: members });
        if (req.pathname === `${BASE}/members/${candidate.id}` && req.method === 'PUT') {
          putCount += 1;
          activeUsers = DEMO_USERS.filter((u) => u.id !== candidate.id);
          return apiErrorResponse(409, 'USER_INACTIVE', '비활성 사용자입니다.');
        }
        return undefined;
      },
      { users: false, emptyProjects: true },
    );

    renderWithProviders(<PdmPartsPage />, { entries: ['/pdm/parts?scope=scope-1'], login: 'pm' });
    const user = userEvent.setup();
    await user.click(await screen.findByTestId('pdm-open-manage-scope-btn'));
    const modal = await screen.findByTestId('pdm-scope-manage-modal');
    await screen.findByTestId('pdm-member-list');

    const selectUser = within(modal).getByTestId('pdm-add-member-user');
    const submitBtn = within(modal).getByTestId('pdm-add-member-submit');
    await user.selectOptions(selectUser, candidate.id);
    await user.click(submitBtn);

    expect(await within(modal).findByText(/비활성 사용자입니다/)).toBeInTheDocument();
    await waitFor(() => expect(selectUser).toHaveValue(''));
    expect(submitBtn).toBeDisabled();
    expect(within(selectUser).queryByRole('option', { name: new RegExp(candidate.login) })).not.toBeInTheDocument();
    await user.click(submitBtn);
    expect(putCount).toBe(1);
  });
});

const Probe: React.FC = () => {
  const { switchUser } = useSession();
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <div>
      <output data-testid="location-search">{location.search}</output>
      <button type="button" data-testid="switch-qa" onClick={() => switchUser('qa')}>
        QA
      </button>
      <button type="button" data-testid="go-back" onClick={() => navigate(-1)}>
        뒤로
      </button>
    </div>
  );
};

describe.each([
  { name: '품목', Page: PdmPartsPage, path: 'parts', input: 'pdm-part-search-input', button: 'pdm-part-search-btn' },
  { name: '문서', Page: PdmDocumentsPage, path: 'documents', input: 'pdm-doc-search-input', button: 'pdm-doc-search-btn' },
])('F-03 $name 검색어와 사용자 전환', ({ Page, path, input, button }) => {
  function setup() {
    const lists: Array<{ login: string | null; q: string | null }> = [];
    installMockFetch((req) => {
      if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope()] });
      if (req.pathname === `${BASE}/${path}`) {
        lists.push({ login: req.demoUser, q: req.params.get('q') });
        return jsonResponse({ scopeVersion: 5, items: [] });
      }
      return undefined;
    });
    renderWithProviders(
      <>
        <Page />
        <Probe />
      </>,
      { entries: [`/pdm/${path}?scope=scope-1&q=bolt`], login: 'pm' },
    );
    return lists;
  }

  it('전환 직후 첫 목록 요청부터 이전 사용자의 q가 URL·입력창·요청에 없다', async () => {
    const lists = setup();
    await waitFor(() => expect(lists).toEqual([{ login: 'pm', q: 'bolt' }]));
    expect(await screen.findByTestId(input)).toHaveValue('bolt');

    fireEvent.click(screen.getByTestId('switch-qa'));
    await waitFor(() => expect(lists.some((r) => r.login === 'qa')).toBe(true));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    const qaRequests = lists.filter((r) => r.login === 'qa');
    expect(qaRequests[0].q || null).toBeNull();
    expect(qaRequests.filter((r) => r.q)).toEqual([]);
    expect(await screen.findByTestId(input)).toHaveValue('');
    const params = new URLSearchParams(screen.getByTestId('location-search').textContent ?? '');
    expect(params.has('q')).toBe(false);
    expect(params.get('scope')).toBe('scope-1');
  });

  it('같은 사용자의 새로고침(q가 있는 첫 진입)·새 검색·뒤로가기는 q를 유지한다', async () => {
    const lists = setup();
    const user = userEvent.setup();
    await waitFor(() => expect(lists.at(-1)).toEqual({ login: 'pm', q: 'bolt' }));
    const box = await screen.findByTestId(input);
    expect(box).toHaveValue('bolt');
    await user.clear(box);
    await user.type(box, 'nut');
    await user.click(screen.getByTestId(button));
    await waitFor(() => expect(lists.at(-1)).toEqual({ login: 'pm', q: 'nut' }));
    await user.click(screen.getByTestId('go-back'));
    await waitFor(() => expect(lists.at(-1)).toEqual({ login: 'pm', q: 'bolt' }));
    expect(screen.getByTestId(input)).toHaveValue('bolt');
    expect(screen.getByTestId('location-search')).toHaveTextContent('q=bolt');
  });
});

describe('F-04 BOM 비교의 고정 개정 표시', () => {
  it('하위 품목 A.1 → A.2와 추가·제거 행을 응답의 개정·반복 번호 그대로 구분해 표시한다', async () => {
    const root = makePart({ id: 'part-root', revision: makeRevision({ revisionId: 'rev-root-a1', revisionLabel: 'A' }) });
    const revA1 = makeRevision({ revisionId: 'brev-1', revisionLabel: 'A', iteration: 1 });
    const revA2 = makeRevision({ revisionId: 'brev-2', revisionLabel: 'A', iteration: 2, sequenceNo: 2 });
    const line = makeLine({
      childPartNumber: 'P-LEAF',
      childPartName: '리프',
      childPartRevisionId: 'rev-leaf-1',
      childPartRevisionLabel: 'A',
      childPartIteration: 1,
      quantity: '2',
    });
    const detail = makeBomDetail({ rootPartId: root.id, revision: revA2, latestRevisionId: 'brev-2', lines: [line] });
    const entries: BomDiffEntry[] = [
      {
        lineKey: 'k1',
        kinds: ['REVISION_CHANGED'],
        before: line,
        after: { ...line, childPartRevisionId: 'rev-leaf-2', childPartIteration: 2 },
      },
      { lineKey: 'k2', kinds: ['ADDED'], before: null, after: { ...line, lineKey: 'k2', childPartRevisionLabel: 'B', childPartIteration: 11 } },
      { lineKey: 'k3', kinds: ['REMOVED'], before: { ...line, lineKey: 'k3', childPartIteration: 3 }, after: null },
    ];
    installMockFetch((req) => {
      if (req.pathname === '/api/v1/pdm/scopes') return jsonResponse({ items: [makeScope()] });
      if (req.pathname === `${BASE}/parts/part-root`) return jsonResponse({ scopeVersion: 5, item: root });
      if (req.pathname === `${BASE}/boms`) return jsonResponse({ scopeVersion: 5, items: [detail] });
      if (req.pathname === `${BASE}/boms/bom-1/revisions`) return jsonResponse({ scopeVersion: 5, items: [revA2, revA1] });
      if (req.pathname === `${BASE}/boms/bom-1/tree`) return jsonResponse({ scopeVersion: 5, item: makeBomTree({ nodes: [] }) });
      if (req.pathname === `${BASE}/boms/bom-1/diff`) {
        return jsonResponse({
          scopeVersion: 5,
          item: { bomId: 'bom-1', fromRevisionId: 'brev-1', toRevisionId: 'brev-2', entries },
        });
      }
      if (req.pathname === `${BASE}/boms/bom-1`) return jsonResponse({ scopeVersion: 5, item: detail });
      return undefined;
    });
    renderWithProviders(<PdmBomBrowser View={TestBomView} />, { entries: ['/pdm/bom?scope=scope-1&bom=bom-1'] });
    const user = userEvent.setup();
    const compare = await screen.findByTestId('pdm-bom-diff-btn');
    await waitFor(() => expect(compare).toBeEnabled());
    await user.click(compare);

    const changed = await screen.findByTestId('pdm-bom-diff-entry-k1-0');
    expect(within(changed).getByText('P-LEAF 리프 · 2 EA · A.1')).toBeInTheDocument();
    expect(within(changed).getByText('P-LEAF 리프 · 2 EA · A.2')).toBeInTheDocument();
    const added = screen.getByTestId('pdm-bom-diff-entry-k2-1');
    expect(within(added).getByText('P-LEAF 리프 · 2 EA · B.11')).toBeInTheDocument();
    const removed = screen.getByTestId('pdm-bom-diff-entry-k3-2');
    expect(within(removed).getByText('P-LEAF 리프 · 2 EA · A.3')).toBeInTheDocument();
  });
});
